// Solana Launch Survival — dashboard frontend (UI/UX redesign, 6 Dec 2026).
// All data comes from this app's own /api/* routes (no direct upstream calls).
// Every section has a loading / error / empty state; nothing is invented.
// Hash router: #/overview, #/analytics, #/tokens, #/pools, #/insights, #/methodology.
const $ = (id) => document.getElementById(id);

const fmtUsd = (x) =>
  x === null || x === undefined || !Number.isFinite(x)
    ? 'n/a'
    : x >= 1000
      ? '$' + Math.round(x).toLocaleString('en-US')
      : '$' + x.toFixed(2);
const fmtPct = (x) =>
  x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : (x * 100).toFixed(1) + '%';
const fmtInt = (x) => (x === null || x === undefined ? 'n/a' : Number(x).toLocaleString('en-US'));
const fmtCI = (ci) =>
  !ci || ci.lo === null || ci.hi === null ? 'n/a' : `[${fmtPct(ci.lo)} – ${fmtPct(ci.hi)}]`;
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeAgo = (iso) => {
  if (!iso) return 'n/a';
  const d = new Date(iso);
  return d.toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }) + ' WIB';
};
const fmtUtc = (iso) => {
  if (!iso) return 'n/a';
  const d = new Date(iso);
  return d.toLocaleString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) +
    ' - ' + d.toLocaleString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: true }) + ' (UTC)';
};

