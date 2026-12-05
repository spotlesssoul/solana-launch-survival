// Metric functions — PURE (no I/O, no fetch). All formulas from KEISHA-METRICS.md.
// Every rate is reported with Wilson 95% CI + n. Nothing here guesses:
// missing data is excluded and counted, never treated as failure (G1/G5).
//
// Thresholds (Keisha §2/§3, justified by constant-product slippage math):
//   tau1 = $1,000  (trade $100 ≈ 16.7% impact — still tradeable)
//   tau2 = $10,000 (trade $100 ≈ 2% impact — genuinely useful liquidity)
//   Tiers: T0 < $100 | T1 $100–999 | T2 $1,000–9,999 | T3 $10,000–99,999 | T4 >= $100,000

export const TAU1 = 1000;
export const TAU2 = 10000;
export const MIN_RESERVE_FOR_TURNOVER = 100;
export const TREND_PCT = 20;
export const TREND_ABS_FLOOR_USD = 500;
export const DECOMP_PP = 10;
export const SPIKE_MULT = 3;
export const COLLAPSE_MULT = 0.1;
export const SPIKE_MIN_USD = 1000;
export const MIN_N_FOR_RATE = 20;
export const LOW_CONF_N = 30;

/** Liquidity tier (M1). reserve null/NaN/<=0 is not a tier — it is missing data. */
export function liquidityTier(reserveUsd) {
  if (reserveUsd === null || reserveUsd === undefined || !Number.isFinite(reserveUsd)) return null;
  if (reserveUsd < 0) return null; // negative reserve = invalid data, not T0 (Keisha §1.1 / Citra §8.2)
  if (reserveUsd < 100) return 'T0';
  if (reserveUsd < 1000) return 'T1';
  if (reserveUsd < 10000) return 'T2';
  if (reserveUsd < 100000) return 'T3';
  return 'T4';
}

export const TIER_LABELS = {
  T0: 'Negligible',
  T1: 'Thin',
  T2: 'Low',
  T3: 'Moderate',
  T4: 'Deep',
};

