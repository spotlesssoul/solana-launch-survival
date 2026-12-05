// Solana Launch Survival & Liquidity Intelligence — server (Tahap 2).
// Node.js built-in http + fetch only. No framework, no build step.
// The browser NEVER calls CoinGecko/GeckoTerminal directly: all upstream
// calls happen here, behind rate limiters + caches, so the dashboard works
// on the free CoinGecko Demo key + keyless GeckoTerminal and stays far under
// the free rate limits.
//
// Routes:
//   GET /                     -> public/index.html
//   GET /styles.css /app.js /vendor/chart.umd.min.js
//   GET /api/health           -> { ok, uptime, cache, snapshots, limits }
//   GET /api/overview         -> SOL price/market + new-pools-today + trending
//                                + launchpad breakdown + snapshot status
//   GET /api/analysis         -> full snapshot analysis (token-level, M1-M10)
//                                + snapshot insights (I1, I2, I3, I5, I7)
//   GET /api/cohorts          -> daily cohorts + prospective liquidity survival
//   GET /api/tokens           -> top tokens (token-level aggregation)
//   GET /api/activity?date=&t=&limit= -> activity survival (OHLCV, I4)
//   GET /api/insights/ohlcv   -> I4 + I6 (OHLCV-based, cached/persisted)
//   GET /api/pools/trending
//   GET /api/pools/new?page=N
//   GET /api/pools/top?sort=h24_volume_usd_desc&page=N
//   GET /api/pools/dex/:dex?page=N
//   GET /api/pools/:address   -> pool detail + token info + 30d OHLCV
//                                + metrics (tier, turnover, M8, trend)
//   GET /api/tokens/:address  -> token detail (live + token-level analysis)
//   GET /api/search?q=...     -> CoinGecko coin search (GT /search is 404)
//   GET /api/snapshots        -> dated snapshot inventory (survival data)
//   GET /api/snapshots/:date  -> one dated snapshot
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './lib/config.mjs';
import { cacheStats, listSnapshots, readSnapshot } from './lib/cache.mjs';
import * as gt from './lib/geckoterminal.mjs';
import * as cg from './lib/coingecko.mjs';
import { computeAnalysis, tokenDetail, loadRegistry, aggregateTokens } from './lib/analysis.mjs';
import {
  generateSnapshotInsights,
  insightActivitySurvival,
  insightDormantWatch,
} from './lib/insights.mjs';
import {
  computeActivitySurvival,
  computeDormantWatch,
  bestActivityCohort,
} from './lib/activity.mjs';
import {
  liquidityTier,
  turnover,
  poolAlive,
  liquidityTrend,
  decomposeTrend,
  volumeVsBaseline,
  inactivityStreak,
} from './lib/metrics.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const STARTED = Date.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function sendStatic(res, reqPath) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const file = join(PUBLIC, rel);
  // Prevent directory traversal: resolved path must stay under public/,
  // and must be a FILE (a directory request is 404, not 500 — S10).
  if (!file.startsWith(PUBLIC) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
}

// --- query validation (S2/S4, Safira Tahap 3) -------------------------------
// Malformed query params fall back to the default (or 400 where the input
// names a resource) — never a 500 or a silently empty result.
function finiteInt(value, def, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}
// GeckoTerminal /pools sort values verified live 6 Dec 2026 (see TESTS.md
// §H): every other candidate (incl. all _asc variants and
// reserve_in_usd_desc) returns HTTP 400 upstream. Unknown sorts fall back
// to the default instead of reaching upstream.
const POOL_SORTS = new Set(['h24_volume_usd_desc', 'h24_tx_count_desc']);
function validSort(value) {
  return POOL_SORTS.has(value) ? value : 'h24_volume_usd_desc';
}
function validPage(value) {
  return finiteInt(value, 1, 1, 100);
}