async function getJson(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ---------- shared state ----------
const state = {
  analysis: null,      // /api/analysis
  overview: null,      // /api/overview
  health: null,        // /api/health
  ohlcv: null,         // /api/insights/ohlcv (slow first call)
  ohlcvFailed: null,
  tokens: [],          // /api/tokens (top 200 by current sort)
  tokensSort: 'reserve',
  tokensTotal: 0,
  snapshot: null,      // latest complete snapshot { date, pools, fetched_at }
  snapshotMeta: null,  // { date, pools, fetched_at, isPartial, newerPartial }
  poolTab: 'snapshot',
  poolPage: 1,
  poolPageSize: 25,
  snapshotPoolsFiltered: [],
};
let decayChart = null;
let tierChart = null;
let launchpadChart = null;
let priceChart = null;
let volChart = null;

function rateCell(prev) {
  if (!prev) return '<td class="num">n/a</td>';
  if (!prev.reportable) {
    return `<td class="num" title="n < 20 — rate not reported; raw counts only">— <span class="muted">(n=${prev.n} &lt; 20; ${prev.k}/${prev.n} alive)</span></td>`;
  }
  const lowConf = prev.lowConfidence
    ? '<br><span class="muted">low confidence (n 20–29)</span>'
    : '';
  return `<td class="num">${fmtPct(prev.rate)} <span class="muted">(${prev.k}/${prev.n})</span><br><span class="muted">CI ${fmtCI(prev.ci)}</span>${lowConf}</td>`;
}

function insightCard(ins, compact = false) {
  const badge = ins.status === 'available'
    ? '<span class="badge ok">available</span>'
    : '<span class="badge warn">not yet available</span>';
  if (compact) {
    return `<article class="insight-card ${ins.status !== 'available' ? 'na' : ''}">
      <h3>${esc(ins.id)} — ${esc(ins.title)} ${badge}</h3>
      <p>${esc(ins.conclusion)}</p>
    </article>`;
  }
  return `<article class="insight-card ${ins.status !== 'available' ? 'na' : ''}">
    <h3>${esc(ins.id)} — ${esc(ins.title)} ${badge}</h3>
    <p>${esc(ins.conclusion)}</p>
    <dl class="meta-grid">
      <div><dt>Period</dt><dd>${esc(ins.period || 'n/a')}</dd></div>
      <div><dt>Method</dt><dd>${esc(ins.method || 'n/a')}</dd></div>
      <div><dt>Source</dt><dd>${esc(ins.source || 'n/a')}</dd></div>
      <div><dt>Limitations</dt><dd>${esc(ins.limitation || 'n/a')}</dd></div>
    </dl>
    <details><summary>Supporting data</summary><pre>${esc(JSON.stringify(ins.supporting_data ?? {}, null, 2))}</pre></details>
  </article>`;
}

// ---------- router ----------
const PAGES = ['overview', 'analytics', 'tokens', 'pools', 'insights', 'methodology'];
function currentPage() {
  const h = (location.hash || '#/overview').replace(/^#\/?/, '').split('/')[0];
  return PAGES.includes(h) ? h : 'overview';
}
function showPage(page) {
  for (const p of PAGES) {
    const el = $('page-' + p);
    if (el) el.hidden = p !== page;
  }
  document.querySelectorAll('#mainNav .menu-item').forEach((a) => {
    a.classList.toggle('active', a.dataset.page === page);
  });
  window.scrollTo({ top: 0 });
  // Render the page (data is loaded once; renderers are cheap and idempotent).
  if (page === 'analytics') renderAnalytics();
  if (page === 'tokens') renderTokens();
  if (page === 'pools') renderPools();
  if (page === 'insights') renderInsights();
  if (page === 'methodology') renderMethodology();
}
window.addEventListener('hashchange', () => showPage(currentPage()));

// ---------- data loading ----------
async function loadCore() {
  const [a, o, h] = await Promise.all([getJson('/api/analysis'), getJson('/api/overview'), getJson('/api/health')]);
  if (a.ok) state.analysis = a.data;
  if (o.ok) state.overview = o.data;
  if (h.ok) state.health = h.data;
  if (!a.ok) {
    $('leadInsight').textContent = 'Failed to load analysis: ' + a.error;
  }
  renderLastUpdated();
  renderHeaderStatus();
  renderOverview();
  renderAnalytics();
}

async function loadOhlcvInsights() {
  const r = await getJson('/api/insights/ohlcv');
  if (r.ok) {
    state.ohlcv = r.data;
  } else {
    state.ohlcvFailed = r.error;
  }
  // Re-render the pages that use I4/I6.
  renderOverviewKeyInsights();
  if (currentPage() === 'insights') renderInsights();
}

// Latest COMPLETE snapshot: the inventory date with the most pools.
// A same-day snapshot written by the new-pools fetch is partial until the
// daily collector (12:00 WIB) re-observes every pool into it.
async function loadSnapshot() {
  const inv = await getJson('/api/snapshots');
  if (!inv.ok || !Array.isArray(inv.data) || inv.data.length === 0) return;
  const sorted = inv.data.slice().sort((x, y) => (y.pools || 0) - (x.pools || 0));
  const best = sorted[0];
  const newest = inv.data.slice().sort((x, y) => String(y.date).localeCompare(String(x.date)))[0];
  const r = await getJson(`/api/snapshots/${encodeURIComponent(best.date)}`);
  if (!r.ok) return;
  state.snapshot = r.data;
  state.snapshotMeta = {
    date: best.date,
    pools: best.pools,
    fetched_at: best.fetched_at,
    isPartial: newest.date !== best.date,
    newerPartial: newest.date !== best.date ? newest : null,
  };
  renderMarketTotals();
  renderPoolDexFilter();
  renderPools();
}

async function loadTokens(sort = 'reserve') {
  state.tokensSort = sort;
  const r = await getJson(`/api/tokens?sort=${encodeURIComponent(sort)}&limit=200`);
  if (!r.ok) {
    state.tokens = [];
    $('tokenCount').textContent = 'Failed to load tokens: ' + r.error;
    return;
  }
  state.tokens = r.data.tokens || [];
  state.tokensTotal = r.data.count || 0;
  renderTokens();
  renderVolumeTable();
}

// Client-side token aggregation from the snapshot (same rules as the server:
// sum reserves per mint, tier thresholds, turnover). Used for watchlists and
// concentration, which the /api/tokens list (top 200 by reserve) cannot
// provide — the smallest-reserve tokens are not in the top 200.
function aggregateSnapshotTokens() {
  const pools = state.snapshot?.pools || [];
  const byMint = new Map();
  for (const p of pools) {
    const mint = p.base_token?.address || null;
    if (!mint) continue;
    const cur = byMint.get(mint) || {
      mint,
      symbol: p.base_token?.symbol || null,
      name: p.base_token?.name || null,
      poolsCount: 0,
      totalReserve: 0,
      totalVolumeH24: 0,
      launchDate: null,
      primaryDex: p.dex_id || null,
    };
    cur.poolsCount += 1;
    if (typeof p.reserve_usd === 'number') cur.totalReserve += p.reserve_usd;
    const v = p.volume_usd?.h24;
    if (typeof v === 'number') cur.totalVolumeH24 += v;
    if (p.pool_created_at && (!cur.launchDate || p.pool_created_at < cur.launchDate)) cur.launchDate = p.pool_created_at;
    byMint.set(mint, cur);
  }
  const snapDate = state.snapshotMeta?.date || state.snapshot?.date || null;
  const out = [...byMint.values()].map((t) => {
    const tier = t.totalReserve < 100 ? 'T0' : t.totalReserve < 1000 ? 'T1' : t.totalReserve < 10000 ? 'T2' : t.totalReserve < 100000 ? 'T3' : 'T4';
    const turnover = t.totalReserve >= 100 && t.totalReserve > 0 ? t.totalVolumeH24 / t.totalReserve : null;
    const ageDays = t.launchDate && snapDate
      ? Math.max(0, Math.floor((new Date(snapDate + 'T00:00:00Z') - new Date(t.launchDate)) / 86400000))
      : null;
    return { ...t, tier, totalTurnover: turnover, ageDays };
  });
  return out;
}

// ---------- header: live status (LOCAL DASHBOARD) ----------
// Shows only real values from /api/health: latest snapshot date + pool
// count and the CoinGecko key state. The dot is green only once the health
// fetch has succeeded; amber while loading/unavailable. Never fabricated.
function renderHeaderStatus() {
  const el = $('hdrStatus');
  const dot = $('hdrDot');
  const h = state.health;
  if (!h) {
    el.textContent = 'Status unavailable';
    dot.className = 'hdr-dot hdr-dot-warn';
    return;
  }
  const snaps = h.snapshots || [];
  const key = h.limits?.coingecko_key || 'keyless';
  const keyShort = key === 'configured (demo key)' ? 'Demo key' : 'Keyless';
  if (!snaps.length) {
    el.textContent = `No snapshot yet · ${keyShort}`;
  } else {
    const latest = snaps.slice().sort((x, y) => String(y.date).localeCompare(String(x.date)))[0];
    el.textContent = `Snapshot ${latest.date} · ${fmtInt(latest.pools)} pools · ${keyShort}`;
  }
  dot.className = 'hdr-dot hdr-dot-ok';
}

// ---------- sidebar: last updated + refresh ----------
function renderLastUpdated() {
  const snaps = state.health?.snapshots || state.overview?.snapshots || [];
  if (!snaps.length) {
    $('lastUpdated').textContent = 'No snapshot yet';
    return;
  }
  const latest = snaps.slice().sort((x, y) => String(y.date).localeCompare(String(x.date)))[0];
  $('lastUpdated').textContent = `${latest.date} · ${fmtUtc(latest.fetched_at)}`;
}

async function refreshAll() {
  const btn = $('refreshBtn');
  btn.disabled = true;
  btn.textContent = '…';
  const [a, o, h] = await Promise.all([getJson('/api/analysis'), getJson('/api/overview'), getJson('/api/health')]);
  if (a.ok) state.analysis = a.data;
  if (o.ok) state.overview = o.data;
  if (h.ok) state.health = h.data;
  renderLastUpdated();
  renderHeaderStatus();
  renderOverview();
  renderAnalytics();
  renderTokens();
  renderPools();
  renderInsights();
  renderMethodology();
  btn.disabled = false;
  btn.textContent = '↻';
}
$('refreshBtn').addEventListener('click', refreshAll);

// ---------- OVERVIEW ----------
function renderOverview() {
  const a = state.analysis;
  const o = state.overview;
  if (!a) return;
  const ov = a.overview;
  const sol = a.solana_price || {};

  // Banner meta: SOL price + snapshot date.
  $('bannerMeta').textContent =
    `Snapshot ${a.as_of} · ${a.snapshot_dates.length} day${a.snapshot_dates.length === 1 ? '' : 's'} of observation ` +
    `(${a.snapshot_dates.join(', ')}) · SOL ${sol.price_usd ? fmtUsd(sol.price_usd) + ' (' + (sol.change_24h_pct >= 0 ? '+' : '') + sol.change_24h_pct.toFixed(1) + '% / 24h)' : 'n/a'} · ` +
    `Sources: CoinGecko + GeckoTerminal`;

  // Lead insight (I5).
  const i5 = (a.insights || []).find((i) => i.id === 'I5');
  if (i5) $('leadInsight').textContent = i5.conclusion;

  // Four metric cards — NO change percentages (no comparison data) and NO
  // mini time charts (only 1 complete snapshot day). Each card carries its
  // counts + Wilson 95% CI instead.
  const cards = [
    { icon: '🪙', label: 'Total Tokens', value: fmtInt(ov.tokens_analyzed), delta: `${fmtInt(ov.pools_analyzed)} pools · ${fmtInt(ov.tokens_with_reserve_data)} with reserve data` },
    { icon: '🧊', label: 'Total Pools', value: fmtInt(ov.pools_analyzed), delta: `snapshot ${esc(a.as_of)} · ${fmtInt(ov.tokens_not_in_latest_snapshot || 0)} tokens not in latest snapshot` },
    { icon: '💧', label: 'Liquidity ≥ $1K', value: fmtPct(ov.pct_real_liquidity_tau1), delta: `<b>${fmtInt(ov.count_real_liquidity_tau1)}</b> of ${fmtInt(ov.tokens_with_known_alive_tau1)} tokens · CI ${fmtCI(ov.pct_real_liquidity_tau1_ci)}` },
    { icon: '🛡️', label: 'Healthy Liquidity', value: fmtPct(ov.pct_healthy_tau2), delta: `<b>${fmtInt(ov.count_healthy_tau2)}</b> of ${fmtInt(ov.tokens_with_known_alive_tau2)} tokens ≥ $10,000 · CI ${fmtCI(ov.pct_healthy_tau2_ci)}` },
  ];
  $('metricCards').innerHTML = cards.map((c) => `<div class="card"><div class="label"><span class="c-ico">${c.icon}</span>${esc(c.label)}</div><div class="value">${c.value}</div><div class="delta">${c.delta}</div></div>`).join('');

  renderMarketTotals();
  renderLaunchpad();
  renderTrending();
  renderOverviewKeyInsights();
}

function renderMarketTotals() {
  const snap = state.snapshot;
  const meta = state.snapshotMeta;
  const box = $('marketTotals');
  const note = $('marketChartNote');
  if (!snap || !meta) {
    box.innerHTML = '';
    note.textContent = 'Loading snapshot totals…';
    return;
  }
  let totalReserve = 0;
  let totalVol = 0;
  for (const p of snap.pools || []) {
    if (typeof p.reserve_usd === 'number') totalReserve += p.reserve_usd;
    const v = p.volume_usd?.h24;
    if (typeof v === 'number') totalVol += v;
  }
  box.innerHTML = `
    <div class="t-item"><div class="t-label">Total Liquidity</div><div class="t-value">${fmtUsd(totalReserve)}</div></div>
    <div class="t-item"><div class="t-label">Trading Volume 24h</div><div class="t-value">${fmtUsd(totalVol)}</div></div>
    <div class="t-item"><div class="t-label">Pools in snapshot</div><div class="t-value">${fmtInt(snap.pools.length)}</div></div>`;
  const obsDays = state.analysis?.snapshot_dates?.length || 1;
  note.innerHTML =
    `Only <b>${obsDays} day${obsDays === 1 ? '' : 's'}</b> of observation (snapshot ${esc(meta.date)}, ${fmtInt(meta.pools)} pools). ` +
    `A liquidity/volume time series needs at least 2 complete daily snapshots — the first comparable trend appears after the next daily collection (12:00 WIB). ` +
    (meta.isPartial
      ? `A newer snapshot from ${esc(meta.newerPartial.date)} is still being collected (${fmtInt(meta.newerPartial.pools)} pools so far); totals above use the last complete snapshot (${esc(meta.date)}).`
      : '') +
    ` The 7D / 30D / 90D periods stay disabled until that much history exists.`;
}

function renderLaunchpad() {
  const o = state.overview;
  const legend = $('launchpadLegend');
  const note = $('launchpadNote');
  if (!o) {
    note.textContent = 'Loading…';
    return;
  }
  const rows = (o.launchpads || []).slice().sort((x, y) => y.count - x.count);
  const total = rows.reduce((s, x) => s + x.count, 0);
  if (!rows.length || total === 0) {
    legend.innerHTML = '';
    note.textContent = 'No launchpad breakdown available yet (the new-pools sample is empty).';
    return;
  }
  const palette = ['#22D3C5', '#3478F6', '#F5A623', '#7138F5', '#2DD978', '#F45B69'];
  const top = rows.slice(0, 5);
  const rest = rows.slice(5);
  const restCount = rest.reduce((s, x) => s + x.count, 0);
  const labels = top.map((r) => r.dex_id);
  const values = top.map((r) => r.count);
  const colors = top.map((_, i) => palette[i % palette.length]);
  if (restCount > 0) {
    labels.push('Others');
    values.push(restCount);
    colors.push('#6B7396');
  }
  if (launchpadChart) launchpadChart.destroy();
  launchpadChart = new Chart($('launchpadDonut'), {
    type: 'doughnut',
    data: { labels, datasets: [{ data: values, backgroundColor: colors, borderColor: '#15172E', borderWidth: 2 }] },
    options: {
      responsive: true, cutout: '62%',
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => ` ${c.label}: ${c.parsed} pools (${((c.parsed / total) * 100).toFixed(1)}%)` } },
      },
    },
  });
  legend.innerHTML = labels.map((l, i) => `<div class="lg-row"><span class="sw" style="background:${colors[i]}"></span>${esc(l)}<span class="lg-val">${fmtInt(values[i])} pools · ${((values[i] / total) * 100).toFixed(1)}%</span></div>`).join('');
  note.textContent =
    `New pools by launchpad — latest ${fmtInt(total)} new pools sampled (live). ` +
    `This is the launch activity right now, not the whole market: pump.fun dominates new launches. ` +
    `Full-market shares by DEX are on the Analytics page (cohort comparison).`;
}