/** Wilson score interval (95%, z = 1.96). Returns { lo, hi } as fractions 0..1. */
export function wilsonCI(k, n, z = 1.96) {
  if (!n || n <= 0) return { lo: null, hi: null };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / denom;
  return { lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

/**
 * Rate with censoring bookkeeping (M2).
 * items: [{ ageDays, alive: true|false|null }]
 *   alive === null  -> no data (excluded from n, counted as missing)
 *   ageDays < minAge -> right-censored (excluded from n, counted as censored)
 * Returns { k, n, censored, missing, rate, ci, reportable }.
 * reportable is false when n < MIN_N_FOR_RATE — show raw counts only.
 */
export function prevalence(items, minAgeDays) {
  let k = 0;
  let n = 0;
  let censored = 0;
  let missing = 0;
  let unknownAge = 0;
  for (const it of items) {
    // A token with no launch date has UNKNOWN age — it is missing data,
    // not "too young" (F-C2a, Citra Tahap 3). It is counted in `missing`.
    if (it.ageDays === null || it.ageDays === undefined) {
      missing++;
      unknownAge++;
      continue;
    }
    if (it.ageDays < minAgeDays) {
      censored++;
      continue;
    }
    if (it.alive === null || it.alive === undefined) {
      missing++;
      continue;
    }
    n++;
    if (it.alive) k++;
  }
  const rate = n > 0 ? k / n : null;
  return {
    k,
    n,
    censored,
    missing,
    unknown_age: unknownAge,
    rate,
    ci: wilsonCI(k, n),
    reportable: n >= MIN_N_FOR_RATE,
    lowConfidence: n >= MIN_N_FOR_RATE && n < LOW_CONF_N,
  };
}

/** Two rates differ only when their 95% CIs do not overlap (Keisha §3.5). */
export function ratesDiffer(a, b) {
  if (!a?.ci || !b?.ci || a.ci.lo === null || b.ci.lo === null) return null; // cannot tell
  return a.ci.hi < b.ci.lo || b.ci.hi < a.ci.lo;
}

/** Median of a numeric array (nulls ignored). null when empty. */
export function median(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/** Interquartile range as { q1, median, q3 }. */
export function quartiles(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return { q1: null, median: null, q3: null };
  const q = (p) => xs[Math.min(xs.length - 1, Math.floor(p * (xs.length - 1)))];
  return { q1: q(0.25), median: median(xs), q3: q(0.75) };
}

/**
 * Liquidity trend (M3): compares reserve R1 -> R2 over a window >= 24h.
 * Returns { cls: 'up'|'down'|'stable'|'not-available', deltaPct, deltaUsd, windowHours, reason }.
 */
export function liquidityTrend(r1, r2, windowHours) {
  if (!Number.isFinite(r1) || !Number.isFinite(r2) || r1 <= 0) {
    return { cls: 'not-available', deltaPct: null, deltaUsd: null, windowHours, reason: 'need two valid snapshots (R1 > 0)' };
  }
  if (!Number.isFinite(windowHours) || windowHours < 24) {
    return { cls: 'not-available', deltaPct: null, deltaUsd: null, windowHours, reason: 'window must be >= 24h' };
  }
  const deltaUsd = r2 - r1;
  const deltaPct = (deltaUsd / r1) * 100;
  if (deltaPct >= TREND_PCT && Math.abs(deltaUsd) >= TREND_ABS_FLOOR_USD) {
    return { cls: 'up', deltaPct, deltaUsd, windowHours, reason: 'reserve up >=20% and >=$500' };
  }
  if (deltaPct <= -TREND_PCT && Math.abs(deltaUsd) >= TREND_ABS_FLOOR_USD) {
    return { cls: 'down', deltaPct, deltaUsd, windowHours, reason: 'reserve down >=20% and >=$500' };
  }
  return { cls: 'stable', deltaPct, deltaUsd, windowHours, reason: 'no meaningful change in window' };
}

/**
 * Price-vs-flow decomposition (M6). deltaPctR = reserve change %, deltaPctP = price change %.
 * Returns { cls: 'price-driven'|'flow-driven'|'unclassified', flowEstimateUsd }.
 * flowEstimateUsd = deltaR - R1 * deltaPctP/100 (rough, labelled as estimate).
 */
export function decomposeTrend(r1, r2, deltaPctP) {
  const deltaUsd = r2 - r1;
  const deltaPctR = r1 > 0 ? (deltaUsd / r1) * 100 : null;
  if (deltaPctR === null || deltaPctP === null || deltaPctP === undefined || !Number.isFinite(deltaPctP)) {
    return { cls: 'unclassified', deltaPctR, deltaPctP: null, flowEstimateUsd: null, reason: 'price data unavailable — do not infer LP flow' };
  }
  // Same direction only when BOTH move the same way (or both exactly 0).
  // If exactly one side is 0, the reserve move cannot be explained by
  // price — it is flow (F8, Keisha Tahap 3).
  const sameDirection =
    (deltaPctR > 0 && deltaPctP > 0) ||
    (deltaPctR < 0 && deltaPctP < 0) ||
    (deltaPctR === 0 && deltaPctP === 0);
  const diff = Math.abs(deltaPctR - deltaPctP);
  const flowEstimateUsd = deltaUsd - (r1 * deltaPctP) / 100;
  if (sameDirection && diff < DECOMP_PP) {
    return { cls: 'price-driven', deltaPctR, deltaPctP, flowEstimateUsd, reason: 'reserve move mostly explained by price' };
  }
  return { cls: 'flow-driven', deltaPctR, deltaPctP, flowEstimateUsd, reason: 'liquidity flow beyond price effect' };
}

/**
 * Turnover (M7): volume_h24 / reserve. Returns { ratio, band }.
 * band: dormant <0.05 | normal 0.05–1 | hot 1–5 | extreme >=5.
 * null when reserve < $100 (ratio meaningless) or data missing.
 */
export function turnover(volumeH24, reserveUsd) {
  if (!Number.isFinite(volumeH24) || !Number.isFinite(reserveUsd) || reserveUsd < MIN_RESERVE_FOR_TURNOVER) {
    return { ratio: null, band: null, reason: 'turnover not computed — reserve too small or data missing' };
  }
  const ratio = volumeH24 / reserveUsd;
  const band = ratio < 0.05 ? 'dormant' : ratio < 1 ? 'normal' : ratio < 5 ? 'hot' : 'extreme';
  return { ratio, band, reason: null };
}

export const TURNOVER_LABELS = {
  dormant: 'Dormant',
  normal: 'Normal',
  hot: 'Hot',
  extreme: 'Extreme',
};

/**
 * Volume vs 7-day median baseline (M8).
 * dailyVolumes: array of daily volume_usd, most recent LAST (or FIRST — pass in
 * chronological order, oldest first). Returns classification + baseline.
 * Needs >= 4 days of data, else 'baseline-unavailable'.
 * Contract: at most the last 8 volumes are used (today + 7 prior days) —
 * the function slices to the last 8, so callers may pass longer histories.
 */
export function volumeVsBaseline(dailyVolumes) {
  const vols = (dailyVolumes || []).filter((v) => Number.isFinite(v)).slice(-8);
  if (vols.length < 4) {
    return { cls: 'baseline-unavailable', baseline: null, today: vols.length ? vols[vols.length - 1] : null, deltaPct: null, reason: 'history too short for baseline (need >= 4 days)' };
  }
  const baseline = median(vols.slice(0, -1).length ? vols.slice(0, -1) : vols);
  const today = vols[vols.length - 1];
  if (baseline === null || baseline <= 0) {
    return { cls: 'baseline-unavailable', baseline, today, deltaPct: null, reason: 'baseline is zero — cannot compare' };
  }
  const deltaPct = ((today - baseline) / baseline) * 100;
  if (today > SPIKE_MULT * baseline && today >= SPIKE_MIN_USD) {
    return { cls: 'spike', baseline, today, deltaPct, reason: 'volume > 3x 7-day median baseline and >= $1,000' };
  }
  if (today < COLLAPSE_MULT * baseline && baseline >= SPIKE_MIN_USD) {
    return { cls: 'collapse', baseline, today, deltaPct, reason: 'volume < 0.1x 7-day median baseline' };
  }
  return { cls: 'normal', baseline, today, deltaPct, reason: 'within normal range' };
}

/**
 * Inactivity streak (M8b): consecutive zero-volume days counting backwards
 * from the most recent day. dailyVolumes chronological, oldest first.
 * Returns { streak, label }.
 */
export function inactivityStreak(dailyVolumes) {
  const vols = (dailyVolumes || []).filter((v) => Number.isFinite(v));
  let streak = 0;
  for (let i = vols.length - 1; i >= 0; i--) {
    if (vols[i] === 0) streak++;
    else break;
  }
  const label = streak === 0 ? 'active-every-day' : streak <= 2 ? 'quiet-1-2-days' : 'inactive-3-plus-days';
  return { streak, label };
}

/**
 * "Alive" test for one pool at one observation (Citra §8.2 — all three must hold):
 *   reserve >= tau AND volume_h24 > 0 AND (buys+sells)_h24 > 0.
 * Returns { alive: true|false|null, failed: [reasons] }.
 * alive === null when the data needed to judge is missing (never "failed").
 */
export function poolAlive(pool, tau = TAU1) {
  const reserve = pool?.reserve_usd;
  const vol = pool?.volume_usd?.h24;
  const tx = pool?.transactions?.h24;
  const trades = tx ? (tx.buys || 0) + (tx.sells || 0) : null;
  if (reserve === null || reserve === undefined || !Number.isFinite(reserve)) {
    return { alive: null, failed: ['reserve-missing'] };
  }
  if (reserve <= 0) return { alive: false, failed: ['reserve-invalid'] };
  if (vol === null || vol === undefined || !Number.isFinite(vol)) {
    return { alive: null, failed: ['volume-missing'] };
  }
  if (trades === null) return { alive: null, failed: ['transactions-missing'] };
  const failed = [];
  if (reserve < tau) failed.push('reserve-below-threshold');
  if (!(vol > 0)) failed.push('no-volume-24h');
  if (!(trades > 0)) failed.push('no-trades-24h');
  return { alive: failed.length === 0, failed };
}

/**
 * Activity test for one pool (F4, Keisha Tahap 3): does the pool have
 * volume h24 > 0 AND trades h24 > 0 — ignoring its own reserve.
 * Used for the token-level ">= 1 pool alive" check (Citra §8.2): a token
 * is alive when its TOTAL reserve >= tau AND >= 1 pool is active. The
 * per-pool reserve test in poolAlive() is stricter than §8.2 (it also
 * requires the single pool's reserve >= tau), which wrongly marked tokens
 * whose reserve is spread across pools (e.g. Blep, MAXPAIN at tau2).
 * Returns true (active) / false (known inactive) / null (data missing).
 */
export function poolActivity(pool) {
  const vol = pool?.volume_usd?.h24;
  const tx = pool?.transactions?.h24;
  const trades = tx ? (tx.buys || 0) + (tx.sells || 0) : null;
  if (vol === null || vol === undefined || !Number.isFinite(vol)) return null;
  if (trades === null) return null;
  return vol > 0 && trades > 0;
}

/** Age in whole days between two UTC dates (launch date -> observation date). */
export function ageDays(launchDateStr, asOfDateStr) {
  const launch = new Date(`${launchDateStr}T00:00:00Z`).getTime();
  const asOf = new Date(`${asOfDateStr}T00:00:00Z`).getTime();
  if (!Number.isFinite(launch) || !Number.isFinite(asOf)) return null;
  return Math.floor((asOf - launch) / 86400000);
}

/** UTC date (YYYY-MM-DD) of an ISO timestamp. */
export function utcDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}