async function overview() {
  const [prices, sol, trending, dexes] = await Promise.all([
    cg.getSimplePrices(['solana', 'bitcoin']),
    cg.getCoin('solana'),
    gt.getTrendingPools(),
    gt.getDexes(),
  ]);
  // New pools, first 3 pages (60 pools) -> launchpad breakdown + today's count.
  const pages = await Promise.all([gt.getNewPools(1), gt.getNewPools(2), gt.getNewPools(3)]);
  const fresh = pages.flatMap((p) => (p.ok ? p.data : []));
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = fresh.filter((p) => (p.pool_created_at || '').startsWith(today)).length;
  const byDex = {};
  for (const p of fresh) {
    const k = p.dex_id || 'unknown';
    byDex[k] = (byDex[k] || 0) + 1;
  }
  const launchpads = Object.entries(byDex)
    .map(([dex_id, count]) => ({ dex_id, count }))
    .sort((a, b) => b.count - a.count);
  return {
    generated_at: new Date().toISOString(),
    solana: prices.ok ? prices.data.solana : { error: prices.error },
    bitcoin: prices.ok ? prices.data.bitcoin : { error: prices.error },
    solana_market: sol.ok ? sol.data : { error: sol.error },
    new_pools: {
      sampled: fresh.length,
      created_today: todayCount,
      sample: fresh.slice(0, 10),
    },
    launchpads,
    trending: trending.ok ? trending.data.slice(0, 10) : { error: trending.error },
    dex_count: dexes.ok ? dexes.data.length : null,
    snapshots: listSnapshots(),
    data_note:
      'reserve_usd is a CURRENT snapshot only — no free API returns historical liquidity. ' +
      'Survival 7/30d is measured from the dated snapshots this app records (see /api/snapshots).',
  };
}

// --- analysis helpers -------------------------------------------------------
// Analysis reads snapshot files only (no upstream calls) — cheap, but cached
// 5 min in memory so the dashboard can poll without re-reading files.
let analysisCache = null;
let analysisCacheAt = 0;
function getAnalysis() {
  const now = Date.now();
  if (!analysisCache || now - analysisCacheAt > 5 * 60 * 1000) {
    analysisCache = computeAnalysis();
    analysisCacheAt = now;
  }
  return analysisCache;
}

