// Insight generator — 7 templates (KEISHA-METRICS.md §7).
// Every insight carries: conclusion + supporting data + period + method +
// source + limitation. A template whose data is not available yet is returned
// as { status: 'not-yet-available', reason } — NEVER invented or guessed.
//
// I1 liquidity decay curve (snapshot, cross-sectional)
// I2 cohort comparison (snapshot)
// I3 liquidity trend (needs >= 2 snapshots)
// I4 activity survival (OHLCV backfill — separate server route, sample-based)
// I5 market overview / snapshot health (snapshot)
// I6 dormant / watchlist (OHLCV streak — separate server route, sample-based)
// I7 new-launch watch (snapshot, pools < 7 days old)
import { TAU1, TAU2, TIER_LABELS, liquidityTier, wilsonCI, ratesDiffer, turnover, volumeVsBaseline, inactivityStreak, ageDays, utcDate } from './metrics.mjs';

const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const pctCI = (ci) =>
  !ci || ci.lo === null || ci.hi === null ? 'n/a' : `CI 95% [${pct(ci.lo)}–${pct(ci.hi)}]`;
const usd = (x) =>
  x === null || x === undefined
    ? 'n/a'
    : '$' + Math.round(x).toLocaleString('en-US');

function baseInsight(id, title, conclusion, data, period, method, source, limitation, status = 'available') {
  return { id, title, status, conclusion, supporting_data: data, period, method, source, limitation };
}

/** I5 — market overview (always computable from the latest snapshot). */
export function insightMarketOverview(analysis) {
  const o = analysis.overview;
  const g = analysis.graduation;
  // Tier of the median reserve + the dominant (largest) tier — the
  // conclusion must describe the distribution, not call the median
  // "very thin" (F2: median $1,264 is T2 "low", 76.4% >= $1,000).
  const medianTier = liquidityTier(o.median_reserve_usd);
  const tierCounts = analysis.tiers?.tokens || {};
  const dominantTier = ['T0', 'T1', 'T2', 'T3', 'T4'].reduce((best, t) =>
    (tierCounts[t] || 0) > (tierCounts[best] || 0) ? t : best, 'T2');
  const conclusion =
    `As of ${o.as_of}: ${o.tokens_analyzed} tokens (${o.pools_analyzed} pools) analyzed. ` +
    `${pct(o.pct_real_liquidity_tau1)} of tokens have real liquidity (>= $${TAU1.toLocaleString('en-US')}) ` +
    `(${o.count_real_liquidity_tau1} of ${o.tokens_with_known_alive_tau1} tokens, ${pctCI(o.pct_real_liquidity_tau1_ci)}) ` +
    `and ${pct(o.pct_healthy_tau2)} are healthy (>= $${TAU2.toLocaleString('en-US')}) ` +
    `(${o.count_healthy_tau2} of ${o.tokens_with_known_alive_tau2} tokens, ${pctCI(o.pct_healthy_tau2_ci)}). ` +
    `Median reserve ${usd(o.median_reserve_usd)} (tier ${medianTier || 'n/a'} — ${TIER_LABELS[medianTier] || 'n/a'}); ` +
    `most tokens are in tier ${dominantTier} (${pct((tierCounts[dominantTier] || 0) / o.tokens_analyzed)}). ` +
    `${pct(o.pct_dormant)} of tokens are dormant (turnover < 0.05) — ${o.count_dormant} of ${o.tokens_with_turnover} tokens with computable turnover (${pctCI(o.pct_dormant_ci)}). ` +
    (g.bonding_pools
      ? `Of ${g.bonding_pools} bonding-curve pools with launchpad data available, ${pct(g.rate)} have graduated (migrated to the destination AMM pool).`
      : 'No bonding-curve pools recorded yet.');
  return baseInsight(
    'I5',
    'Current market overview',
    conclusion,
    {
      tokens_analyzed: o.tokens_analyzed,
      pools_analyzed: o.pools_analyzed,
      pct_real_liquidity_tau1: o.pct_real_liquidity_tau1,
      pct_real_liquidity_tau1_ci: o.pct_real_liquidity_tau1_ci,
      count_real_liquidity_tau1: o.count_real_liquidity_tau1,
      tokens_with_known_alive_tau1: o.tokens_with_known_alive_tau1,
      pct_healthy_tau2: o.pct_healthy_tau2,
      pct_healthy_tau2_ci: o.pct_healthy_tau2_ci,
      count_healthy_tau2: o.count_healthy_tau2,
      tokens_with_known_alive_tau2: o.tokens_with_known_alive_tau2,
      median_reserve_usd: o.median_reserve_usd,
      median_tier: medianTier,
      dominant_tier: dominantTier,
      tier_counts: tierCounts,
      pct_dormant: o.pct_dormant,
      pct_dormant_ci: o.pct_dormant_ci,
      count_dormant: o.count_dormant,
      tokens_with_turnover: o.tokens_with_turnover,
      graduation_rate: g.rate,
      bonding_pools: g.bonding_pools,
      graduation_coverage_note: g.coverage_note,
    },
    `Snapshot ${o.as_of} (latest data; ${analysis.data_quality.observation_days} day${analysis.data_quality.observation_days === 1 ? '' : 's'} of observation)`,
    'Current liquidity prevalence per token (total reserve >= tau AND >= 1 pool with 24h volume + trades). Token = pools aggregated per base token mint.',
    'CoinGecko/GeckoTerminal on-chain API (new_pools + pool data), local daily snapshot',
    'Cross-sectional, not longitudinal: this is today\'s prevalence, not a "survival rate" over time. Cohorts discovered before the first snapshot are only an upper bound (survivorship bias).',
  );
}

