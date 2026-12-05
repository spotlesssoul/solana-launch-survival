// GeckoTerminal public API (api.geckoterminal.com/api/v2) — keyless, free.
// Documented rate limit: 30 calls/min. We self-cap at config.gtRatePerMin.
// Verified endpoints (5 Dec 2026, live from this VM — see KIRANI-TECHNICAL.md):
//   new_pools, trending_pools, pools (top, sort=...), dexes/{dex}/pools,
//   dexes, pools/{address} (+include), pools/{address}/info,
//   pools/{address}/ohlcv/{day|hour|minute}, pools/multi/{...},
//   tokens/{address}, tokens/{address}/pools
// NOT available on the public API: /search (404 on both tested paths).
import { config } from './config.mjs';
import { createLimiter } from './ratelimit.mjs';
import { cacheGet, cacheSet, recordSnapshot } from './cache.mjs';

const limiter = createLimiter(config.gtRatePerMin, 'geckoterminal');
const NETWORK = config.network;

async function gtFetch(path, { ttl = 0, cacheKey = null } = {}) {
  const key = cacheKey || `gt:${path}`;
  if (ttl > 0) {
    const hit = cacheGet(key);
    if (hit) return { ok: true, data: hit, cached: true };
  }
  let res;
  // Retry 429s with backoff: the VM's egress IP is shared, and upstream
  // 429'd once during burst testing even below the documented 30/min.
  const backoffs = [10000, 25000];
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      res = await limiter.schedule(async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);
        try {
          return await fetch(`${config.gtBase}${path}`, {
            headers: { accept: 'application/json' },
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(t);
        }
      });
    } catch (err) {
      return { ok: false, error: `network/timeout: ${err.message}` };
    }
    if (res.status !== 429) break;
    if (attempt === backoffs.length) {
      return { ok: false, error: 'rate limited (429) after retries — back off and retry later' };
    }
    await new Promise((r) => setTimeout(r, backoffs[attempt]));
  }
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, error: 'invalid JSON from upstream' };
  }
  if (ttl > 0) cacheSet(key, json, ttl);
  return { ok: true, data: json, cached: false };
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** Map a raw GeckoTerminal pool resource (+ optional `included`) to app shape. */
export function normalizePool(raw, included = []) {
  const a = raw.attributes || {};
  const byId = new Map(included.map((x) => [x.id, x]));
  const dexRel = raw.relationships?.dex?.data?.id || null;
  const dex = dexRel ? byId.get(dexRel) : null;
  const baseRel = raw.relationships?.base_token?.data?.id || null;
  const quoteRel = raw.relationships?.quote_token?.data?.id || null;
  const base = baseRel ? byId.get(baseRel) : null;
  const quote = quoteRel ? byId.get(quoteRel) : null;
  return {
    address: a.address || raw.id?.replace(/^solana_/, ''),
    name: a.name || null,
    pool_name: a.pool_name || a.name || null,
    pool_created_at: a.pool_created_at || null,
    // Launchpad attribution: the DEX id IS the launchpad only for DEXes
    // in the verified launchpad list (lib/analysis.mjs LAUNCHPAD_DEXES,
    // verified against GET /dexes live 6 Dec 2026). Every other DEX is a
    // trading venue, not a launchpad — see dexKind() in analysis.mjs.
    dex_id: dexRel,
    dex_name: dex?.attributes?.name || dexRel,
    base_token: {
      address: base?.attributes?.address || baseRel?.replace(/^solana_/, '') || null,
      symbol: base?.attributes?.symbol || null,
      name: base?.attributes?.name || null,
    },
    quote_token: {
      address: quote?.attributes?.address || quoteRel?.replace(/^solana_/, '') || null,
      symbol: quote?.attributes?.symbol || null,
      name: quote?.attributes?.name || null,
    },
    price_usd: num(a.base_token_price_usd),
    reserve_usd: num(a.reserve_in_usd),
    fdv_usd: num(a.fdv_usd),
    market_cap_usd: num(a.market_cap_usd),
    volume_usd: {
      m5: num(a.volume_usd?.m5),
      h1: num(a.volume_usd?.h1),
      h6: num(a.volume_usd?.h6),
      h24: num(a.volume_usd?.h24),
    },
    price_change_pct: {
      m5: num(a.price_change_percentage?.m5),
      h1: num(a.price_change_percentage?.h1),
      h6: num(a.price_change_percentage?.h6),
      h24: num(a.price_change_percentage?.h24),
    },
    transactions: a.transactions || null,
    locked_liquidity_pct: num(a.locked_liquidity_percentage),
    pool_fee_pct: num(a.pool_fee_percentage),
    // Pump.fun-style graduation data when present (null for other DEXes).
    launchpad: a.launchpad_details
      ? {
          graduation_pct: num(a.launchpad_details.graduation_percentage),
          completed: a.launchpad_details.completed ?? null,
          completed_at: a.launchpad_details.completed_at || null,
          migrated_pool: a.launchpad_details.migrated_destination_pool_address || null,
        }
      : null,
    observed_at: new Date().toISOString(),
  };
}

