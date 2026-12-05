// Integration checks for Tahap 2 — run with the server up:
//   npm start            (in another shell, port 3000)
//   node test/integration.mjs
// Every check asserts REAL data (snapshot + live upstream), never mocks.
// Exit 0 = all PASS; exit 1 = any FAIL. NOT VERIFIED is reported, not hidden.
import { computeAnalysis, tokenDetail, loadRegistry, aggregateTokens } from '../lib/analysis.mjs';
import { generateSnapshotInsights } from '../lib/insights.mjs';
import { listSnapshots, readSnapshot } from '../lib/cache.mjs';

const BASE = 'http://localhost:3000';
let pass = 0;
let fail = 0;
let notVerified = 0;

function check(name, ok, detail = '') {
  if (ok === null) {
    notVerified++;
    console.log(`NOT VERIFIED  ${name}${detail ? ' — ' + detail : ''}`);
  } else if (ok) {
    pass++;
    console.log(`PASS          ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    console.log(`FAIL          ${name}${detail ? ' — ' + detail : ''}`);
  }
}

async function get(path) {
  try {
    const r = await fetch(BASE + path);
    const body = await r.json().catch(() => null);
    return { status: r.status, body };
  } catch (e) {
    return { status: 0, body: null, error: String(e?.message || e) };
  }
}

// ---------- Part A: in-process analysis on the real snapshot ---------------
const dates = listSnapshots().map((s) => s.date);
check('A1 snapshot exists for today', dates.length >= 1, `dates: ${dates.join(', ')}`);
const a = computeAnalysis();
check('A2 computeAnalysis returns as_of + overview', !!a.as_of && !!a.overview, `as_of=${a.as_of}`);
check(
  'A3 token count > 0 and pools >= tokens',
  a.overview.tokens_analyzed > 0 && a.overview.pools_analyzed >= a.overview.tokens_analyzed,
  `tokens=${a.overview.tokens_analyzed} pools=${a.overview.pools_analyzed}`,
);
const bandN = a.prevalence_by_band.reduce((s, b) => s + b.n, 0);
check('A4 age bands partition all aged tokens', bandN === a.overview.tokens_analyzed, `bands sum=${bandN}`);
const tierSum = ['T0', 'T1', 'T2', 'T3', 'T4', 'unknown'].reduce((s, t) => s + a.tiers.tokens[t], 0);
check('A5 token tiers sum to token count', tierSum === a.overview.tokens_analyzed, `sum=${tierSum}`);
const inRange = (x) => x === null || (x >= 0 && x <= 1);
check(
  'A6 all rates + CIs in [0,1]',
  a.prevalence_by_band.every((b) => inRange(b.tau1.rate) && inRange(b.tau1.ci.lo) && inRange(b.tau1.ci.hi) && inRange(b.tau2.rate)) &&
    inRange(a.overview.pct_real_liquidity_tau1) &&
    inRange(a.overview.pct_healthy_tau2),
);
check(
  'A7 longitudinal 7d NOT measurable yet (first snapshot 5 Dec -> earliest 12 Dec)',
  a.longitudinal.length > 0 && a.longitudinal.every((l) => l.survival_7d.measurable === false) && a.first_longitudinal_7d_date === '2026-12-12',
  `earliest=${a.first_longitudinal_7d_date}`,
);
check(
  'A8 longitudinal 30d earliest = 2027-01-04',
  a.first_longitudinal_30d_date === '2027-01-04',
  `earliest=${a.first_longitudinal_30d_date}`,
);
check(
  'A9 graduation rate measurable with coverage note',
  a.graduation.bonding_pools > 0 && inRange(a.graduation.rate) && !!a.graduation.coverage_note,
  `bonding=${a.graduation.bonding_pools} graduated=${a.graduation.graduated} rate=${a.graduation.rate}`,
);
check(
  'A10 prevalence >=7d NOT reportable (n<20) — raw counts only',
  a.prevalence_7d.tau1.reportable === false && a.prevalence_7d.tau1.n < 20,
  `n=${a.prevalence_7d.tau1.n} k=${a.prevalence_7d.tau1.k}`,
);
const insights = generateSnapshotInsights(a, readSnapshot(a.as_of)?.pools || []);
check('A11 snapshot insights = I1,I2,I3,I5,I7', insights.map((i) => i.id).join(',') === 'I5,I1,I2,I3,I7', insights.map((i) => `${i.id}:${i.status}`).join(' '));
check(
  'A12 I3 not-yet-available with 1 snapshot (needs >= 2)',
  insights.find((i) => i.id === 'I3')?.status === 'not-yet-available',
);
check(
  'A13 every insight has conclusion + period + method + source + limitation',
  insights.every((i) => i.conclusion && i.period && i.method && i.source && i.limitation),
);
const { pools } = loadRegistry();
const tokens = aggregateTokens({ pools }, a.as_of);
const t0 = tokens[0];
check('A14 tokenDetail works for a real mint', !!tokenDetail(t0.mint)?.token, `mint=${t0.mint.slice(0, 8)} symbol=${t0.symbol}`);

// ---------- Part B: HTTP routes (server must be running) --------------------
const health = await get('/api/health');
check('B1 /api/health 200 + snapshots listed', health.status === 200 && Array.isArray(health.body?.snapshots) && health.body.snapshots.length >= 1, `status=${health.status}`);

const analysis = await get('/api/analysis');
check(
  'B2 /api/analysis 200 + insights + sol price',
  analysis.status === 200 && Array.isArray(analysis.body?.insights) && analysis.body.insights.length === 5 && !!analysis.body.solana_price?.price_usd,
  `status=${analysis.status} insights=${analysis.body?.insights?.length} sol=${analysis.body?.solana_price?.price_usd}`,
);

const cohorts = await get('/api/cohorts');
check(
  'B3 /api/cohorts 200 + prospective cohort present',
  cohorts.status === 200 && Array.isArray(cohorts.body?.cohorts) && cohorts.body.cohorts.some((c) => c.prospective),
  `cohorts=${cohorts.body?.cohorts?.length}`,
);

const tokenList = await get('/api/tokens?limit=3&sort=reserve');
check(
  'B4 /api/tokens 200 + sorted by reserve desc',
  tokenList.status === 200 && tokenList.body?.tokens?.length === 3 && tokenList.body.tokens[0].totalReserve >= tokenList.body.tokens[2].totalReserve,
  `top reserve=${tokenList.body?.tokens?.[0]?.totalReserve}`,
);

const tokDetail = await get(`/api/tokens/${t0.mint}`);
check(
  'B5 /api/tokens/:address 200 + analysis block',
  tokDetail.status === 200 && !!tokDetail.body?.analysis?.token && tokDetail.body.symbol === t0.symbol,
  `symbol=${tokDetail.body?.symbol}`,
);

const snapPool = readSnapshot(a.as_of)?.pools?.[0];
const poolDetail = snapPool ? await get(`/api/pools/${snapPool.address}`) : { status: 0 };
check(
  'B6 /api/pools/:address 200 + metrics (tier, turnover, alive, volume_analysis)',
  poolDetail.status === 200 && !!poolDetail.body?.metrics?.tier && !!poolDetail.body?.metrics?.turnover && !!poolDetail.body?.metrics?.volume_analysis,
  `tier=${poolDetail.body?.metrics?.tier} turnover=${poolDetail.body?.metrics?.turnover?.band}`,
);

const activity = await get('/api/activity?date=2026-11-19&t=7&limit=1');
check(
  'B7 /api/activity (historical cohort) 200 + measurable + checked>=1',
  activity.status === 200 && activity.body?.measurable === true && activity.body?.checked >= 1,
  `cohort=${activity.body?.cohort_date} checked=${activity.body?.checked} active=${activity.body?.active}`,
);

const ohlcvInsights = await get('/api/insights/ohlcv');
check(
  'B8 /api/insights/ohlcv 200 + I4 + I6 present',
  ohlcvInsights.status === 200 && Array.isArray(ohlcvInsights.body?.insights) && ohlcvInsights.body.insights.some((i) => i.id === 'I4') && ohlcvInsights.body.insights.some((i) => i.id === 'I6'),
  `status=${ohlcvInsights.status} ids=${ohlcvInsights.body?.insights?.map((i) => i.id + ':' + i.status).join(' ')}`,
  // Note: first call takes ~1 min (OHLCV per pool, 20/min self-cap).
);

const overview = await get('/api/overview');
check(
  'B9 /api/overview 200 + SOL price + launchpads',
  overview.status === 200 && !!overview.body?.solana?.price_usd && Array.isArray(overview.body?.launchpads),
  `sol=${overview.body?.solana?.price_usd}`,
);

const page = await fetch(BASE + '/').then((r) => r.text()).catch(() => '');
check('B10 / serves the dashboard HTML', page.includes('Solana Launch Survival') && page.includes('decayChart') && page.includes('insights'), `bytes=${page.length}`);

// ---------- Part C: collector + snapshot hygiene ----------------------------
const snap = readSnapshot(a.as_of);
const withLp = (snap?.pools || []).filter((p) => p.launchpad).length;
check('C1 snapshot has launchpad-enriched pools (pools/multi)', withLp > 0, `${withLp}/${snap?.pools?.length} pools have launchpad data`);
check(
  'C2 snapshot pools have first_seen_at + last_seen_at',
  (snap?.pools || []).every((p) => p.first_seen_at && p.last_seen_at),
);
const { execSync } = await import('node:child_process');
const { existsSync, readFileSync } = await import('node:fs');
let keyLeak = false;
try {
  // Demo keys look like CG-xxxx... .env is EXCLUDED: it legitimately holds
  // the Demo key (obtained 6 Dec 2026). The check is that no key value
  // appears anywhere else in the repo.
  const out = execSync('grep -rE "CG-[A-Za-z0-9]{10,}" app/ --exclude-dir=node_modules --exclude=".env" --exclude=".env.example" --include="*.mjs" --include="*.js" --include="*.md" --include="*.json" 2>/dev/null || true', { cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8' });
  keyLeak = out.trim().length > 0;
} catch {
  keyLeak = null;
}
const envExists = existsSync(new URL('../.env', import.meta.url).pathname);
const gitignore = readFileSync(new URL('../.gitignore', import.meta.url).pathname, 'utf8');
const envGitignored = gitignore.split('\n').some((l) => l.trim() === '.env');
check(
  'C3 no API key value in repo files (excluding .env); .env exists and is gitignored',
  keyLeak === false && envExists === true && envGitignored === true,
  keyLeak === null ? 'grep unavailable' : !envExists ? '.env missing' : !envGitignored ? '.env NOT gitignored' : '.env present + gitignored',
);

// ---------- Part D: Tahap 3 fix regressions ---------------------------------
const nullReserveTokens = tokens.filter((t) => t.totalReserve === null);
const zeroReserveTokens = tokens.filter((t) => t.totalReserve === 0);
check(
  'D1 F1 null-reserve tokens are UNKNOWN (not T0 failures)',
  nullReserveTokens.length > 0 &&
    nullReserveTokens.every((t) => t.aliveUnknown === true && t.aliveTau1 === null && t.aliveTau2 === null && t.tier === null) &&
    a.tiers.tokens.unknown === nullReserveTokens.length,
  `null-reserve tokens=${nullReserveTokens.length} unknown bucket=${a.tiers.tokens.unknown}`,
);
check(
  'D2 F1 reported-0 reserve tokens are T0 FAILURES (not unknown)',
  zeroReserveTokens.length > 0 &&
    zeroReserveTokens.every((t) => t.aliveUnknown === false && t.aliveTau1 === false && t.tier === 'T0'),
  `zero-reserve tokens=${zeroReserveTokens.length} (${zeroReserveTokens.map((t) => t.symbol).join(', ')})`,
);
check(
  'D3 F-C6f /api/activity with checked<5 returns reliable:false',
  activity.body?.reliable === false && activity.body?.checked < 5,
  `checked=${activity.body?.checked} reliable=${activity.body?.reliable}`,
);
const badSort = await get('/api/pools/top?sort=reserve_in_usd_desc&page=1');
check(
  'D4 S2 invalid sort falls back to default (200, not 502)',
  badSort.status === 200 && Array.isArray(badSort.body),
  `status=${badSort.status}`,
);
const badPage = await get('/api/pools/top?page=abc');
check(
  'D5 S4 non-numeric page falls back to 1 (200, not 500)',
  badPage.status === 200 && Array.isArray(badPage.body),
  `status=${badPage.status}`,
);
const badDate = await get('/api/activity?date=not-a-date');
check(
  'D6 S3 /api/activity?date=not-a-date -> 400',
  badDate.status === 400,
  `status=${badDate.status}`,
);
const longQuery = await get(`/api/search?q=${'a'.repeat(201)}`);
check(
  'D7 S5 /api/search with q > 200 chars -> 400',
  longQuery.status === 400,
  `status=${longQuery.status}`,
);
check(
  'D8 F1 data_quality splits null vs <=0 reserve (sum = total)',
  Number.isInteger(a.data_quality.invalid_reserve_null) &&
    Number.isInteger(a.data_quality.invalid_reserve_zero_or_negative) &&
    a.data_quality.invalid_reserve_null + a.data_quality.invalid_reserve_zero_or_negative === a.data_quality.invalid_reserve_in_latest &&
    a.data_quality.invalid_reserve_null > 0,
  `null=${a.data_quality.invalid_reserve_null} <=0=${a.data_quality.invalid_reserve_zero_or_negative} total=${a.data_quality.invalid_reserve_in_latest}`,
);
check(
  'D9 F5 overview headline rates carry Wilson 95% CIs',
  !!a.overview.pct_real_liquidity_tau1_ci && a.overview.pct_real_liquidity_tau1_ci.lo !== null &&
    !!a.overview.pct_healthy_tau2_ci && !!a.overview.pct_dormant_ci,
  `tau1 CI=[${a.overview.pct_real_liquidity_tau1_ci?.lo?.toFixed(3)}, ${a.overview.pct_real_liquidity_tau1_ci?.hi?.toFixed(3)}]`,
);

console.log(`\nRESULT: ${pass} PASS, ${fail} FAIL, ${notVerified} NOT VERIFIED`);
process.exit(fail > 0 ? 1 : 0);