/** I1 — liquidity decay curve from prevalence by age band. */
export function insightDecayCurve(analysis) {
  const bands = analysis.prevalence_by_band;
  const usable = bands.filter((b) => b.tau1.reportable);
  if (usable.length < 2) {
    return baseInsight(
      'I1',
      'Liquidity prevalence curve by token age',
      'Not enough data yet: needs at least 2 age groups with n >= 20.',
      { bands: bands.map((b) => ({ band: b.band, n: b.n, tau1: b.tau1 })) },
      `Snapshot ${analysis.as_of}`,
      'Prevalence per age band (0–7, 8–30, 31–90, >90 days), Wilson 95% CI, n >= 20.',
      'CoinGecko/GeckoTerminal, local daily snapshot',
      'Cross-sectional: older age bands consist of different tokens (not the same cohort followed over time).',
      'not-yet-available',
    );
  }
  const trend = usable.map((b) => `${b.label}: ${pct(b.tau1.rate)} (n=${b.tau1.n})`).join('; ');
  const first = usable[0];
  const last = usable[usable.length - 1];
  // A "declining/increasing" claim is only valid when the first and last
  // bands' 95% CIs do not overlap (F-C6c / F6). Otherwise report the
  // numbers with no trend claim.
  const differ = ratesDiffer(first.tau1, last.tau1);
  const direction =
    differ === true ? (last.tau1.rate < first.tau1.rate ? 'declines' : 'rises') : null;
  const conclusion =
    differ === true
      ? `Real liquidity prevalence (>= $${TAU1.toLocaleString('en-US')}) ${direction} with token age: ${trend}. ` +
        `From the youngest group (${first.label}, ${pct(first.tau1.rate)}) to the oldest group (${last.label}, ${pct(last.tau1.rate)}). A meaningful difference (95% CIs do not overlap).`
      : `Real liquidity prevalence (>= $${TAU1.toLocaleString('en-US')}) per age group: ${trend}. ` +
        `No difference detected between the youngest group (${first.label}) and the oldest (${last.label}) — 95% CIs overlap, so the figures are shown without a trend claim.`;
  return baseInsight(
    'I1',
    'Liquidity prevalence curve by token age',
    conclusion,
    {
      bands: bands.map((b) => ({
        band: b.band,
        n: b.n,
        tau1_rate: b.tau1.rate,
        tau1_ci: b.tau1.ci,
        tau1_reportable: b.tau1.reportable,
        tau2_rate: b.tau2.rate,
        tau2_ci: b.tau2.ci,
        tau2_reportable: b.tau2.reportable,
        median_reserve_usd: b.median_reserve_usd,
      })),
    },
    `Snapshot ${analysis.as_of}`,
    'Prevalence per age band with Wilson 95% CI; rates not reported when n < 20.',
    'CoinGecko/GeckoTerminal, local daily snapshot',
    'Cross-sectional, not longitudinal. Differences between bands are only meaningful when the 95% CIs do not overlap.',
  );
}