function renderTrending() {
  const o = state.overview;
  const tb = $('trendingTable').querySelector('tbody');
  if (!o) {
    tb.innerHTML = '<tr><td colspan="5">Loading…</td></tr>';
    return;
  }
  const list = (Array.isArray(o.trending) ? o.trending : []).slice(0, 5);
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="5">No trending pools right now.</td></tr>';
    return;
  }
  tb.innerHTML = list.map((p, i) => {
    const chg = p.price_change_pct?.h24;
    const chgHtml = chg === null || chg === undefined ? 'n/a' : `<span class="${chg >= 0 ? 'up' : 'down'}">${chg >= 0 ? '▲' : '▼'} ${Math.abs(chg).toFixed(1)}%</span>`;
    return `<tr data-addr="${esc(p.address)}"><td>${i + 1}</td><td>${esc(p.name || p.address.slice(0, 8))}</td><td class="num">${fmtUsd(p.price_usd)}</td><td class="num">${chgHtml}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td></tr>`;
  }).join('');
}

function renderOverviewKeyInsights() {
  const a = state.analysis;
  const box = $('keyInsights');
  if (!a) {
    box.innerHTML = '<p class="hint">Loading…</p>';
    return;
  }
  // I5 is the lead (shown above). Key insights = the next available findings.
  const rest = (a.insights || []).filter((i) => i.id !== 'I5');
  const ohlcv = state.ohlcv?.insights || [];
  const items = [...rest, ...ohlcv].slice(0, 3);
  if (!items.length) {
    box.innerHTML = '<p class="hint">No findings yet.</p>';
    return;
  }
  box.innerHTML = items.map((i) => insightCard(i, true)).join('');
}