function normalizePoolList(json) {
  const included = json.included || [];
  return (json.data || []).map((p) => normalizePool(p, included));
}

export async function getNewPools(page = 1) {
  const q = new URLSearchParams({
    include: 'base_token,quote_token,dex',
    page: String(page),
  });
  const r = await gtFetch(`/networks/${NETWORK}/new_pools?${q}`, { ttl: config.ttl.poolsList });
  if (!r.ok) return r;
  const pools = normalizePoolList(r.data);
  // Record a dated snapshot — the only way to measure liquidity survival
  // over 7/30 days (no free API returns historical reserve).
  try {
    recordSnapshot(pools);
  } catch {
    // Snapshot failure must never break the API response.
  }
  return { ok: true, data: pools, cached: r.cached };
}

export async function getTrendingPools() {
  const r = await gtFetch(`/networks/${NETWORK}/trending_pools?include=base_token,quote_token,dex`, {
    ttl: config.ttl.poolsList,
  });
  if (!r.ok) return r;
  return { ok: true, data: normalizePoolList(r.data), cached: r.cached };
}

export async function getTopPools(sort = 'h24_volume_usd_desc', page = 1) {
  // sort/page are validated by the caller (server.mjs whitelist + clamp);
  // URLSearchParams also guarantees they cannot break out of their own
  // parameter (S2 — raw string interpolation used to allow ?sort=...%26page=...).
  const q = new URLSearchParams({
    sort,
    include: 'base_token,quote_token,dex',
    page: String(page),
  });
  const r = await gtFetch(`/networks/${NETWORK}/pools?${q}`, { ttl: config.ttl.poolsList });
  if (!r.ok) return r;
  return { ok: true, data: normalizePoolList(r.data), cached: r.cached };
}

export async function getDexPools(dex, page = 1) {
  const q = new URLSearchParams({
    include: 'base_token,quote_token,dex',
    page: String(page),
  });
  const r = await gtFetch(
    `/networks/${NETWORK}/dexes/${encodeURIComponent(dex)}/pools?${q}`,
    { ttl: config.ttl.poolsList },
  );
  if (!r.ok) return r;
  return { ok: true, data: normalizePoolList(r.data), cached: r.cached };
}

export async function getDexes() {
  const r = await gtFetch(`/networks/${NETWORK}/dexes`, { ttl: config.ttl.dexes });
  if (!r.ok) return r;
  return {
    ok: true,
    data: (r.data.data || []).map((d) => ({ id: d.id, name: d.attributes?.name || d.id })),
    cached: r.cached,
  };
}

export async function getPool(address) {
  const r = await gtFetch(
    `/networks/${NETWORK}/pools/${address}?include=base_token,quote_token,dex`,
    { ttl: config.ttl.poolDetail },
  );
  if (!r.ok) return r;
  return { ok: true, data: normalizePool(r.data.data, r.data.included || []), cached: r.cached };
}

/**
 * Get multiple pools in one call (documented limit: 30 addresses per call).
 * Addresses are chunked at 30; each chunk is one upstream call. A failed
 * chunk does NOT fail the whole batch — its addresses are reported in
 * `missing` so the caller can treat them as unresolved (never as failed).
 */
export async function getPoolsMulti(addresses) {
  const list = [...new Set((addresses || []).filter(Boolean))];
  if (list.length === 0) return { ok: true, data: [], missing: [] };
  const out = [];
  const missing = [];
  for (let i = 0; i < list.length; i += 30) {
    const chunk = list.slice(i, i + 30);
    const r = await gtFetch(
      `/networks/${NETWORK}/pools/multi/${chunk.join(',')}?include=base_token,quote_token,dex`,
      { ttl: config.ttl.poolDetail },
    );
    if (!r.ok) {
      missing.push(...chunk);
      continue;
    }
    out.push(...normalizePoolList(r.data));
  }
  // Addresses upstream did not return are also missing (delisted? moved?
  // unknown — the caller labels them unresolved, not dead).
  const returned = new Set(out.map((p) => p.address));
  for (const a of list) if (!returned.has(a)) missing.push(a);
  return { ok: true, data: out, missing: [...new Set(missing)] };
}