/** Per-pool trend (M3/M6) from the two latest snapshots, or null. */
function poolTrend(address) {
  const dates = listSnapshots().map((s) => s.date).sort();
  if (dates.length < 2) return null;
  const latest = readSnapshot(dates[dates.length - 1]);
  const prev = readSnapshot(dates[dates.length - 2]);
  const now = (latest?.pools || []).find((p) => p.address === address);
  const old = (prev?.pools || []).find((p) => p.address === address);
  if (!now || !old) return null;
  const windowHours = Math.round(
    (new Date(`${dates[dates.length - 1]}T00:00:00Z`) - new Date(`${dates[dates.length - 2]}T00:00:00Z`)) / 3600000,
  );
  const tr = liquidityTrend(old.reserve_usd, now.reserve_usd, windowHours);
  if (tr.cls === 'not-available') return { ...tr, from_date: dates[dates.length - 2], to_date: dates[dates.length - 1] };
  const pricePct =
    old.price_usd && now.price_usd
      ? ((now.price_usd - old.price_usd) / old.price_usd) * 100
      : null;
  return {
    ...tr,
    decomposition: decomposeTrend(old.reserve_usd, now.reserve_usd, pricePct),
    from_date: dates[dates.length - 2],
    to_date: dates[dates.length - 1],
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${config.port}`);
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      const q = url.searchParams;
      // --- health -----------------------------------------------------------
      if (path === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          uptime_seconds: Math.round((Date.now() - STARTED) / 1000),
          cache: cacheStats(),
          snapshots: listSnapshots(),
          limits: {
            geckoterminal_per_min: config.gtRatePerMin,
            coingecko_per_min: config.cgRatePerMin,
            coingecko_key: config.coingeckoApiKey ? 'configured (demo key)' : 'keyless',
          },
        });
      }
      // --- overview ---------------------------------------------------------
      if (path === '/api/overview') {
        return sendJson(res, 200, await overview());
      }
      // --- analysis (token-level, snapshot-based, M1-M10 + I1/I2/I3/I5/I7) --
      if (path === '/api/analysis') {
        const analysis = getAnalysis();
        const latestSnap = analysis.as_of ? readSnapshot(analysis.as_of) : null;
        let solPrice = null;
        try {
          const p = await cg.getSimplePrices(['solana']);
          if (p.ok) solPrice = p.data.solana;
        } catch {
          solPrice = { error: 'sol price unavailable' };
        }
        return sendJson(res, 200, {
          ...analysis,
          solana_price: solPrice,
          insights: generateSnapshotInsights(analysis, latestSnap?.pools || []),
        });
      }
      // --- cohorts + prospective longitudinal survival -----------------------
      if (path === '/api/cohorts') {
        const a = getAnalysis();
        return sendJson(res, 200, {
          generated_at: a.generated_at,
          as_of: a.as_of,
          cohorts: a.cohorts,
          longitudinal: a.longitudinal,
          first_longitudinal_7d_date: a.first_longitudinal_7d_date,
          first_longitudinal_30d_date: a.first_longitudinal_30d_date,
          methods: a.methods,
        });
      }
      // --- tokens list (token-level aggregation) ------------------------------
      if (path === '/api/tokens') {
        const a = getAnalysis();
        const { pools } = loadRegistry();
        const tokens = aggregateTokens({ pools }, a.as_of);
        const sort = q.get('sort') || 'reserve';
        const limit = finiteInt(q.get('limit'), 50, 1, 200);
        const sorted = tokens.slice().sort((x, y) => {
          if (sort === 'volume') return (y.totalVolumeH24 || 0) - (x.totalVolumeH24 || 0);
          if (sort === 'age') return (y.ageDays ?? -1) - (x.ageDays ?? -1);
          if (sort === 'turnover') return (y.totalTurnover ?? -1) - (x.totalTurnover ?? -1);
          return (y.totalReserve || 0) - (x.totalReserve || 0);
        });
        return sendJson(res, 200, {
          generated_at: a.generated_at,
          as_of: a.as_of,
          count: tokens.length,
          tokens: sorted.slice(0, limit).map((t) => ({
            mint: t.mint,
            symbol: t.symbol,
            name: t.name,
            launchDate: t.launchDate,
            ageDays: t.ageDays,
            poolsCount: t.poolsCount,
            totalReserve: t.totalReserve,
            totalVolumeH24: t.totalVolumeH24,
            totalTurnover: t.totalTurnover,
            aliveTau1: t.aliveTau1,
            aliveTau2: t.aliveTau2,
            aliveUnknown: t.aliveUnknown,
            reserve_invalid: t.reserve_invalid,
            tier: t.tier,
            primaryDex: t.primaryDex,
            dexIds: t.dexIds,
            lastObserved: t.lastObserved,
            inLatest: t.inLatest,
          })),
        });
      }
      // --- activity survival (OHLCV backfill, I4) -----------------------------
      if (path === '/api/activity') {
        const date = q.get('date') || bestActivityCohort();
        if (!date) return sendJson(res, 200, { measurable: false, reliable: false, reason: 'no cohort with >= 5 members and a measurable day-7 target yet' });
        // S3: the date names a file (activity-<date>-t<t>.json) — it must
        // be a plain YYYY-MM-DD, otherwise 400 (never a 500).
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return sendJson(res, 400, { error: 'invalid ?date= — expected YYYY-MM-DD' });
        }
        const t = finiteInt(q.get('t'), 7, 1, 30);
        const limit = finiteInt(q.get('limit'), 15, 1, 40);
        return sendJson(res, 200, await computeActivitySurvival(date, t, limit));
      }
      // --- OHLCV insights (I4 + I6) -------------------------------------------
      if (path === '/api/insights/ohlcv') {
        const cohortDate = bestActivityCohort();
        const [activity, dormant] = await Promise.all([
          cohortDate ? computeActivitySurvival(cohortDate, 7, 15) : Promise.resolve(null),
          computeDormantWatch(10),
        ]);
        return sendJson(res, 200, {
          generated_at: new Date().toISOString(),
          insights: [
            activity
              ? insightActivitySurvival(activity)
              : {
                  id: 'I4',
                  title: 'Day-7 activity survival',
                  status: 'not-yet-available',
                  conclusion: 'No cohort can be measured yet.',
                  supporting_data: {},
                  // All six insight elements are always filled (F11) —
                  // never empty strings rendered as "n/a".
                  period: 'Cohort not yet available, day 7',
                  method: 'Daily OHLCV (aggregate=1, include_empty_intervals=true): volume on day T > 0 = active. Sample = cohort pools sorted by largest reserve (not a census).',
                  source: 'CoinGecko/GeckoTerminal OHLCV (backfill, not snapshot)',
                  limitation: 'Activity survival is NOT liquidity survival. Volume on day T does not prove reserve is still there. Sample = pools with the largest reserve — this figure is an upper bound, not a cohort-level estimate.',
                },
            insightDormantWatch(dormant),
          ],
          activity,
          dormant,
        });
      }
      // --- pools ------------------------------------------------------------
      if (path === '/api/pools/trending') {
        const r = await gt.getTrendingPools();
        return r.ok ? sendJson(res, 200, r.data) : sendJson(res, 502, { error: r.error });
      }
      if (path === '/api/pools/new') {
        const r = await gt.getNewPools(validPage(q.get('page')));
        return r.ok ? sendJson(res, 200, r.data) : sendJson(res, 502, { error: r.error });
      }
      if (path === '/api/pools/top') {
        const r = await gt.getTopPools(validSort(q.get('sort')), validPage(q.get('page')));
        return r.ok ? sendJson(res, 200, r.data) : sendJson(res, 502, { error: r.error });
      }
      const dexMatch = path.match(/^\/api\/pools\/dex\/([\w.-]+)$/);
      if (dexMatch) {
        const r = await gt.getDexPools(dexMatch[1], validPage(q.get('page')));
        return r.ok ? sendJson(res, 200, r.data) : sendJson(res, 502, { error: r.error });
      }
      const poolMatch = path.match(/^\/api\/pools\/([A-Za-z0-9]{32,44})$/);
      if (poolMatch) {
        const [pool, info, ohlcv] = await Promise.all([
          gt.getPool(poolMatch[1]),
          gt.getPoolInfo(poolMatch[1]),
          gt.getOhlcv(poolMatch[1], 'day', { aggregate: 1, limit: 30 }),
        ]);
        if (!pool.ok) return sendJson(res, 502, { error: pool.error });
        const p = pool.data;
        // M7/M8 from the OHLCV candles (chronological, oldest first).
        let volumeAnalysis = null;
        if (ohlcv.ok) {
          const candles = (ohlcv.data || []).slice().sort((a, b) => a.timestamp - b.timestamp);
          const volumes = candles.map((c) => c.volume_usd);
          volumeAnalysis = {
            vs_baseline_7d: volumeVsBaseline(volumes.slice(-8)),
            inactivity_streak: inactivityStreak(volumes.slice(-7)),
            candles_available: candles.length,
          };
        }
        return sendJson(res, 200, {
          ...p,
          metrics: {
            tier: liquidityTier(p.reserve_usd),
            turnover: turnover(p.volume_usd?.h24, p.reserve_usd),
            alive_tau1: poolAlive(p, 1000),
            alive_tau2: poolAlive(p, 10000),
            trend: poolTrend(p.address),
            volume_analysis: volumeAnalysis,
            // M9 — liquidity depth indicators (Keisha §4.2 / Alya I2):
            // already in the API response, now also exposed as metrics.
            locked_pct: p.locked_liquidity_pct ?? null,
            pool_fee_pct: p.pool_fee_pct ?? null,
            buy_sell_ratio:
              p.transactions?.h24?.buys !== undefined && p.transactions?.h24?.sells
                ? p.transactions.h24.buys / p.transactions.h24.sells
                : null,
          },
          tokens: info.ok ? info.data : { error: info.error },
          ohlcv_day_30: ohlcv.ok ? ohlcv.data : { error: ohlcv.error },
          ohlcv_note:
            'OHLCV rows are [timestamp, open, high, low, close, volume_usd] — price + volume history only, no historical liquidity.',
        });
      }
      // --- tokens -----------------------------------------------------------
      const tokenMatch = path.match(/^\/api\/tokens\/([A-Za-z0-9]{32,44})$/);
      if (tokenMatch) {
        const [tok, pools] = await Promise.all([
          gt.getToken(tokenMatch[1]),
          gt.getTokenPools(tokenMatch[1]),
        ]);
        if (!tok.ok) return sendJson(res, 502, { error: tok.error });
        return sendJson(res, 200, {
          ...tok.data,
          pools: pools.ok ? pools.data : { error: pools.error },
          analysis: tokenDetail(tokenMatch[1]),
        });
      }
      // --- search (CoinGecko; GeckoTerminal /search returns 404) ------------
      if (path === '/api/search') {
        const query = (q.get('q') || '').trim();
        if (!query) return sendJson(res, 400, { error: 'missing ?q=' });
        // S5: cap the query length — a 5,000-char query is one upstream
        // call either way, but there is no reason to forward it.
        if (query.length > 200) return sendJson(res, 400, { error: '?q= too long (max 200 characters)' });
        const r = await cg.searchCoins(query);
        return r.ok ? sendJson(res, 200, r.data) : sendJson(res, 502, { error: r.error });
      }
      // --- snapshots --------------------------------------------------------
      if (path === '/api/snapshots') {
        return sendJson(res, 200, listSnapshots());
      }
      const snapMatch = path.match(/^\/api\/snapshots\/(\d{4}-\d{2}-\d{2})$/);
      if (snapMatch) {
        const snap = readSnapshot(snapMatch[1]);
        return snap ? sendJson(res, 200, snap) : sendJson(res, 404, { error: 'no snapshot for that date' });
      }
      return sendJson(res, 404, { error: 'unknown api route' });
    }

    return sendStatic(res, path);
  } catch (err) {
    console.error('server error:', err);
    return sendJson(res, 500, { error: String(err?.message || err) });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`Solana Launch Survival — running at http://${config.host}:${config.port}`);
  console.log(`CoinGecko: ${config.coingeckoApiKey ? 'Demo key configured' : 'keyless'} (${config.cgRatePerMin}/min self-cap)`);
  console.log(`GeckoTerminal: keyless (${config.gtRatePerMin}/min self-cap)`);
});