// ---------- ANALYTICS ----------
function renderAnalytics() {
  const a = state.analysis;
  if (!a) return;
  const ov = a.overview;

  // Tier distribution.
  const tierLabels = { T0: 'T0 — Negligible', T1: 'T1 — Very thin', T2: 'T2 — Low', T3: 'T3 — Medium', T4: 'T4 — Deep' };
  $('tierTable').querySelector('tbody').innerHTML = Object.keys(tierLabels)
    .map((t) => `<tr><td>${tierLabels[t]}</td><td class="num">${fmtInt(a.tiers.tokens[t])}</td><td class="num">${fmtInt(a.tiers.pools[t])}</td></tr>`)
    .join('') + `<tr><td>Unknown data</td><td class="num">${fmtInt(a.tiers.tokens.unknown)}</td><td class="num">${fmtInt(a.tiers.pools.unknown)}</td></tr>`;
  if (tierChart) tierChart.destroy();
  tierChart = new Chart($('tierChart'), {
    type: 'bar',
    data: {
      labels: Object.keys(tierLabels),
      datasets: [{ label: 'Tokens', data: Object.keys(tierLabels).map((t) => a.tiers.tokens[t]), backgroundColor: ['#F45B69', '#F5A623', '#3478F6', '#7138F5', '#2DD978'] }],
    },
    options: {
      responsive: true, plugins: { legend: { display: false } },
      scales: { x: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } }, y: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } } },
    },
  });

  // Prevalence by age band.
  const bands = a.prevalence_by_band || [];
  $('decayTable').querySelector('tbody').innerHTML = bands
    .map((b) => `<tr><td>${esc(b.label)}</td><td class="num">${fmtInt(b.n)}</td>${rateCell(b.tau1)}${rateCell(b.tau2)}<td class="num">${fmtUsd(b.median_reserve_usd)}</td></tr>`)
    .join('');
  $('decayNote').textContent =
    `Prevalence ≥ 7 days: ${a.prevalence_7d?.tau1?.reportable ? fmtPct(a.prevalence_7d.tau1.rate) + ' (n=' + a.prevalence_7d.tau1.n + ', CI ' + fmtCI(a.prevalence_7d.tau1.ci) + ')' : 'not reported (n=' + (a.prevalence_7d?.tau1?.n ?? 0) + ' < 20)'} · ` +
    `Prevalence ≥ 30 days: ${a.prevalence_30d?.tau1?.reportable ? fmtPct(a.prevalence_30d.tau1.rate) + ' (n=' + a.prevalence_30d.tau1.n + ')' : 'not reported (n=' + (a.prevalence_30d?.tau1?.n ?? 0) + ' < 20)'}. ` +
    `Tokens without reserve data are not counted as failed — see the Methodology page.`;
  if (decayChart) decayChart.destroy();
  decayChart = new Chart($('decayChart'), {
    type: 'bar',
    data: {
      labels: bands.map((b) => b.label),
      datasets: [
        { label: 'Real liquidity ≥ $1,000', data: bands.map((b) => (b.tau1.reportable ? +(b.tau1.rate * 100).toFixed(1) : null)), backgroundColor: '#7138F5' },
        { label: 'Healthy ≥ $10,000', data: bands.map((b) => (b.tau2.reportable ? +(b.tau2.rate * 100).toFixed(1) : null)), backgroundColor: '#22D3C5' },
      ],
    },
    options: {
      responsive: true,
      scales: {
        x: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } },
        y: { min: 0, max: 100, ticks: { color: '#9AA3C7', callback: (v) => v + '%' }, grid: { color: 'rgba(41,41,77,.5)' } },
      },
      plugins: { legend: { labels: { color: '#C9CFEA' } }, tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${c.parsed.y}%` } } },
    },
  });

  // Cohort comparison (DEX x age).
  $('cohortTable').querySelector('tbody').innerHTML = (a.cohort_comparison || [])
    .map((r) => `<tr><td>${esc(r.dex_id)}</td><td>${esc(r.band)}</td><td class="num">${fmtInt(r.n)}</td>${rateCell(r.prevalence_tau1)}<td>${fmtCI(r.prevalence_tau1.ci)}</td></tr>`)
    .join('') || '<tr><td colspan="5">No cohort data yet.</td></tr>';
  $('cohortVerdicts').innerHTML = (a.comparisons || []).length
    ? '<ul>' + a.comparisons.map((c) => `<li>Age ${esc(c.band)}: ${esc(c.a)} vs ${esc(c.b)} — ${esc(c.verdict)}</li>`).join('') + '</ul>'
    : '<p class="hint">No DEX pair can be compared yet (needs n ≥ 20 per group).</p>';

  // Survival panel.
  const long = a.longitudinal || [];
  $('survivalPanel').innerHTML =
    (long.length
      ? '<ul>' + long.map((l) => {
          const s = l.survival_7d;
          return `<li><b>Cohort ${esc(l.cohort_date)}</b> (n=${fmtInt(l.n)}): ` +
            (s.measurable
              ? `7-day survival = ${fmtPct(s.rate)} (${s.k}/${s.n} alive; ${s.unresolved} unverified; snapshot ${esc(s.snapshotDate)})`
              : `<b>not yet verified</b> — ${esc(s.reason)}; first measurable ${esc(s.earliestDate)}`) + '</li>';
        }).join('') + '</ul>'
      : '<p>No prospective cohorts yet.</p>') +
    `<p class="hint">30-day liquidity survival is first measurable on <b>${esc(a.first_longitudinal_30d_date || 'n/a')}</b> (30 days after the first snapshot ${esc(a.data_quality.first_snapshot_date)}). ` +
    `Until then, the 30-day figure is not shown as a number — only as “not yet verified”.</p>`;

  // Trends (M3/M6) — needs 2 comparable snapshots.
  const trendsTotal = a.trends_total || 0;
  $('trendsNote').innerHTML = trendsTotal > 0
    ? `${fmtInt(trendsTotal)} pool trends computed between the two latest snapshots.`
    : `No pool appears in two comparable daily snapshots yet, so no trend can be computed. ` +
      `The first trend becomes available after the daily collector completes today's re-observation (12:00 WIB) — the next snapshot must contain pools already seen before. ` +
      `7-day survival is first measurable ${esc(a.first_longitudinal_7d_date || 'n/a')}.`;

  // Cohort list (by launch date).
  renderCohortList();
  renderNewLaunches();
  renderVolumeTable();
}

async function renderCohortList() {
  const r = await getJson('/api/cohorts');
  const tb = $('cohortListTable').querySelector('tbody');
  if (!r.ok) {
    tb.innerHTML = `<tr><td colspan="4">Failed to load cohorts: ${esc(r.error)}</td></tr>`;
    return;
  }
  const cohorts = (r.data.cohorts || []).slice().sort((x, y) => (y.n || 0) - (x.n || 0));
  const top = cohorts.slice(0, 12);
  tb.innerHTML = top.length
    ? top.map((c) => `<tr><td>${esc(c.date)}</td><td class="num">${fmtInt(c.n)}</td><td>${c.prospective ? 'Prospective' : 'Discovered'}</td><td>${esc(c.completeness || '')}</td></tr>`).join('') +
      (cohorts.length > top.length ? `<tr><td colspan="4" class="muted">…and ${fmtInt(cohorts.length - top.length)} more small cohorts (n &lt; ${fmtInt(top[top.length - 1]?.n ?? 0)}), mostly single tokens discovered via new-pools/trending.</td></tr>` : '')
    : '<tr><td colspan="4">No cohorts yet.</td></tr>';
}

function renderNewLaunches() {
  const a = state.analysis;
  if (!a) return;
  const i7 = (a.insights || []).find((i) => i.id === 'I7');
  const top = i7?.supporting_data?.top || [];
  $('newLaunches').querySelector('tbody').innerHTML = top.length
    ? top.map((p) => `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_h24)}</td><td class="num">${p.turnover !== null && p.turnover !== undefined ? p.turnover.toFixed(2) + 'x (' + esc(p.turnover_band || '') + ')' : 'n/a'}</td><td>${p.graduated ? 'Graduated' : 'Bonding'}</td></tr>`).join('')
    : '<tr><td colspan="6">No new pools (&lt; 7 days) in the latest snapshot.</td></tr>';
}

function renderVolumeTable() {
  const tb = $('volumeTable')?.querySelector('tbody');
  if (!tb) return;
  if (!state.tokens.length) {
    tb.innerHTML = '<tr><td colspan="5">Loading…</td></tr>';
    return;
  }
  const top = state.tokens.slice().sort((x, y) => (y.totalVolumeH24 || 0) - (x.totalVolumeH24 || 0)).slice(0, 10);
  tb.innerHTML = top.map((t) => `<tr data-mint="${esc(t.mint)}"><td><b>${esc(t.symbol || 'n/a')}</b> <span class="muted">${esc(t.name || '')}</span></td><td class="num">${fmtUsd(t.totalReserve)}</td><td class="num">${fmtUsd(t.totalVolumeH24)}</td><td class="num">${t.totalTurnover !== null && t.totalTurnover !== undefined ? t.totalTurnover.toFixed(2) + 'x' : 'n/a'}</td><td>${esc(t.tier || 'n/a')}</td></tr>`).join('');
}

// ---------- TOKEN EXPLORER ----------
function tokenMatchesFilters(t) {
  const q = ($('tokenSearch').value || '').trim().toLowerCase();
  if (q) {
    const hay = `${t.symbol || ''} ${t.name || ''} ${t.mint || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  const tier = $('tokenTierFilter').value;
  if (tier && (t.tier || 'unknown') !== tier) return false;
  const alive = $('tokenAliveFilter').value;
  if (alive === 'yes' && t.aliveTau1 !== true) return false;
  if (alive === 'no' && t.aliveTau1 !== false) return false;
  if (alive === 'nodata' && t.aliveTau1 !== null) return false;
  const age = $('tokenAgeFilter').value;
  if (age && t.ageDays !== null && t.ageDays !== undefined) {
    if (age === '0-7' && !(t.ageDays <= 7)) return false;
    if (age === '8-30' && !(t.ageDays >= 8 && t.ageDays <= 30)) return false;
    if (age === '31-90' && !(t.ageDays >= 31 && t.ageDays <= 90)) return false;
    if (age === '90+' && !(t.ageDays > 90)) return false;
  }
  return true;
}

function renderTokens() {
  const tb = $('tokenTable').querySelector('tbody');
  if (!state.tokens.length) {
    tb.innerHTML = '<tr><td colspan="9">Loading tokens…</td></tr>';
    return;
  }
  const filtered = state.tokens.filter(tokenMatchesFilters);
  const shown = filtered.slice(0, 100);
  $('tokenCount').textContent =
    `Showing ${fmtInt(shown.length)} of ${fmtInt(filtered.length)} matching tokens ` +
    `(loaded top ${fmtInt(state.tokens.length)} by ${esc(state.tokensSort)} of ${fmtInt(state.tokensTotal)} tokens in the dataset). ` +
    `Filters apply to the loaded set; change the sort to load a different top 200.`;
  tb.innerHTML = shown.length
    ? shown.map((t) => `<tr data-mint="${esc(t.mint)}">
      <td><b>${esc(t.symbol || 'n/a')}</b><br><span class="muted">${esc(t.name || '')}</span></td>
      <td>${esc(t.launchDate || 'n/a')}</td><td class="num">${t.ageDays ?? 'n/a'}</td><td class="num">${fmtInt(t.poolsCount)}</td>
      <td class="num">${fmtUsd(t.totalReserve)}</td><td class="num">${fmtUsd(t.totalVolumeH24)}</td>
      <td class="num">${t.totalTurnover !== null && t.totalTurnover !== undefined ? t.totalTurnover.toFixed(2) + 'x' : 'n/a'}</td>
      <td>${esc(t.tier || 'n/a')}</td>
      <td>${t.aliveTau1 === null ? 'no data' : t.aliveTau1 ? 'Yes' : 'No'}</td></tr>`).join('')
    : '<tr><td colspan="9">No tokens match the current filters.</td></tr>';
}

async function loadTokenDetail(mint) {
  const box = $('tokenDetail');
  box.textContent = 'Loading token detail…';
  const r = await getJson(`/api/tokens/${encodeURIComponent(mint)}`);
  if (!r.ok) {
    box.textContent = 'Failed to load token detail: ' + r.error;
    return;
  }
  const d = r.data;
  const a = d.analysis?.token;
  const pools = d.analysis?.pools || [];
  box.innerHTML = `<h3>${esc(d.symbol || 'Token')} — ${esc(d.name || '')}</h3>
    <p class="muted">Mint: ${esc(d.address || mint)}</p>
    <p>Price: ${fmtUsd(d.price_usd)} · FDV: ${fmtUsd(d.fdv_usd)} · Market cap: ${fmtUsd(d.market_cap_usd)} · Total reserve (live): ${fmtUsd(d.total_reserve_usd)} · Vol 24h: ${fmtUsd(d.volume_usd_h24)}</p>
    ${a ? `<p>Snapshot analysis: launched ${esc(a.launchDate || 'n/a')} (age ${a.ageDays ?? 'n/a'} days) · ${fmtInt(a.poolsCount)} pools · total reserve ${fmtUsd(a.totalReserve)} · tier ${esc(a.tier || 'n/a')} · alive ≥ $1,000: ${a.aliveTau1 === null ? 'no data' : a.aliveTau1 ? 'Yes' : 'No'} · alive ≥ $10,000: ${a.aliveTau2 === null ? 'no data' : a.aliveTau2 ? 'Yes' : 'No'} · turnover ${a.totalTurnover !== null ? a.totalTurnover.toFixed(2) + 'x' : 'n/a'}</p>` : '<p>This token is not in the recorded snapshots.</p>'}
    <table><thead><tr><th>Pool</th><th>DEX</th><th class="num">Reserve</th><th class="num">Vol 24h</th><th class="num">Turnover</th><th>Tier</th><th>Alive</th><th>Trend</th></tr></thead><tbody>
    ${pools.map((p) => {
      const tr = (d.analysis?.trends || []).find((t) => t.address === p.address);
      return `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td class="num">${p.turnover?.ratio !== null && p.turnover?.ratio !== undefined ? p.turnover.ratio.toFixed(2) + 'x (' + esc(p.turnover.band || '') + ')' : 'n/a'}</td><td>${esc(p.tier || 'n/a')}</td><td>${p.alive?.alive === null ? 'no data' : p.alive?.alive ? 'Yes' : 'No'}</td><td>${tr ? `${esc(tr.cls)} (${tr.deltaPct !== null ? tr.deltaPct.toFixed(1) + '%' : '?'}) · ${esc(tr.decomposition?.cls || '')}` : 'needs 2 snapshots'}</td></tr>`;
    }).join('')}
    </tbody></table>`;
}

// ---------- POOL EXPLORER ----------
function poolTurnover(p) {
  const r = p.reserve_usd;
  const v = p.volume_usd?.h24;
  if (typeof r !== 'number' || typeof v !== 'number' || r < 100 || r <= 0) return null;
  return v / r;
}
function poolActivity(p) {
  const t = poolTurnover(p);
  if (t === null) return 'no data';
  if (t < 0.05) return 'Dormant';
  if (t < 1) return 'Normal';
  if (t < 5) return 'Hot';
  return 'Extreme';
}

function renderPoolDexFilter() {
  const sel = $('poolDexFilter');
  const pools = state.snapshot?.pools || [];
  const dexes = [...new Set(pools.map((p) => p.dex_id).filter(Boolean))].sort();
  const cur = sel.value;
  sel.innerHTML = '<option value="">All DEXes</option>' + dexes.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
  if (dexes.includes(cur)) sel.value = cur;
}

function snapshotPoolsFiltered() {
  const q = ($('poolSearch').value || '').trim().toLowerCase();
  const dex = $('poolDexFilter').value;
  return (state.snapshot?.pools || []).filter((p) => {
    if (dex && p.dex_id !== dex) return false;
    if (q) {
      const hay = `${p.name || ''} ${p.pool_name || ''} ${p.address || ''} ${p.base_token?.symbol || ''} ${p.base_token?.name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

async function renderPools() {
  const tab = state.poolTab;
  const tb = $('poolTable').querySelector('tbody');
  const countEl = $('poolCount');
  const pager = $('poolPager');
  document.querySelectorAll('#poolTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));

  if (tab === 'snapshot') {
    if (!state.snapshot) {
      tb.innerHTML = '<tr><td colspan="6">Loading snapshot pools…</td></tr>';
      countEl.textContent = 'Loading…';
      pager.innerHTML = '';
      return;
    }
    const filtered = snapshotPoolsFiltered();
    const pages = Math.max(1, Math.ceil(filtered.length / state.poolPageSize));
    if (state.poolPage > pages) state.poolPage = pages;
    const start = (state.poolPage - 1) * state.poolPageSize;
    const page = filtered.slice(start, start + state.poolPageSize);
    countEl.textContent =
      `Snapshot ${esc(state.snapshotMeta?.date || state.snapshot.date)} (${fmtInt(state.snapshot.pools.length)} pools) — ` +
      `${fmtInt(filtered.length)} matching, page ${state.poolPage} of ${pages}. ` +
      (state.snapshotMeta?.isPartial ? `Note: a newer snapshot from ${esc(state.snapshotMeta.newerPartial.date)} is still being collected (${fmtInt(state.snapshotMeta.newerPartial.pools)} pools so far).` : '');
    tb.innerHTML = page.length
      ? page.map((p) => {
          const tx = (p.transactions?.h24?.buys || 0) + (p.transactions?.h24?.sells || 0);
          return `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td class="num">${fmtInt(tx)}</td><td>${poolActivity(p)}</td></tr>`;
        }).join('')
      : '<tr><td colspan="6">No pools match the current filters.</td></tr>';
    pager.innerHTML =
      `<button type="button" id="poolPrev" ${state.poolPage <= 1 ? 'disabled' : ''}>← Prev</button>` +
      `<span>Page ${state.poolPage} / ${pages}</span>` +
      `<button type="button" id="poolNext" ${state.poolPage >= pages ? 'disabled' : ''}>Next →</button>`;
    const prev = $('poolPrev');
    const next = $('poolNext');
    if (prev) prev.addEventListener('click', () => { state.poolPage -= 1; renderPools(); });
    if (next) next.addEventListener('click', () => { state.poolPage += 1; renderPools(); });
    return;
  }

  // Live tabs (top / new) — one page of 20 from GeckoTerminal.
  pager.innerHTML = '';
  const url = tab === 'top' ? '/api/pools/top?sort=h24_volume_usd_desc&page=1' : '/api/pools/new?page=1';
  tb.innerHTML = '<tr><td colspan="6">Loading live pools…</td></tr>';
  const r = await getJson(url);
  if (!r.ok) {
    tb.innerHTML = `<tr><td colspan="6">Failed to load live pools: ${esc(r.error)}</td></tr>`;
    countEl.textContent = 'Live data unavailable.';
    return;
  }
  const list = Array.isArray(r.data) ? r.data : [];
  countEl.textContent = tab === 'top'
    ? `Top pools by 24h volume (live, ${fmtInt(list.length)} shown). For the full snapshot set, use the "Snapshot pools" tab.`
    : `Newest pools (live, ${fmtInt(list.length)} shown). For the full snapshot set, use the "Snapshot pools" tab.`;
  tb.innerHTML = list.length
    ? list.map((p) => {
        const tx = (p.transactions?.h24?.buys || 0) + (p.transactions?.h24?.sells || 0);
        return `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td class="num">${fmtInt(tx)}</td><td>${poolActivity(p)}</td></tr>`;
      }).join('')
    : '<tr><td colspan="6">No pools returned.</td></tr>';
}

async function loadPool(address) {
  const box = $('poolDetail');
  box.textContent = 'Loading pool…';
  const r = await getJson(`/api/pools/${encodeURIComponent(address)}`);
  if (!r.ok) {
    box.textContent = 'Failed to load pool: ' + r.error;
    return;
  }
  const p = r.data;
  const m = p.metrics || {};
  const va = m.volume_analysis || {};
  const infoTokens = Array.isArray(r.data.tokens) ? r.data.tokens : [];
  const infoLines = infoTokens.map((t) => {
    const bits = [];
    if (t.categories?.length) bits.push(`categories: ${esc(t.categories.join(', '))}`);
    if (t.gt_score !== null && t.gt_score !== undefined) bits.push(`GT score: ${esc(String(t.gt_score))}`);
    if (t.gt_verified !== null && t.gt_verified !== undefined) bits.push(`GT verified: ${t.gt_verified ? 'Yes' : 'No'}`);
    if (t.holders_count !== null && t.holders_count !== undefined) bits.push(`holders: ${fmtInt(t.holders_count)}`);
    if (t.is_honeypot !== null && t.is_honeypot !== undefined) bits.push(`honeypot: ${t.is_honeypot ? 'YES — caution' : 'No'}`);
    if (t.developer_address) bits.push(`developer: ${esc(t.developer_address.slice(0, 12))}…${t.developer_holding_pct !== null && t.developer_holding_pct !== undefined ? ` (${t.developer_holding_pct.toFixed(1)}%)` : ''}`);
    return `<p><b>Token info ${esc(t.symbol || t.name || t.address || 'n/a')}:</b> ${bits.length ? bits.join(' · ') : 'not available'}</p>`;
  }).join('');
  box.innerHTML = `<h3>${esc(p.name || p.address)}</h3>
    <p class="muted">Address: ${esc(p.address)}</p>
    <p>DEX: ${esc(p.dex_name || p.dex_id || 'n/a')} · Created: ${esc((p.pool_created_at || '').replace('T', ' ').replace('Z', ''))} · Price: ${fmtUsd(p.price_usd)} · Reserve: ${fmtUsd(p.reserve_usd)} · FDV: ${fmtUsd(p.fdv_usd)}</p>
    <p><b>Metrics:</b> tier ${esc(m.tier || 'n/a')} · turnover ${m.turnover?.ratio !== null && m.turnover?.ratio !== undefined ? m.turnover.ratio.toFixed(2) + 'x (' + esc(m.turnover.band || '') + ')' : 'not computed (reserve &lt; $100 or no data)'} · alive ≥ $1,000: ${m.alive_tau1?.alive === null ? 'no data' : m.alive_tau1?.alive ? 'Yes' : 'No'} · alive ≥ $10,000: ${m.alive_tau2?.alive === null ? 'no data' : m.alive_tau2?.alive ? 'Yes' : 'No'}</p>
    <p><b>Liquidity depth (M9):</b> % locked: ${m.locked_pct !== null && m.locked_pct !== undefined ? m.locked_pct.toFixed(1) + '%' : 'n/a'} · pool fee: ${m.pool_fee_pct !== null && m.pool_fee_pct !== undefined ? m.pool_fee_pct.toFixed(2) + '%' : 'n/a'} · buy/sell 24h: ${m.buy_sell_ratio !== null && m.buy_sell_ratio !== undefined ? m.buy_sell_ratio.toFixed(2) + 'x' : 'n/a'}</p>
    ${infoLines}
    <p><b>Reserve trend:</b> ${m.trend ? `${esc(m.trend.cls)} (${m.trend.deltaPct !== null ? m.trend.deltaPct.toFixed(1) + '%' : '?'}, ${fmtUsd(m.trend.deltaUsd)}) · ${m.trend.from_date} → ${m.trend.to_date} · decomposition: ${esc(m.trend.decomposition?.cls || 'n/a')}` : 'needs 2 daily snapshots (the first trend is available after the second complete snapshot)'}</p>
    <p><b>Volume vs 7-day baseline:</b> ${va.vs_baseline_7d ? `${esc(va.vs_baseline_7d.cls)} (baseline ${fmtUsd(va.vs_baseline_7d.baseline)}, today ${fmtUsd(va.vs_baseline_7d.today)})` : 'n/a'} · <b>Zero-volume streak:</b> ${va.inactivity_streak ? `${va.inactivity_streak.streak} days (${esc(va.inactivity_streak.label)})` : 'n/a'} · candles available: ${va.candles_available ?? 'n/a'}</p>
    ${p.launchpad ? `<p><b>Launchpad:</b> graduation ${p.launchpad.graduation_pct !== null ? p.launchpad.graduation_pct.toFixed(1) + '%' : 'n/a'} · completed: ${p.launchpad.completed === null ? 'n/a' : p.launchpad.completed ? 'Yes' : 'Not yet'}${p.launchpad.migrated_pool ? ' · migrated to ' + esc(p.launchpad.migrated_pool.slice(0, 12)) + '…' : ''}</p>` : ''}
    <p class="hint">${esc(r.ohlcv_note || '')}</p>`;
  const candles = (Array.isArray(p.ohlcv_day_30) ? p.ohlcv_day_30 : []).slice().sort((a, b) => a.timestamp - b.timestamp);
  const labels = candles.map((c) => new Date(c.timestamp * 1000).toISOString().slice(0, 10));
  if (priceChart) priceChart.destroy();
  if (volChart) volChart.destroy();
  priceChart = new Chart($('priceChart'), { type: 'line', data: { labels, datasets: [{ label: 'Close (USD)', data: candles.map((c) => c.close), borderColor: '#22D3C5', fill: false, pointRadius: 0 }] }, options: { responsive: true, scales: { x: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } }, y: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } } }, plugins: { legend: { labels: { color: '#C9CFEA' } } } } });
  volChart = new Chart($('volChart'), { type: 'bar', data: { labels, datasets: [{ label: 'Volume (USD)', data: candles.map((c) => c.volume_usd), backgroundColor: '#7138F5' }] }, options: { responsive: true, scales: { x: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } }, y: { ticks: { color: '#9AA3C7' }, grid: { color: 'rgba(41,41,77,.5)' } } }, plugins: { legend: { labels: { color: '#C9CFEA' } } } } });
}