/** I2 — cohort comparison (DEX x age band, M10). */
export function insightCohortComparison(analysis) {
  const verdicts = analysis.comparisons;
  const rows = analysis.cohort_comparison.filter((r) => r.prevalence_tau1.reportable);
  if (rows.length === 0) {
    return baseInsight(
      'I2',
      'Cohort comparison (DEX × age)',
      'No DEX × age group with n >= 20 yet — the comparison cannot be reported.',
      { rows: analysis.cohort_comparison.length },
      `Snapshot ${analysis.as_of}`,
      'Prevalence per DEX × age band, Wilson 95% CI; differences only when CIs do not overlap.',
      'CoinGecko/GeckoTerminal, local daily snapshot',
      'Small n = no conclusion, not "no difference".',
      'not-yet-available',
    );
  }
  const different = verdicts.filter((v) => v.differ === true);
  // Groups with 20 <= n < 30 carry a "low confidence" label (F11).
  const lowConf = (v) => (v.a_low_confidence || v.b_low_confidence ? ' (low confidence: one group has n 20–29)' : '');
  const conclusion =
    different.length > 0
      ? `Differences detected: ${different
          .map((v) => `${v.a} vs ${v.b} at age ${v.band}${lowConf(v)}`)
          .join('; ')}. Other groups: no difference detected at this sample size.`
      : `No prevalence difference detected between DEXs at this sample size — all comparisons have overlapping 95% CIs or not enough n.`;
  return baseInsight(
    'I2',
    'Cohort comparison (DEX × age)',
    conclusion,
    {
      rows: rows.map((r) => ({
        dex_id: r.dex_id,
        band: r.band,
        n: r.n,
        rate: r.prevalence_tau1.rate,
        ci: r.prevalence_tau1.ci,
        low_confidence: r.prevalence_tau1.lowConfidence === true,
      })),
      verdicts,
    },
    `Snapshot ${analysis.as_of}`,
    'Tau1 prevalence per LAUNCH DEX × age band (n >= 20, Wilson 95% CI); differences only when CIs do not overlap (Keisha §3.5). Every token belongs to exactly one group — the DEX of its earliest pool — so a migrated token stays in its origin group (not in the migration-destination AMM).',
    'CoinGecko/GeckoTerminal, local daily snapshot',
    '"No detected difference" is not "the same" — the sample may be too small to detect a difference. Groups with n 20–29 are labelled "low confidence".',
  );
}

/** I3 — liquidity trend (needs >= 2 snapshots). */
export function insightTrend(analysis) {
  if (!analysis.trends_total) {
    return baseInsight(
      'I3',
      'Pool liquidity trend (24 hours)',
      `Not yet available: needs at least 2 daily snapshots. First snapshot ${analysis.data_quality.first_snapshot_date}; the first trend is available after the second snapshot (${analysis.snapshot_dates.length} day${analysis.snapshot_dates.length === 1 ? '' : 's'} of observation so far).`,
      { snapshots: analysis.snapshot_dates.length },
      `Snapshot ${analysis.as_of}`,
      'M3: reserve change >= 20% AND >= $500 within >= 24 hours; M6: price vs flow decomposition.',
      'Local daily snapshot (CoinGecko/GeckoTerminal)',
      'A 1-day trend is not a prediction; a reserve change can be caused by price, not LP flow.',
      'not-yet-available',
    );
  }
  const up = analysis.trends.filter((t) => t.cls === 'up').length;
  const down = analysis.trends.filter((t) => t.cls === 'down').length;
  const stable = analysis.trends.filter((t) => t.cls === 'stable').length;
  const top = analysis.trends.slice(0, 3);
  const conclusion =
    `Of ${analysis.trends_total} pools comparable across snapshots: ${up} up, ${down} down, ${stable} stable. ` +
    top
      .map(
        (t) =>
          `${t.name || t.address.slice(0, 8)} ${t.cls === 'up' ? 'up' : t.cls === 'down' ? 'down' : 'stable'} ${t.deltaPct !== null ? t.deltaPct.toFixed(1) : '?'}% (${usd(t.deltaUsd)}, ${t.decomposition.cls === 'price-driven' ? 'price-driven' : t.decomposition.cls === 'flow-driven' ? 'flow-driven' : 'unclassified'})`,
      )
      .join('; ');
  return baseInsight(
    'I3',
    'Pool liquidity trend (24 hours)',
    conclusion,
    {
      total: analysis.trends_total,
      up,
      down,
      stable,
      top: top.map((t) => ({
        name: t.name,
        address: t.address,
        cls: t.cls,
        deltaPct: t.deltaPct,
        deltaUsd: t.deltaUsd,
        decomposition: t.decomposition.cls,
        flow_estimate_usd: t.decomposition.flowEstimateUsd,
      })),
    },
    `${analysis.trends[0]?.from_date || '?'} → ${analysis.trends[0]?.to_date || analysis.as_of}`,
    'M3 (±20% + $500 threshold, window >= 24 hours) + M6 (price vs flow decomposition, 10pp threshold).',
    'Local daily snapshot (CoinGecko/GeckoTerminal)',
    'A 1-day reserve change is not a prediction; the flow estimate is a rough estimate (pool price is not exactly the token price).',
  );
}

