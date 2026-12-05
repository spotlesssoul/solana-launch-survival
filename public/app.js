// Solana Launch Survival — dashboard frontend (Tahap 2).
// All data comes from this app's own /api/* routes (no direct upstream calls).
// Every section has a loading / error / empty state; nothing is invented.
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

async function getJson(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

let decayChart = null;
let tierChart = null;
let priceChart = null;
let volChart = null;

function rateCell(prev) {
  if (!prev) return '<td class="num">n/a</td>';
  if (!prev.reportable) {
    return `<td class="num" title="n < 20 — rate not reported; raw counts only">— <span class="muted">(n=${prev.n} &lt; 20; ${prev.k}/${prev.n} alive)</span></td>`;
  }
  // "low confidence" (20 <= n < 30) travels with the rate (F11).
  const lowConf = prev.lowConfidence
    ? '<br><span class="muted">low confidence (n 20–29)</span>'
    : '';
  return `<td class="num">${fmtPct(prev.rate)} <span class="muted">(${prev.k}/${prev.n})</span><br><span class="muted">CI ${fmtCI(prev.ci)}</span>${lowConf}</td>`;
}

function insightCard(ins) {
  const badge = ins.status === 'available'
    ? '<span class="badge ok">available</span>'
    : '<span class="badge warn">not yet available</span>';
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

async function loadAnalysis() {
  const r = await getJson('/api/analysis');
  if (!r.ok) {
    $('leadInsight').textContent = 'Failed to load analysis: ' + r.error;
    $('overview').innerHTML = `<div class="card"><div class="label">Error</div><div class="value">—</div><div class="delta">${esc(r.error)}</div></div>`;
    return;
  }
  const a = r.data;
  if (a.error) {
    $('leadInsight').textContent = a.error;
    return;
  }
  const o = a.overview;
  const sol = a.solana_price || {};
  $('meta').textContent =
    `Analysis per snapshot ${a.as_of} · generated ${timeAgo(a.generated_at)} · ` +
    `${a.snapshot_dates.length} day${a.snapshot_dates.length === 1 ? '' : 's'} of observation (${a.snapshot_dates.join(', ')}) · ` +
    `SOL ${sol.price_usd ? fmtUsd(sol.price_usd) + ' (' + (sol.change_24h_pct >= 0 ? '+' : '') + sol.change_24h_pct.toFixed(1) + '% / 24h)' : 'n/a'} · ` +
    `Sources: CoinGecko + GeckoTerminal`;

  // Lead insight (I5).
  const i5 = (a.insights || []).find((i) => i.id === 'I5');
  if (i5) $('leadInsight').textContent = i5.conclusion;

  // Overview cards. Headline rates carry their Wilson 95% CI (F5 / G9) —
  // a rate without its uncertainty is not a finding.
  const g = a.graduation;
  $('overview').innerHTML = [
    ['Tokens analyzed', fmtInt(o.tokens_analyzed), `${fmtInt(o.pools_analyzed)} pool${o.pools_analyzed === 1 ? '' : 's'}`],
    ['Real liquidity ≥ $1,000', fmtPct(o.pct_real_liquidity_tau1), `${fmtInt(o.count_real_liquidity_tau1)} of ${fmtInt(o.tokens_with_known_alive_tau1)} tokens · CI ${fmtCI(o.pct_real_liquidity_tau1_ci)}`],
    ['Healthy ≥ $10,000', fmtPct(o.pct_healthy_tau2), `${fmtInt(o.count_healthy_tau2)} token · CI ${fmtCI(o.pct_healthy_tau2_ci)}`],
    ['Median reserve', fmtUsd(o.median_reserve_usd), 'per token'],
    ['Dormant (turnover < 0.05)', fmtPct(o.pct_dormant), `${fmtInt(o.count_dormant)} of ${fmtInt(o.tokens_with_turnover)} tokens · CI ${fmtCI(o.pct_dormant_ci)}`],
    ['Bonding-curve graduation', g.rate !== null ? fmtPct(g.rate) : 'n/a', `${fmtInt(g.graduated)} of ${fmtInt(g.bonding_pools)} pools (${esc(g.coverage_note || '')})`],
    ['SOL price', sol.price_usd ? fmtUsd(sol.price_usd) : 'n/a', sol.change_24h_pct !== undefined ? `${sol.change_24h_pct >= 0 ? '+' : ''}${sol.change_24h_pct.toFixed(1)}% / 24h` : ''],
  ]
    .map(([label, value, delta]) => `<div class="card"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="delta">${delta}</div></div>`)
    .join('');

  // Decay curve chart + table.
  const bands = a.prevalence_by_band || [];
  $('decayTable').querySelector('tbody').innerHTML = bands
    .map((b) => `<tr><td>${esc(b.label)}</td><td class="num">${fmtInt(b.n)}</td>${rateCell(b.tau1)}${rateCell(b.tau2)}<td class="num">${fmtUsd(b.median_reserve_usd)}</td></tr>`)
    .join('');
  $('decayNote').textContent =
    `Prevalence ≥ 7 days: ${a.prevalence_7d?.tau1?.reportable ? fmtPct(a.prevalence_7d.tau1.rate) + ' (n=' + a.prevalence_7d.tau1.n + ', CI ' + fmtCI(a.prevalence_7d.tau1.ci) + ')' : 'not reported (n=' + (a.prevalence_7d?.tau1?.n ?? 0) + ' < 20)'} · ` +
    `Prevalence ≥ 30 days: ${a.prevalence_30d?.tau1?.reportable ? fmtPct(a.prevalence_30d.tau1.rate) + ' (n=' + a.prevalence_30d.tau1.n + ')' : 'not reported (n=' + (a.prevalence_30d?.tau1?.n ?? 0) + ' < 20)'}. ` +
    `Tokens without reserve data are not counted as failed — see the Data honesty section.`;
  if (decayChart) decayChart.destroy();
  decayChart = new Chart($('decayChart'), {
    type: 'bar',
    data: {
      labels: bands.map((b) => b.label),
      datasets: [
        { label: 'Real liquidity ≥ $1,000', data: bands.map((b) => (b.tau1.reportable ? +(b.tau1.rate * 100).toFixed(1) : null)), backgroundColor: '#0ea5e9' },
        { label: 'Healthy ≥ $10,000', data: bands.map((b) => (b.tau2.reportable ? +(b.tau2.rate * 100).toFixed(1) : null)), backgroundColor: '#0f172a' },
      ],
    },
    options: {
      responsive: true,
      scales: { y: { min: 0, max: 100, ticks: { callback: (v) => v + '%' } } },
      plugins: { tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${c.parsed.y}%` } } },
    },
  });

  // Tiers.
  const tierLabels = { T0: 'T0 — Negligible', T1: 'T1 — Very thin', T2: 'T2 — Low', T3: 'T3 — Medium', T4: 'T4 — Deep' };
  $('tierTable').querySelector('tbody').innerHTML = Object.keys(tierLabels)
    .map((t) => `<tr><td>${tierLabels[t]}</td><td class="num">${fmtInt(a.tiers.tokens[t])}</td><td class="num">${fmtInt(a.tiers.pools[t])}</td></tr>`)
    .join('') + `<tr><td>Unknown data</td><td class="num">${fmtInt(a.tiers.tokens.unknown)}</td><td class="num">${fmtInt(a.tiers.pools.unknown)}</td></tr>`;
  if (tierChart) tierChart.destroy();
  tierChart = new Chart($('tierChart'), {
    type: 'bar',
    data: {
      labels: Object.keys(tierLabels),
      datasets: [{ label: 'Token', data: Object.keys(tierLabels).map((t) => a.tiers.tokens[t]), backgroundColor: '#0ea5e9' }],
    },
    options: { responsive: true, plugins: { legend: { display: false } } },
  });

  // Cohort comparison.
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

  // Insights (snapshot-based; I5 already the lead).
  $('insights').innerHTML = (a.insights || [])
    .filter((i) => i.id !== 'I5')
    .map(insightCard)
    .join('');
  const i7 = (a.insights || []).find((i) => i.id === 'I7');
  const top = i7?.supporting_data?.top || [];
  $('newLaunches').querySelector('tbody').innerHTML = top.length
    ? top.map((p) => `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_h24)}</td><td class="num">${p.turnover !== null && p.turnover !== undefined ? p.turnover.toFixed(2) + 'x (' + esc(p.turnover_band || '') + ')' : 'n/a'}</td><td>${p.graduated ? 'Graduated' : 'Bonding'}</td></tr>`).join('')
    : '<tr><td colspan="6">No new pools (&lt; 7 days) in the latest snapshot.</td></tr>';

  // Data quality.
  const dq = a.data_quality;
  $('dataQuality').innerHTML = `<ul>
    <li>Snapshots available: <b>${esc(dq.snapshot_dates.join(', ') || 'none yet')}</b> (${fmtInt(dq.observation_days)} day${dq.observation_days === 1 ? '' : 's'} of observation; first ${esc(dq.first_snapshot_date || 'n/a')}, latest ${esc(dq.latest_snapshot_date || 'n/a')}).</li>
    <li>Pools in the latest snapshot: ${fmtInt(dq.pools_in_latest_snapshot)}; pools ever seen: ${fmtInt(dq.pools_ever_seen)}; pools not in the latest snapshot: ${fmtInt(dq.pools_not_in_latest_snapshot)} (not necessarily dead — see the missing-data rule).</li>
    <li>Pools with invalid reserve in the latest snapshot: ${fmtInt(dq.invalid_reserve_in_latest)} — null: ${fmtInt(dq.invalid_reserve_null)} (missing data, recorded separately, not counted as failed); ≤ 0: ${fmtInt(dq.invalid_reserve_zero_or_negative)} (a reported value, invalid — counted as failed).</li>
    <li>Tokens without a launch date: ${fmtInt(dq.tokens_without_launch_date)}.</li>
    <li>Method: ${esc(a.methods.unit)}. Alive rule: ${esc(a.methods.alive_rule)}. CI: ${esc(a.methods.ci)}.</li>
  </ul>`;
}

async function loadOhlcvInsights() {
  const holder = document.createElement('div');
  holder.innerHTML = '<p class="hint" id="ohlcvLoading">Loading OHLCV insights (I4 + I6)… this calls the API per pool and can take ~1 minute the first time; results are cached 6–24 hours.</p>';
  $('insights').appendChild(holder);
  const r = await getJson('/api/insights/ohlcv');
  holder.remove();
  if (!r.ok) {
    $('insights').insertAdjacentHTML('beforeend', `<article class="insight-card na"><h3>OHLCV insights (I4 + I6)</h3><p>Failed to load: ${esc(r.error)}</p></article>`);
    return;
  }
  $('insights').insertAdjacentHTML('beforeend', (r.data.insights || []).map(insightCard).join(''));
}

async function loadTokens(sort = 'reserve') {
  const r = await getJson(`/api/tokens?sort=${encodeURIComponent(sort)}&limit=50`);
  const tb = $('tokenTable').querySelector('tbody');
  if (!r.ok) {
    tb.innerHTML = `<tr><td colspan="9">Failed to load tokens: ${esc(r.error)}</td></tr>`;
    return;
  }
  tb.innerHTML = (r.data.tokens || []).map((t) => `<tr data-mint="${esc(t.mint)}">
    <td><b>${esc(t.symbol || 'n/a')}</b><br><span class="muted">${esc(t.name || '')}</span></td>
    <td>${esc(t.launchDate || 'n/a')}</td><td class="num">${t.ageDays ?? 'n/a'}</td><td class="num">${fmtInt(t.poolsCount)}</td>
    <td class="num">${fmtUsd(t.totalReserve)}</td><td class="num">${fmtUsd(t.totalVolumeH24)}</td>
    <td class="num">${t.totalTurnover !== null && t.totalTurnover !== undefined ? t.totalTurnover.toFixed(2) + 'x' : 'n/a'}</td>
    <td>${esc(t.tier || 'n/a')}</td>
    <td>${t.aliveTau1 === null ? 'no data' : t.aliveTau1 ? 'Yes' : 'No'}</td></tr>`).join('');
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
    <p>Price: ${fmtUsd(d.price_usd)} · FDV: ${fmtUsd(d.fdv_usd)} · Market cap: ${fmtUsd(d.market_cap_usd)} · Total reserve (live): ${fmtUsd(d.total_reserve_usd)} · Vol 24h: ${fmtUsd(d.volume_usd_h24)}</p>
    ${a ? `<p>Snapshot analysis: launched ${esc(a.launchDate || 'n/a')} (age ${a.ageDays ?? 'n/a'} days) · ${fmtInt(a.poolsCount)} pools · total reserve ${fmtUsd(a.totalReserve)} · tier ${esc(a.tier || 'n/a')} · alive ≥ $1,000: ${a.aliveTau1 === null ? 'no data' : a.aliveTau1 ? 'Yes' : 'No'} · alive ≥ $10,000: ${a.aliveTau2 === null ? 'no data' : a.aliveTau2 ? 'Yes' : 'No'} · turnover ${a.totalTurnover !== null ? a.totalTurnover.toFixed(2) + 'x' : 'n/a'}</p>` : '<p>This token is not in the recorded snapshots.</p>'}
    <table><thead><tr><th>Pool</th><th>DEX</th><th class="num">Reserve</th><th class="num">Vol 24h</th><th class="num">Turnover</th><th>Tier</th><th>Alive</th><th>Trend</th></tr></thead><tbody>
    ${pools.map((p) => {
      const tr = (d.analysis?.trends || []).find((t) => t.address === p.address);
      return `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td class="num">${p.turnover?.ratio !== null && p.turnover?.ratio !== undefined ? p.turnover.ratio.toFixed(2) + 'x (' + esc(p.turnover.band || '') + ')' : 'n/a'}</td><td>${esc(p.tier || 'n/a')}</td><td>${p.alive?.alive === null ? 'no data' : p.alive?.alive ? 'Yes' : 'No'}</td><td>${tr ? `${esc(tr.cls)} (${tr.deltaPct !== null ? tr.deltaPct.toFixed(1) + '%' : '?'}) · ${esc(tr.decomposition?.cls || '')}` : 'needs 2 snapshots'}</td></tr>`;
    }).join('')}
    </tbody></table>`;
}

async function loadOverview() {
  const r = await getJson('/api/overview');
  if (!r.ok) return;
  const o = r.data;
  const total = (o.launchpads || []).reduce((s, x) => s + x.count, 0) || 1;
  $('launchpads').querySelector('tbody').innerHTML = (o.launchpads || [])
    .map((x) => `<tr><td>${esc(x.dex_id)}</td><td class="num">${fmtInt(x.count)}</td><td class="num">${((x.count / total) * 100).toFixed(1)}%</td></tr>`).join('');
  $('newpools').querySelector('tbody').innerHTML = ((o.new_pools || {}).sample || [])
    .map((p) => `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td>${esc((p.pool_created_at || '').replace('T', ' ').replace('Z', ''))}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td>${p.launchpad?.completed ? 'Graduated' : p.launchpad ? `Bonding ${p.launchpad.graduation_pct !== null ? p.launchpad.graduation_pct.toFixed(1) + '%' : ''}` : 'n/a'}</td></tr>`).join('');
  $('trending').querySelector('tbody').innerHTML = (Array.isArray(o.trending) ? o.trending : [])
    .map((p) => `<tr data-addr="${esc(p.address)}"><td>${esc(p.name || p.address.slice(0, 8))}</td><td>${esc(p.dex_id || 'n/a')}</td><td class="num">${fmtUsd(p.reserve_usd)}</td><td class="num">${fmtUsd(p.volume_usd?.h24)}</td><td class="num">${p.price_change_pct?.h24 !== null && p.price_change_pct?.h24 !== undefined ? p.price_change_pct.h24.toFixed(1) + '%' : 'n/a'}</td></tr>`).join('');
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
  // /info data (Alya I2): base + quote token info — categories, gt_score,
  // holders, honeypot flag, developer. Rendered below; "not available"
  // when upstream did not return it.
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
    <p>DEX: ${esc(p.dex_name || p.dex_id || 'n/a')} · Created: ${esc((p.pool_created_at || '').replace('T', ' ').replace('Z', ''))} · Price: ${fmtUsd(p.price_usd)} · Reserve: ${fmtUsd(p.reserve_usd)} · FDV: ${fmtUsd(p.fdv_usd)}</p>
    <p><b>Metrics:</b> tier ${esc(m.tier || 'n/a')} · turnover ${m.turnover?.ratio !== null && m.turnover?.ratio !== undefined ? m.turnover.ratio.toFixed(2) + 'x (' + esc(m.turnover.band || '') + ')' : 'not computed (reserve &lt; $100 or no data)'} · alive ≥ $1,000: ${m.alive_tau1?.alive === null ? 'no data' : m.alive_tau1?.alive ? 'Yes' : 'No'} · alive ≥ $10,000: ${m.alive_tau2?.alive === null ? 'no data' : m.alive_tau2?.alive ? 'Yes' : 'No'}</p>
    <p><b>Liquidity depth (M9):</b> % locked: ${m.locked_pct !== null && m.locked_pct !== undefined ? m.locked_pct.toFixed(1) + '%' : 'n/a'} · pool fee: ${m.pool_fee_pct !== null && m.pool_fee_pct !== undefined ? m.pool_fee_pct.toFixed(2) + '%' : 'n/a'} · buy/sell 24h: ${m.buy_sell_ratio !== null && m.buy_sell_ratio !== undefined ? m.buy_sell_ratio.toFixed(2) + 'x' : 'n/a'}</p>
    ${infoLines}
    <p><b>Reserve trend:</b> ${m.trend ? `${esc(m.trend.cls)} (${m.trend.deltaPct !== null ? m.trend.deltaPct.toFixed(1) + '%' : '?'}, ${fmtUsd(m.trend.deltaUsd)}) · ${m.trend.from_date} → ${m.trend.to_date} · decomposition: ${esc(m.trend.decomposition?.cls || 'n/a')}` : 'needs 2 daily snapshots (the first trend is available after the second snapshot)'}</p>
    <p><b>Volume vs 7-day baseline:</b> ${va.vs_baseline_7d ? `${esc(va.vs_baseline_7d.cls)} (baseline ${fmtUsd(va.vs_baseline_7d.baseline)}, today ${fmtUsd(va.vs_baseline_7d.today)})` : 'n/a'} · <b>Zero-volume streak:</b> ${va.inactivity_streak ? `${va.inactivity_streak.streak} days (${esc(va.inactivity_streak.label)})` : 'n/a'} · candles available: ${va.candles_available ?? 'n/a'}</p>
    ${p.launchpad ? `<p><b>Launchpad:</b> graduation ${p.launchpad.graduation_pct !== null ? p.launchpad.graduation_pct.toFixed(1) + '%' : 'n/a'} · completed: ${p.launchpad.completed === null ? 'n/a' : p.launchpad.completed ? 'Yes' : 'Not yet'}${p.launchpad.migrated_pool ? ' · migrated to ' + esc(p.launchpad.migrated_pool.slice(0, 12)) + '…' : ''}</p>` : ''}
    <p class="hint">${esc(r.ohlcv_note || '')}</p>`;
  // Charts (30d OHLCV, chronological).
  const candles = (Array.isArray(p.ohlcv_day_30) ? p.ohlcv_day_30 : []).slice().sort((a, b) => a.timestamp - b.timestamp);
  const labels = candles.map((c) => new Date(c.timestamp * 1000).toISOString().slice(0, 10));
  if (priceChart) priceChart.destroy();
  if (volChart) volChart.destroy();
  priceChart = new Chart($('priceChart'), { type: 'line', data: { labels, datasets: [{ label: 'Close (USD)', data: candles.map((c) => c.close), borderColor: '#0ea5e9', fill: false, pointRadius: 0 }] }, options: { responsive: true } });
  volChart = new Chart($('volChart'), { type: 'bar', data: { labels, datasets: [{ label: 'Volume (USD)', data: candles.map((c) => c.volume_usd), backgroundColor: '#0f172a' }] }, options: { responsive: true } });
}

async function searchCoins(q) {
  const box = $('searchResults');
  box.textContent = 'Searching…';
  const r = await getJson(`/api/search?q=${encodeURIComponent(q)}`);
  if (!r.ok) {
    box.textContent = 'Search failed: ' + r.error;
    return;
  }
  const coins = (r.data.coins || []).slice(0, 10);
  box.innerHTML = coins.length
    ? '<ul>' + coins.map((c) => `<li>${esc(c.name || '')} (${esc(c.symbol || '')}) — ${esc(c.id || '')}</li>`).join('') + '</ul><p class="hint">Search finds CoinGecko coins, not pool addresses — paste a Solana pool address above for pool detail.</p>'
    : '<p>No results.</p>';
}

// Row clicks: any table row with data-addr loads the pool; token rows load the token.
document.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-addr]');
  if (tr) {
    $('poolAddr').value = tr.dataset.addr;
    loadPool(tr.dataset.addr);
    return;
  }
  const tok = e.target.closest('tr[data-mint]');
  if (tok) loadTokenDetail(tok.dataset.mint);
});

$('loadPool').addEventListener('click', () => {
  const a = $('poolAddr').value.trim();
  if (a) loadPool(a);
});
$('searchBtn').addEventListener('click', () => {
  const q = $('searchBox').value.trim();
  if (q) searchCoins(q);
});
$('tokenSort').addEventListener('change', (e) => loadTokens(e.target.value));

loadAnalysis();
loadOhlcvInsights();
loadTokens('reserve');
loadOverview();