// ---------- INSIGHTS & RISK ----------
function renderInsights() {
  const a = state.analysis;
  if (!a) return;
  const ov = a.overview;
  const tiers = a.tiers?.tokens || {};
  const lowCount = (tiers.T0 || 0) + (tiers.T1 || 0);
  const lowShare = ov.tokens_analyzed ? lowCount / ov.tokens_analyzed : null;
  const unknownShare = ov.tokens_analyzed ? (tiers.unknown || 0) / ov.tokens_analyzed : null;

  $('riskCards').innerHTML = [
    { icon: '😴', label: 'Dormant tokens', value: fmtPct(ov.pct_dormant), delta: `<b>${fmtInt(ov.count_dormant)}</b> of ${fmtInt(ov.tokens_with_turnover)} tokens · turnover &lt; 0.05 · CI ${fmtCI(ov.pct_dormant_ci)}` },
    { icon: '⚠️', label: 'Low liquidity (T0+T1)', value: fmtPct(lowShare), delta: `<b>${fmtInt(lowCount)}</b> tokens with reserve &lt; $1,000` },
    { icon: '❓', label: 'Unknown data', value: fmtPct(unknownShare), delta: `<b>${fmtInt(tiers.unknown || 0)}</b> tokens with null reserve — missing data, not failed` },
    { icon: '✅', label: 'Healthy (≥ $10,000)', value: fmtPct(ov.pct_healthy_tau2), delta: `<b>${fmtInt(ov.count_healthy_tau2)}</b> of ${fmtInt(ov.tokens_with_known_alive_tau2)} tokens · CI ${fmtCI(ov.pct_healthy_tau2_ci)}` },
  ].map((c) => `<div class="card"><div class="label"><span class="c-ico">${c.icon}</span>${esc(c.label)}</div><div class="value">${c.value}</div><div class="delta">${c.delta}</div></div>`).join('');
  $('riskNote').textContent =
    `Snapshot ${esc(a.as_of)} · ${fmtInt(ov.tokens_analyzed)} tokens. ` +
    `A token is "at risk" when it is dormant or below the $1,000 real-liquidity threshold — not a prediction that it will fail.`;

  // Low Liquidity Watchlist — from the snapshot aggregation (the /api/tokens
  // top-200-by-reserve list cannot surface the smallest tokens).
  const agg = aggregateSnapshotTokens();
  const low = agg.filter((t) => t.tier === 'T0' || t.tier === 'T1').sort((x, y) => y.totalReserve - x.totalReserve).slice(0, 15);
  $('lowLiqTable').querySelector('tbody').innerHTML = low.length
    ? low.map((t) => `<tr data-mint="${esc(t.mint)}"><td><b>${esc(t.symbol || 'n/a')}</b> <span class="muted">${esc(t.name || '')}</span></td><td class="num">${fmtUsd(t.totalReserve)}</td><td class="num">${fmtUsd(t.totalVolumeH24)}</td><td>${esc(t.tier)}</td><td>${t.totalReserve >= 1000 ? 'Yes' : 'No'}</td></tr>`).join('')
    : '<tr><td colspan="5">No T0/T1 tokens in the latest snapshot.</td></tr>';

  // Dormant Watchlist — I6 (OHLCV) + dormant tokens from the snapshot.
  const i6 = (state.ohlcv?.insights || []).find((i) => i.id === 'I6');
  const dormant = agg.filter((t) => t.totalTurnover !== null && t.totalTurnover < 0.05).sort((x, y) => y.totalReserve - x.totalReserve).slice(0, 10);
  $('dormantWatch').innerHTML =
    (i6 ? `<p><b>I6 — ${esc(i6.title)}:</b> ${esc(i6.conclusion)}</p>` : `<p>${state.ohlcvFailed ? 'OHLCV insights failed to load: ' + esc(state.ohlcvFailed) : 'Loading OHLCV dormant watch (I6)…'}</p>`) +
    (dormant.length
      ? `<table><thead><tr><th>Token</th><th class="num">Reserve</th><th class="num">Turnover</th><th>Tier</th></tr></thead><tbody>` +
        dormant.map((t) => `<tr data-mint="${esc(t.mint)}"><td><b>${esc(t.symbol || 'n/a')}</b></td><td class="num">${fmtUsd(t.totalReserve)}</td><td class="num">${t.totalTurnover.toFixed(3)}x</td><td>${esc(t.tier)}</td></tr>`).join('') + '</tbody></table>'
      : '<p>No dormant tokens in the latest snapshot.</p>');

  // New Launch Monitoring (I7).
  const i7 = (a.insights || []).find((i) => i.id === 'I7');
  const top = i7?.supporting_data?.top || [];
  $('newLaunchWatch').innerHTML = i7
    ? `<p>${esc(i7.conclusion)}</p>` +
      (top.length
        ? `<table><thead><tr><th>Pool</th><th class="num">Reserve</th><th class="num">Vol 24h</th><th class="num">Turnover</th></tr></thead><tbody>` +
          top.slice(0, 8).map((p) => `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_h24)}</td><td class="num">${p.turnover !== null && p.turnover !== undefined ? p.turnover.toFixed(2) + 'x' : 'n/a'}</td></tr>`).join('') + '</tbody></table>'
        : '<p>No new pools (&lt; 7 days) in the latest snapshot.</p>')
    : '<p>New-launch insight (I7) is not available yet.</p>';

  // Liquidity Concentration — top tokens' share of total reserve.
  const sorted = agg.slice().sort((x, y) => y.totalReserve - x.totalReserve);
  const totalReserve = sorted.reduce((s, t) => s + t.totalReserve, 0);
  const top10 = sorted.slice(0, 10).reduce((s, t) => s + t.totalReserve, 0);
  const top1 = sorted[0];
  $('concentrationPanel').innerHTML = totalReserve > 0
    ? `<p>Top 10 tokens hold <b>${fmtPct(top10 / totalReserve)}</b> of total reserve (${fmtUsd(top10)} of ${fmtUsd(totalReserve)}).</p>` +
      `<p>Largest token: <b>${esc(top1?.symbol || 'n/a')}</b> — ${fmtUsd(top1?.totalReserve)} (${fmtPct(top1?.totalReserve / totalReserve)} of total reserve, ${fmtInt(top1?.poolsCount || 0)} pool${top1?.poolsCount === 1 ? '' : 's'}).</p>` +
      `<p class="hint">Concentration is computed from the latest snapshot (${esc(state.snapshotMeta?.date || 'n/a')}, ${fmtInt(sorted.length)} tokens). A high top-10 share means the market's liquidity depends on a few tokens.</p>`
    : '<p>No reserve data to measure concentration.</p>';

  // All findings (snapshot insights + OHLCV insights).
  const all = [...(a.insights || []), ...(state.ohlcv?.insights || [])];
  $('allInsights').innerHTML = all.length
    ? all.map((i) => insightCard(i)).join('')
    : '<p>No findings yet.</p>';
}