/** I7 — new-launch watch: pools launched < 7 days ago, with tier + turnover. */
export function insightNewLaunches(analysis, latestPools) {
  // Age by UTC calendar date (same rule as the token analysis): a pool
  // launched today has age 0, never negative.
  const young = (latestPools || []).filter((p) => {
    const launchDate = utcDate(p.pool_created_at);
    const age = launchDate ? ageDays(launchDate, analysis.as_of) : null;
    return age !== null && age >= 0 && age < 7;
  });
  if (young.length === 0) {
    return baseInsight(
      'I7',
      'New launches (< 7 days)',
      'No new pools (< 7 days) in the latest snapshot.',
      { count: 0 },
      `Snapshot ${analysis.as_of}`,
      'Pools with pool_created_at in the last 7 days; tier + turnover per pool.',
      'CoinGecko/GeckoTerminal, local daily snapshot',
      'New pools not yet seen in the first snapshot may have been missed (see data quality).',
      'not-yet-available',
    );
  }
  const withTier = young
    .map((p) => ({ ...p, turn: turnover(p.volume_usd?.h24, p.reserve_usd) }))
    .sort((a, b) => (b.reserve_usd || 0) - (a.reserve_usd || 0));
  const deep = withTier.filter((p) => p.reserve_usd >= TAU2).length;
  const topPool = withTier[0];
  const topBand = topPool.turn?.band
    ? { dormant: 'Dormant', normal: 'Normal', hot: 'Hot', extreme: 'Extreme' }[topPool.turn.band] || topPool.turn.band
    : 'n/a';
  const conclusion =
    `${young.length} new pools (< 7 days) in snapshot ${analysis.as_of}. ` +
    (deep === young.length
      ? `All of them already have reserve >= $${TAU2.toLocaleString('en-US')} (healthy).`
      : `${deep} of them already have reserve >= $${TAU2.toLocaleString('en-US')} (healthy); ` +
        `the rest are below $${TAU2.toLocaleString('en-US')} or their data is not yet available.`) +
    ` Largest pool: ${topPool.name || topPool.address.slice(0, 8)} (${usd(topPool.reserve_usd)}, turnover ${topPool.turn.ratio !== null ? topPool.turn.ratio.toFixed(2) : 'n/a'}x, ${topBand}).`;
  return baseInsight(
    'I7',
    'New launches (< 7 days)',
    conclusion,
    {
      count: young.length,
      deep_count: deep,
      top: withTier.slice(0, 10).map((p) => ({
        name: p.name,
        address: p.address,
        dex_id: p.dex_id,
        reserve_usd: p.reserve_usd,
        volume_h24: p.volume_usd?.h24,
        turnover: p.turn.ratio,
        turnover_band: p.turn.band,
        created_at: p.pool_created_at,
        graduated: p.launchpad?.completed === true,
      })),
    },
    `Snapshot ${analysis.as_of}`,
    'Pools < 7 days from pool_created_at; tier M1 + turnover M7 per pool.',
    'CoinGecko/GeckoTerminal, local daily snapshot',
    'Too young to judge survival — observation only, not an assessment. New pools can migrate (bonding-curve) — a graduated bonding pool\'s reserve is not double-counted at token level.',
  );
}

/**
 * I4 — activity survival from OHLCV backfill.
 * Input: { cohortDate, tDays, sampled, checked, active, missing, sample }
 *   sampled = pools sampled from the cohort; checked = with usable OHLCV;
 *   active = pools with volume > 0 on the target day; missing = no data.
 * Activity survival is NOT liquidity survival — it only measures "there
 * was trading on day T", not reserve (Keisha §5.4 / Citra §8.4 Jalur 2).
 */