export async function getPoolInfo(address) {
  // /info does NOT accept `include` (400). Returns [base_token, quote_token]
  // with categories, gt_score, holders, honeypot flag, developer info.
  const r = await gtFetch(`/networks/${NETWORK}/pools/${address}/info`, {
    ttl: config.ttl.poolDetail,
  });
  if (!r.ok) return r;
  const tokens = (r.data.data || []).map((t) => ({
    address: t.attributes?.address || null,
    name: t.attributes?.name || null,
    symbol: t.attributes?.symbol || null,
    description: t.attributes?.description || null,
    websites: t.attributes?.websites || [],
    twitter_handle: t.attributes?.twitter_handle || null,
    telegram_handle: t.attributes?.telegram_handle || null,
    categories: t.attributes?.categories || [],
    gt_category_ids: t.attributes?.gt_category_ids || [],
    gt_score: num(t.attributes?.gt_score),
    gt_verified: t.attributes?.gt_verified ?? null,
    is_honeypot: t.attributes?.is_honeypot ?? null,
    holders_count: t.attributes?.holders?.count ?? null,
    developer_address: t.attributes?.developer_address || null,
    developer_holding_pct: num(t.attributes?.developer_holding_percentage),
    launchpad: t.attributes?.launchpad_details
      ? {
          graduation_pct: num(t.attributes.launchpad_details.graduation_percentage),
          completed: t.attributes.launchpad_details.completed ?? null,
          completed_at: t.attributes.launchpad_details.completed_at || null,
          migrated_pool: t.attributes.launchpad_details.migrated_destination_pool_address || null,
        }
      : null,
  }));
  return { ok: true, data: tokens, cached: r.cached };
}

/**
 * OHLCV candles. Response rows: [timestamp, open, high, low, close, volume].
 * NO liquidity/reserve in OHLCV — only price + volume history.
 * timeframe: day | hour | minute. aggregate: bucket size. limit: max candles.
 * before_timestamp: paginate backwards (verified: walks back past 30 days).
 * include_empty_intervals: zero-trade days appear as explicit zero-volume
 * candles instead of being omitted (Citra §8.4). A candle that is still
 * absent after that is "no data", not zero.
 */
export async function getOhlcv(address, timeframe = 'day', { aggregate = 1, limit = 30, before = null, include_empty_intervals = false } = {}) {
  const q = new URLSearchParams({ aggregate: String(aggregate), limit: String(limit) });
  if (before) q.set('before_timestamp', String(before));
  if (include_empty_intervals) q.set('include_empty_intervals', 'true');
  const r = await gtFetch(`/networks/${NETWORK}/pools/${address}/ohlcv/${timeframe}?${q}`, {
    ttl: config.ttl.ohlcv,
  });
  if (!r.ok) return r;
  const rows = r.data.data?.attributes?.ohlcv_list || [];
  return {
    ok: true,
    data: rows.map(([ts, o, h, l, c, v]) => ({
      timestamp: ts,
      open: o,
      high: h,
      low: l,
      close: c,
      volume_usd: v,
    })),
    cached: r.cached,
  };
}

export async function getToken(address) {
  const r = await gtFetch(`/networks/${NETWORK}/tokens/${address}`, { ttl: config.ttl.poolDetail });
  if (!r.ok) return r;
  const a = r.data.data?.attributes || {};
  return {
    ok: true,
    data: {
      address: a.address || address,
      name: a.name || null,
      symbol: a.symbol || null,
      decimals: a.decimals ?? null,
      price_usd: num(a.price_usd),
      fdv_usd: num(a.fdv_usd),
      market_cap_usd: num(a.market_cap_usd),
      total_reserve_usd: num(a.total_reserve_in_usd),
      volume_usd_h24: num(a.volume_usd?.h24),
      coingecko_coin_id: a.coingecko_coin_id || null,
      launchpad: a.launchpad_details
        ? {
            graduation_pct: num(a.launchpad_details.graduation_percentage),
            completed: a.launchpad_details.completed ?? null,
            completed_at: a.launchpad_details.completed_at || null,
            migrated_pool: a.launchpad_details.migrated_destination_pool_address || null,
          }
        : null,
    },
    cached: r.cached,
  };
}

export async function getTokenPools(address) {
  const r = await gtFetch(`/networks/${NETWORK}/tokens/${address}/pools?include=base_token,quote_token,dex`, {
    ttl: config.ttl.poolDetail,
  });
  if (!r.ok) return r;
  return { ok: true, data: normalizePoolList(r.data), cached: r.cached };
}