// ---------- METHODOLOGY ----------
function renderMethodology() {
  const snaps = state.health?.snapshots || state.overview?.snapshots || [];
  $('methodSnapshots').textContent = snaps.length
    ? `Snapshots on file: ${snaps.map((s) => `${s.date} (${fmtInt(s.pools)} pools, fetched ${fmtUtc(s.fetched_at)})`).join(' · ')}. ` +
      `7-day liquidity survival is first measurable 12 Dec 2026; 30-day survival first 4 Jan 2027.`
    : 'No snapshots on file yet — run npm run collect first.';
  const latest = snaps.slice().sort((x, y) => String(y.date).localeCompare(String(x.date)))[0];
  $('methodLastFetch').textContent = latest
    ? `Last data fetch: snapshot ${latest.date}, fetched ${fmtUtc(latest.fetched_at)}. Analysis generated ${timeAgo(state.analysis?.generated_at)}.`
    : 'Last data fetch: n/a.';
}

// ---------- HEADER SEARCH ----------
let searchTimer = null;
const searchInput = $('globalSearch');
const searchDrop = $('searchDropdown');

function hideSearchDrop() {
  searchDrop.hidden = true;
  searchDrop.innerHTML = '';
}

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if (q.length < 2) {
    hideSearchDrop();
    return;
  }
  searchTimer = setTimeout(() => runHeaderSearch(q), 220);
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideSearchDrop();
  if (e.key === 'Enter') {
    const q = searchInput.value.trim();
    if (!q) return;
    hideSearchDrop();
    // Enter: go to Token Explorer with the query as the filter.
    location.hash = '#/tokens';
    showPage('tokens');
    $('tokenSearch').value = q;
    renderTokens();
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) hideSearchDrop();
});