export function insightActivitySurvival(input) {
  const { cohortDate, tDays, sampled, checked, active, missing } = input;
  if (!checked || checked < 5) {
    return baseInsight(
      'I4',
      `Day-${tDays} activity survival (cohort ${cohortDate})`,
      `Not enough checkable OHLCV data (${checked || 0} pools) for cohort ${cohortDate} — no conclusion.`,
      { cohortDate, tDays, sampled, checked, active, missing },
      `Cohort ${cohortDate}, day ${tDays}`,
      'Daily OHLCV (aggregate=1, include_empty_intervals=true): volume on day T > 0 = active.',
      'CoinGecko/GeckoTerminal OHLCV (backfill, bukan snapshot)',
      'Activity survival is NOT liquidity survival: volume on day T does not prove reserve is still there. Sample, not census.',
      'not-yet-available',
    );
  }
  const rate = active / checked;
  const ci = wilsonCI(active, checked);
  return baseInsight(
    'I4',
    `Day-${tDays} activity survival (cohort ${cohortDate})`,
    `Of ${checked} pools from cohort ${cohortDate} that could be checked, ${active} (${pct(rate)}, ${pctCI(ci)}) still had trading on day ${tDays} after launch. ` +
      `${missing} pools have no OHLCV data (not counted as failed).`,
    { cohortDate, tDays, sampled, checked, active, missing, rate, rate_ci: ci },
    `Cohort ${cohortDate}, day ${tDays}`,
    'Daily OHLCV (aggregate=1, include_empty_intervals=true): volume on day T > 0 = active. Sample = cohort pools sorted by largest reserve (not a census).',
    'CoinGecko/GeckoTerminal OHLCV (backfill, bukan snapshot)',
    'Activity survival is NOT liquidity survival. Volume on day T does not prove reserve is still there; a pool can be active while its reserve is near zero. Sample = pools with the largest reserve — this figure is an upper bound, not a cohort-level estimate. Small sample — not a census.',
  );
}

/**
 * I6 — dormant / watchlist from OHLCV streaks.
 * Input: { pools: [{ address, name, reserve_usd, streak, baseline, today_volume, cls }] }
 */
export function insightDormantWatch(input) {
  const pools = input.pools || [];
  const dormant = pools.filter((p) => p.streak >= 3);
  if (pools.length === 0) {
    return baseInsight(
      'I6',
      'Dormant watchlist (no volume for 3+ days)',
      'No pools could be checked via OHLCV for the dormant watchlist.',
      { checked: 0 },
      'Last 7 days of OHLCV',
      'M8b: streak of consecutive zero-volume days in the last 7 days (daily OHLCV, include_empty_intervals=true).',
      'CoinGecko/GeckoTerminal OHLCV (backfill)',
      'A zero-volume streak means no trading — not proof that reserve is gone; reserve must be checked separately.',
      'not-yet-available',
    );
  }
  const conclusion =
    dormant.length > 0
      ? `${dormant.length} of ${pools.length} checked pools had no volume for 3+ consecutive days: ${dormant
          .slice(0, 5)
          .map((p) => `${p.name || p.address.slice(0, 8)} (${p.streak} days, reserve ${usd(p.reserve_usd)})`)
          .join('; ')}.`
      : `No dormant pools among the ${pools.length} checked pools — all had volume within the last 3 days.`;
  return baseInsight(
    'I6',
    'Dormant watchlist (no volume for 3+ days)',
    conclusion,
    {
      checked: pools.length,
      dormant_count: dormant.length,
      // Sample frame (F11 / G7): which pools were checked, and why.
      sample_frame: input.sample_note || null,
      dormant: dormant.map((p) => ({
        name: p.name,
        address: p.address,
        streak_days: p.streak,
        reserve_usd: p.reserve_usd,
        baseline_volume_usd: p.baseline,
        today_volume_usd: p.today_volume,
      })),
    },
    'Last 7 days of OHLCV',
    'M8b: streak of consecutive zero-volume days in the last 7 days; M8: today\'s volume vs 7-day median. ' +
      `Sample: ${input.sample_note || 'largest pools by reserve + largest pools launched <= 30 days ago.'}`,
    'CoinGecko/GeckoTerminal OHLCV (backfill)',
    'Dormant = no trading, not "dead": reserve may still be there. Check reserve + snapshots before concluding.',
  );
}

/** Snapshot-based insights together (I1, I2, I3, I5, I7). */
export function generateSnapshotInsights(analysis, latestPools) {
  // No snapshot yet: the insight functions read analysis.overview etc.,
  // so without a snapshot they would throw (HTTP 500). Return a graceful
  // "not yet available" insight instead — collect MUST run before start,
  // but the route must not crash when it has not run yet.
  if (!analysis.overview) {
    return [baseInsight(
      'I5',
      'Current market overview',
      'No snapshots recorded yet — run the daily collector first (npm run collect) to record today\u2019s snapshot.',
      [],
      'no snapshot yet',
      'Market overview requires a dated snapshot.',
      'Local daily snapshot',
      'No data yet: the collector has not recorded a snapshot.',
      'not-yet-available',
    )];
  }
  return [
    insightMarketOverview(analysis),
    insightDecayCurve(analysis),
    insightCohortComparison(analysis),
    insightTrend(analysis),
    insightNewLaunches(analysis, latestPools),
  ];
}

export { volumeVsBaseline, inactivityStreak };