async function runHeaderSearch(q) {
  const lower = q.toLowerCase();
  const isAddr = /^[A-Za-z0-9]{32,44}$/.test(q);
  let html = '';
  // 1) Tokens from the loaded set (snapshot data).
  const matches = (state.tokens || [])
    .filter((t) => `${t.symbol || ''} ${t.name || ''} ${t.mint || ''}`.toLowerCase().includes(lower))
    .slice(0, 8);
  if (matches.length) {
    html += '<div class="sd-head">Tokens (snapshot)</div>' + matches.map((t) =>
      `<button type="button" class="sd-item" data-mint="${esc(t.mint)}"><b>${esc(t.symbol || 'n/a')}</b> <span class="muted">${esc(t.name || '')} · ${fmtUsd(t.totalReserve)} · ${esc(t.tier || '')}</span></button>`).join('');
  }
  // 2) Address lookup.
  if (isAddr) {
    html += '<div class="sd-head">Address</div>' +
      `<button type="button" class="sd-item" data-pool-addr="${esc(q)}">Load pool <span class="muted">${esc(q.slice(0, 12))}…</span></button>` +
      `<button type="button" class="sd-item" data-token-addr="${esc(q)}">Load token <span class="muted">${esc(q.slice(0, 12))}…</span></button>`;
  }
  // 3) CoinGecko coin search.
  html += `<div class="sd-head">CoinGecko</div><button type="button" class="sd-item" data-cg="${esc(q)}">Search CoinGecko for “${esc(q)}”</button>`;
  searchDrop.innerHTML = html;
  searchDrop.hidden = false;
}

searchDrop.addEventListener('click', async (e) => {
  const btn = e.target.closest('.sd-item');
  if (!btn) return;
  hideSearchDrop();
  if (btn.dataset.mint) {
    location.hash = '#/tokens';
    showPage('tokens');
    $('tokenSearch').value = '';
    renderTokens();
    loadTokenDetail(btn.dataset.mint);
    $('tokenDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (btn.dataset.poolAddr) {
    location.hash = '#/pools';
    showPage('pools');
    $('poolAddr').value = btn.dataset.poolAddr;
    loadPool(btn.dataset.poolAddr);
    $('poolDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (btn.dataset.tokenAddr) {
    location.hash = '#/tokens';
    showPage('tokens');
    loadTokenDetail(btn.dataset.tokenAddr);
    $('tokenDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (btn.dataset.cg) {
    const q = btn.dataset.cg;
    searchInput.value = q;
    const r = await getJson(`/api/search?q=${encodeURIComponent(q)}`);
    const coins = (r.ok ? r.data.coins : []) || [];
    searchDrop.innerHTML = '<div class="sd-head">CoinGecko results</div>' +
      (coins.length
        ? coins.slice(0, 8).map((c) => `<div class="sd-item">${esc(c.name || '')} (${esc(c.symbol || '')}) — <span class="muted">${esc(c.id || '')}</span></div>`).join('') +
          '<div class="sd-item"><span class="muted">Search finds CoinGecko coins, not pool addresses — paste a Solana pool address to load pool detail.</span></div>'
        : '<div class="sd-item">No results.</div>');
    searchDrop.hidden = false;
  }
});

// ---------- GLOBAL EVENTS ----------
// Row clicks: pool rows load the pool (and go to the Pools page); token rows
// load the token detail.
document.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-addr]');
  if (tr) {
    if (currentPage() !== 'pools') {
      location.hash = '#/pools';
      showPage('pools');
    }
    $('poolAddr').value = tr.dataset.addr;
    loadPool(tr.dataset.addr);
    return;
  }
  const tok = e.target.closest('tr[data-mint]');
  if (tok) {
    if (currentPage() !== 'tokens' && currentPage() !== 'insights' && currentPage() !== 'analytics') {
      location.hash = '#/tokens';
      showPage('tokens');
    }
    loadTokenDetail(tok.dataset.mint);
  }
});

// Token Explorer controls.
$('tokenSearch').addEventListener('input', renderTokens);
$('tokenTierFilter').addEventListener('change', renderTokens);
$('tokenAliveFilter').addEventListener('change', renderTokens);
$('tokenAgeFilter').addEventListener('change', renderTokens);
$('tokenSort').addEventListener('change', (e) => loadTokens(e.target.value));

// Pool Explorer controls.
document.querySelectorAll('#poolTabs .tab').forEach((b) => {
  b.addEventListener('click', () => {
    state.poolTab = b.dataset.tab;
    state.poolPage = 1;
    renderPools();
  });
});
$('poolSearch').addEventListener('input', () => { state.poolPage = 1; renderPools(); });
$('poolDexFilter').addEventListener('change', () => { state.poolPage = 1; renderPools(); });
$('loadPool').addEventListener('click', () => {
  const a = $('poolAddr').value.trim();
  if (a) loadPool(a);
});

// ---------- INIT ----------
loadCore();
loadOhlcvInsights();
loadTokens('reserve');
loadSnapshot();
showPage(currentPage());
