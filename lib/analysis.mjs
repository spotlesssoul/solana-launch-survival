// Analysis layer — builds token-level analysis from the dated snapshot store.
// PRIMARY unit of analysis is the TOKEN (Zahra reconciliation, ASSIGNMENT §9):
// pools are aggregated per base token; survival is measured at token level
// (Citra §8.2/§8.6). Pool-level numbers feed the aggregation and the explorer.
//
// Honesty rules enforced here (Keisha §3.3, Citra §8.3–§8.5):
// - Cross-sectional figures are labelled "Current liquidity prevalence
//   (tokens aged >=d days)" — NEVER "survival rate" for cross-sectional data.
// - Liquidity survival is prospective-only: computed ONLY from dated snapshots
//   in the [T, T+1) age window. Until snapshots cover the window it is
//   "not yet verified" — never shown as a number.
// - Activity survival (OHLCV backfill) is a separate metric and is labelled so.
// - Missing data is excluded and counted (G1/G5), never counted as failed.
// - Cohorts launched BEFORE the first snapshot date are "discovered" (partial
//   denominator — survivorship bias; figures are an upper bound).
import { listSnapshots, readSnapshot } from './cache.mjs';
import {
  TAU1, TAU2, liquidityTier, prevalence, ratesDiffer, wilsonCI, median, quartiles,
  liquidityTrend, decomposeTrend, turnover, poolAlive, poolActivity, ageDays, utcDate,
} from './metrics.mjs';

/**
 * Verified launchpad DEX ids (GeckoTerminal GET /networks/solana/dexes,
 * fetched live 6 Dec 2026 — see TESTS.md §H). A pool's launchpad is its DEX
 * only when the DEX is in this list; every other DEX is a trading venue,
 * not a launchpad (Citra §11, F-C5b). The list is a documented mapping,
 * not an exhaustive claim about every DEX's business model.
 */
export const LAUNCHPAD_DEXES = [
  'pump-fun', 'letsbonk-fun', 'meteora-dbc', 'raydium-launchlab',
  'boop-fun', 'moonshot', 'daos-fun', 'memefun', 'moonit', 'stonkfun',
  'bags-fm', 'heaven', 'wavebreak', 'token-mill', 'easya-kickstart',
  'zora', 'clanker-solana', 'metadao', 'virtuals-solana',
];

/** 'launchpad' | 'venue' | 'unknown' — for UI classification (Citra §11). */
export function dexKind(dexId) {
  if (!dexId) return 'unknown';
  return LAUNCHPAD_DEXES.includes(dexId) ? 'launchpad' : 'venue';
}

/**
 * Migration dedup (Citra §8.6) — shared by aggregateTokens and
 * longitudinalSurvival so the two can never diverge (F-C3): skip a
 * completed bonding pool when its destination pool is also in the set,
 * so the same migrated liquidity is never counted twice.
 */
export function countedPoolsForMint(pools) {
  const addresses = new Set(pools.map((p) => p.address));
  return pools.filter((p) => {
    const lp = p.launchpad;
    if (lp?.completed === true && lp.migrated_pool && addresses.has(lp.migrated_pool)) return false;
    return true;
  });
}

export const AGE_BANDS = [
  { id: '0-7', label: '0–7 days', min: 0, max: 7 },
  { id: '8-30', label: '8–30 days', min: 8, max: 30 },
  { id: '31-90', label: '31–90 days', min: 31, max: 90 },
  { id: '90+', label: '>90 days', min: 91, max: Infinity },
];

const bandOf = (age) => AGE_BANDS.find((b) => age >= b.min && age <= b.max) || null;

/** Union of all snapshot files -> Map poolAddress -> latest record + history. */
export function loadRegistry() {
  const dates = listSnapshots().map((s) => s.date).sort();
  const pools = new Map(); // address -> { ...latest fields, first_seen_at, last_seen_at, seenDates: [] }
  for (const date of dates) {
    const snap = readSnapshot(date);
    if (!snap) continue;
    for (const p of snap.pools || []) {
      if (!p.address) continue;
      const prev = pools.get(p.address);
      pools.set(p.address, {
        ...(prev || {}),
        ...p,
        first_seen_at: prev?.first_seen_at || p.first_seen_at || p.observed_at || null,
        last_seen_at: date, // last snapshot date containing this pool
        seenDates: [...(prev?.seenDates || []), date],
      });
    }
  }
  return { dates, pools };
}

/**
 * Aggregate pools into tokens (primary unit).
 * Token launch = earliest pool_created_at across its pools (Citra §8.2).
 * Token reserve = sum of pool reserves (latest snapshot values), EXCLUDING a
 * migrated-from bonding pool when its destination pool is also in the set
 * (Citra §8.6 — avoids double-counting migrated liquidity).
 * Token alive (Citra §8.2): total reserve >= tau AND >= 1 pool ACTIVE
 * (volume h24 > 0 AND trades h24 > 0 — the pool's own reserve does NOT
 * need to reach tau; F4 Keisha Tahap 3).
 * Reserve rule (Zahra reconciliation, ASSIGNMENT §9): reserve null = missing
 * data (excluded, aliveUnknown=true); a REPORTED reserve of 0 (finite)
 * = fails condition 1 (tier T0, counted as failed). totalReserve is null
 * ONLY when every counted pool's reserve is null (F1 Keisha Tahap 3).
 * aliveTau1/aliveTau2 are three-valued: true / false / null (null = cannot
 * judge — reserve missing, or activity data missing while reserve >= tau).
 */
export function aggregateTokens(registry, latestDate) {
  const byMint = new Map();
  for (const pool of registry.pools.values()) {
    const mint = pool.base_token?.address || null;
    if (!mint) continue;
    if (!byMint.has(mint)) {
      byMint.set(mint, {
        mint,
        symbol: pool.base_token?.symbol || null,
        name: pool.base_token?.name || null,
        pools: [],
      });
    }
    byMint.get(mint).pools.push(pool);
  }
  const tokens = [];
  for (const t of byMint.values()) {
    const launchDates = t.pools
      .map((p) => utcDate(p.pool_created_at))
      .filter(Boolean)
      .sort();
    const launchDate = launchDates[0] || null;
    // Migration rule (shared helper — see countedPoolsForMint).
    const counted = countedPoolsForMint(t.pools);
    // Reserve rule (F1): a reported 0 counts as a value (T0 / failure);
    // only null reserves are missing data. Negative reserves are invalid
    // data, tracked separately (F-C4).
    const reserves = counted
      .map((p) => p.reserve_usd)
      .filter((v) => Number.isFinite(v) && v >= 0);
    const totalReserveSum = reserves.reduce((s, v) => s + v, 0);
    const totalReserveValue = reserves.length ? totalReserveSum : null;
    const hasKnownInvalidReserve = counted.some(
      (p) => Number.isFinite(p.reserve_usd) && p.reserve_usd <= 0,
    );
    const totalVolumeH24 = counted
      .map((p) => p.volume_usd?.h24)
      .filter((v) => Number.isFinite(v))
      .reduce((s, v) => s + v, 0);
    // Token-level activity (F4): >= 1 counted pool with volume + trades.
    const anyPoolActive = counted.some((p) => poolActivity(p) === true);
    const allPoolActivityUnknown =
      counted.length > 0 && counted.every((p) => poolActivity(p) === null);
    const aliveFor = (tau) => {
      if (totalReserveValue === null) return hasKnownInvalidReserve ? false : null;
      if (totalReserveValue < tau) return false;
      if (anyPoolActive) return true;
      if (allPoolActivityUnknown) return null; // cannot judge (G1)
      return false;
    };
    const aliveTau1 = aliveFor(TAU1);
    const aliveTau2 = aliveFor(TAU2);
    const dexIds = [...new Set(t.pools.map((p) => p.dex_id).filter(Boolean))];
    // Launch DEX = DEX of the token's EARLIEST pool (by pool_created_at),
    // not dexIds[0] (insertion order). Used for the M10 cohort comparison
    // so each token belongs to exactly one venue group (F-C6d / F3).
    const createdMs = (p) => {
      const d = Date.parse(p.pool_created_at || '');
      return Number.isFinite(d) ? d : Infinity;
    };
    const earliestPool = [...t.pools].sort((a, b) => createdMs(a) - createdMs(b))[0];
    const primaryDex = earliestPool?.dex_id || null;
    const lastObserved = t.pools.map((p) => p.last_seen_at).filter(Boolean).sort().pop() || null;
    const inLatest = lastObserved === latestDate;
    tokens.push({
      ...t,
      launchDate,
      ageDays: launchDate ? ageDays(launchDate, latestDate) : null,
      poolsCount: t.pools.length,
      countedPools: counted.length,
      totalReserve: totalReserveValue,
      totalVolumeH24,
      totalTurnover:
        totalReserveValue !== null && totalReserveValue >= 100
          ? totalVolumeH24 / totalReserveValue
          : null,
      aliveTau1,
      aliveTau2,
      // aliveUnknown = reserve data missing (null). A token with a known
      // invalid reserve (0 / negative) is a known failure, NOT unknown.
      aliveUnknown: totalReserveValue === null && !hasKnownInvalidReserve,
      reserve_invalid: hasKnownInvalidReserve,
      tier: liquidityTier(totalReserveValue),
      dexIds,
      primaryDex,
      lastObserved,
      inLatest,
      migrated: t.pools.some((p) => p.launchpad?.completed === true),
    });
  }
  return tokens;
}

/** Group tokens into daily cohorts by UTC launch date. */
export function buildCohorts(tokens, firstSnapshotDate) {
  const byDate = new Map();
  for (const t of tokens) {
    if (!t.launchDate) continue;
    if (!byDate.has(t.launchDate)) byDate.set(t.launchDate, []);
    byDate.get(t.launchDate).push(t);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, members]) => ({
      date,
      n: members.length,
      prospective: date >= firstSnapshotDate,
      completeness:
        date >= firstSnapshotDate
          ? 'complete — prospective cohort (fully tracked)'
          : 'partial — incomplete denominator (discovered); figures are an upper bound',
      members,
    }));
}

/**
 * Prospective longitudinal liquidity survival S_liq(T) for one cohort.
 * A token counts as alive at age T iff the snapshot dated in [D+T, D+T+1)
 * shows it alive (Citra §8.4/§8.5 Jalur 1). Tokens with no snapshot in the
 * window are unresolved (excluded, counted). Returns null when the window
 * has not been reached by any snapshot yet.
 */
export function longitudinalSurvival(cohort, snapshotsByDate, tau = TAU1) {
  const D = cohort.date;
  const targetDate = new Date(`${D}T00:00:00Z`);
  targetDate.setUTCDate(targetDate.getUTCDate() + 7);
  const windowStart = targetDate.toISOString().slice(0, 10);
  const windowEnd = new Date(targetDate.getTime() + 86400000).toISOString().slice(0, 10);
  const availableDates = Object.keys(snapshotsByDate).sort();
  const inWindow = availableDates.filter((d) => d >= windowStart && d < windowEnd);
  if (inWindow.length === 0) {
    return {
      measurable: false,
      earliestDate: windowStart,
      reason: `no snapshot in the 7-day age window (${windowStart}–${windowEnd}) yet`,
    };
  }
  const snap = snapshotsByDate[inWindow[0]];
  const byMint = new Map();
  for (const p of snap.pools || []) {
    const mint = p.base_token?.address;
    if (!mint) continue;
    if (!byMint.has(mint)) byMint.set(mint, []);
    byMint.get(mint).push(p);
  }
  let k = 0;
  let n = 0;
  let unresolved = 0;
  for (const t of cohort.members) {
    const pools = byMint.get(t.mint);
    if (!pools) {
      unresolved++;
      continue;
    }
    n++;
    // Same migration dedup as aggregateTokens (F-C3): a migrated
    // bonding pool and its destination pool must not both count.
    const counted = countedPoolsForMint(pools);
    const totalReserve = counted
      .map((p) => p.reserve_usd)
      .filter((v) => Number.isFinite(v) && v >= 0)
      .reduce((s, v) => s + v, 0);
    const anyAlive = counted.some((p) => poolAlive(p, tau).alive === true);
    if (totalReserve >= tau && anyAlive) k++;
  }
  return {
    measurable: true,
    window: [windowStart, windowEnd],
    snapshotDate: inWindow[0],
    k,
    n,
    unresolved,
    rate: n > 0 ? k / n : null,
    tau,
  };
}

/** Full analysis from the snapshot store. asOf defaults to the latest snapshot date. */
export function computeAnalysis(asOfDate = null) {
  const { dates, pools } = loadRegistry();
  const firstDate = dates[0] || null;
  const latestDate = asOfDate || dates[dates.length - 1] || null;
  const generatedAt = new Date().toISOString();
  if (!latestDate) {
    return {
      generated_at: generatedAt,
      as_of: null,
      snapshot_dates: [],
      error: 'no snapshots recorded yet — run the daily collector first',
      sections: {},
    };
  }
  const tokens = aggregateTokens({ pools }, latestDate);
  const cohorts = buildCohorts(tokens, firstDate);
  const snapshotsByDate = {};
  for (const d of dates) snapshotsByDate[d] = readSnapshot(d);

  // ---- market overview (I5 inputs) --------------------------------------
  const reserves = tokens.map((t) => t.totalReserve);
  const alive1 = tokens.filter((t) => t.aliveTau1 === true).length;
  const alive2 = tokens.filter((t) => t.aliveTau2 === true).length;
  const known = tokens.filter((t) => t.totalReserve !== null).length;
  // Headline rates exclude tokens whose alive status cannot be judged
  // (reserve missing, or activity data missing while reserve >= tau) —
  // the denominator is tokens with a KNOWN alive verdict, not just
  // tokens with reserve data (F5 / G1 consistency).
  const knownAlive1 = tokens.filter((t) => t.aliveTau1 !== null).length;
  const knownAlive2 = tokens.filter((t) => t.aliveTau2 !== null).length;
  const dormant = tokens.filter(
    (t) => t.totalTurnover !== null && t.totalTurnover < 0.05,
  ).length;
  const withTurnover = tokens.filter((t) => t.totalTurnover !== null).length;
  const overview = {
    as_of: latestDate,
    tokens_analyzed: tokens.length,
    pools_analyzed: pools.size,
    tokens_with_reserve_data: known,
    tokens_with_known_alive_tau1: knownAlive1,
    tokens_with_known_alive_tau2: knownAlive2,
    pct_real_liquidity_tau1: knownAlive1 ? alive1 / knownAlive1 : null,
    pct_real_liquidity_tau1_ci: wilsonCI(alive1, knownAlive1),
    pct_healthy_tau2: knownAlive2 ? alive2 / knownAlive2 : null,
    pct_healthy_tau2_ci: wilsonCI(alive2, knownAlive2),
    count_real_liquidity_tau1: alive1,
    count_healthy_tau2: alive2,
    median_reserve_usd: median(reserves),
    reserve_quartiles: quartiles(reserves),
    pct_dormant: withTurnover ? dormant / withTurnover : null,
    pct_dormant_ci: wilsonCI(dormant, withTurnover),
    count_dormant: dormant,
    tokens_with_turnover: withTurnover,
    tokens_not_in_latest_snapshot: tokens.filter((t) => !t.inLatest).length,
  };

  // ---- prevalence by age band (cross-sectional, labelled) -----------------
  const prevalenceByBand = AGE_BANDS.map((band) => {
    const members = tokens.filter(
      (t) => t.ageDays !== null && t.ageDays >= band.min && t.ageDays <= band.max,
    );
    // aliveTau1/aliveTau2 are three-valued (true/false/null); null
    // (missing data) is excluded from the denominator by prevalence().
    const items1 = members.map((t) => ({
      ageDays: t.ageDays,
      alive: t.aliveTau1,
    }));
    const items2 = members.map((t) => ({
      ageDays: t.ageDays,
      alive: t.aliveTau2,
    }));
    return {
      band: band.id,
      label: band.label,
      n: members.length,
      tau1: prevalence(items1, band.min),
      tau2: prevalence(items2, band.min),
      median_reserve_usd: median(members.map((t) => t.totalReserve)),
    };
  });

  // ---- headline prevalence >= 7d and >= 30d ------------------------------
  // Discovered cohorts (launched before the first snapshot) are partial:
  // their figures are an upper bound (Citra §8.3, F-C2b). The completeness
  // label travels with the rate so the UI can show it next to the number.
  const completenessFor = (minAge) => {
    const aged = tokens.filter((t) => t.ageDays !== null && t.ageDays >= minAge);
    if (aged.length === 0) return null;
    const allProspective = aged.every((t) => t.launchDate >= firstDate);
    return allProspective
      ? 'complete — prospective cohort (fully tracked)'
      : 'partial — incomplete denominator (discovered); figures are an upper bound';
  };
  const prev7 = {
    tau1: prevalence(tokens.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau1 })), 7),
    tau2: prevalence(tokens.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau2 })), 7),
    completeness: completenessFor(7),
  };
  const prev30 = {
    tau1: prevalence(tokens.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau1 })), 30),
    tau2: prevalence(tokens.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau2 })), 30),
    completeness: completenessFor(30),
  };

  // ---- liquidity tiers (token level + pool level) --------------------------
  const tierCount = (list) => {
    const c = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0, unknown: 0 };
    for (const t of list) {
      const tier = t.tier;
      if (tier) c[tier]++;
      else c.unknown++;
    }
    return c;
  };
  const tiers = {
    tokens: tierCount(tokens),
    pools: tierCount([...pools.values()].map((p) => ({ tier: liquidityTier(p.reserve_usd) }))),
  };

  // ---- graduation (bonding-curve pools in latest snapshot) -----------------
  // launchpad data only exists for pools fetched via pools/multi or pool
  // detail (list endpoints omit launchpad_details) — report coverage so
  // the rate is never read as if it covered every launchpad pool.
  // LAUNCHPAD_DEXES is the verified list (module top, F-C5b).
  const latestSnap = snapshotsByDate[latestDate];
  const latestPools = latestSnap?.pools || [];
  const bonding = latestPools.filter((p) => p.launchpad);
  const graduated = bonding.filter((p) => p.launchpad.completed === true).length;
  const launchpadDexPools = latestPools.filter((p) => LAUNCHPAD_DEXES.includes(p.dex_id)).length;
  const graduation = {
    bonding_pools: bonding.length,
    graduated,
    rate: bonding.length ? graduated / bonding.length : null,
    launchpad_dex_pools: launchpadDexPools,
    pools_with_launchpad_data: bonding.length,
    coverage_note:
      launchpadDexPools > bonding.length
        ? `launchpad data available for ${bonding.length} of ${launchpadDexPools} pools on launchpad DEXs (the rest were recorded via list endpoints without launchpad_details; filled in during daily re-observation)`
        : 'launchpad data available for all pools on launchpad DEXs',
    note: 'graduation rate is separate from survival (Citra §8.2) — an ungraduated bonding pool is pre-graduation, not failed',
  };

  // ---- cohort comparison (M10): per DEX x age band -------------------------
  // One venue per token: grouped by LAUNCH DEX (primaryDex = DEX of the
  // token's earliest pool). This fixes both the overlapping-group problem
  // (a multi-DEX token was counted in every group, F3a) and the lifecycle
  // confound (pumpswap is a migration-destination AMM, not a launchpad,
  // F-C6d) — migrated tokens stay in their origin group.
  const turnoverBandOf = (ratio) => {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return null;
    return ratio < 0.05 ? 'dormant' : ratio < 1 ? 'normal' : ratio < 5 ? 'hot' : 'extreme';
  };
  const dexIds = [...new Set(tokens.map((t) => t.primaryDex).filter(Boolean))].sort();
  const cohortComparison = [];
  for (const dex of dexIds) {
    const members = tokens.filter((t) => t.primaryDex === dex);
    for (const band of AGE_BANDS) {
      const inBand = members.filter(
        (t) => t.ageDays !== null && t.ageDays >= band.min && t.ageDays <= band.max,
      );
      if (inBand.length === 0) continue;
      const prev1 = prevalence(
        inBand.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau1 })),
        band.min,
      );
      const prev2 = prevalence(
        inBand.map((t) => ({ ageDays: t.ageDays, alive: t.aliveTau2 })),
        band.min,
      );
      const bandTurnovers = inBand
        .map((t) => t.totalTurnover)
        .filter((v) => Number.isFinite(v));
      const bandBands = bandTurnovers.map(turnoverBandOf);
      const launchDates = inBand.map((t) => t.launchDate).filter(Boolean).sort();
      cohortComparison.push({
        dex_id: dex,
        band: band.id,
        n: inBand.length,
        prevalence_tau1: prev1,
        // M10 §6.4 metric set (F3b): tau2 + CI, median reserve + IQR,
        // median turnover + turnover-band mix, dormant/extreme shares,
        // excluded/missing counts, and the launch period (F3c).
        prevalence_tau2: prev2,
        median_reserve_usd: median(inBand.map((t) => t.totalReserve)),
        reserve_quartiles: quartiles(inBand.map((t) => t.totalReserve)),
        median_turnover_usd: median(bandTurnovers),
        turnover_bands: {
          dormant: bandBands.filter((b) => b === 'dormant').length,
          normal: bandBands.filter((b) => b === 'normal').length,
          hot: bandBands.filter((b) => b === 'hot').length,
          extreme: bandBands.filter((b) => b === 'extreme').length,
        },
        pct_dormant:
          bandTurnovers.length > 0
            ? bandBands.filter((b) => b === 'dormant').length / bandTurnovers.length
            : null,
        pct_extreme:
          bandTurnovers.length > 0
            ? bandBands.filter((b) => b === 'extreme').length / bandTurnovers.length
            : null,
        missing: inBand.filter((t) => t.aliveUnknown).length,
        launch_period: launchDates.length
          ? { from: launchDates[0], to: launchDates[launchDates.length - 1] }
          : null,
      });
    }
  }
  // Pairwise "different?" verdicts within the same age band (CI non-overlap).
  const comparisons = [];
  for (const band of AGE_BANDS) {
    const rows = cohortComparison.filter((r) => r.band === band.id && r.prevalence_tau1.reportable);
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const differ = ratesDiffer(rows[i].prevalence_tau1, rows[j].prevalence_tau1);
        comparisons.push({
          band: band.id,
          a: rows[i].dex_id,
          b: rows[j].dex_id,
          differ,
          // "low confidence" (20 <= n < 30) travels with the verdict
          // so the I2 conclusion can label it (F11).
          a_low_confidence: rows[i].prevalence_tau1.lowConfidence === true,
          b_low_confidence: rows[j].prevalence_tau1.lowConfidence === true,
          verdict:
            differ === true
              ? 'different — 95% CIs do not overlap'
              : differ === false
                ? 'no detected difference at this sample size'
                : 'cannot tell — CI unavailable',
        });
      }
    }
  }

  // ---- longitudinal liquidity survival (prospective cohorts only) ----------
  const prospective = cohorts.filter((c) => c.prospective);
  const longitudinal = prospective.map((c) => ({
    cohort_date: c.date,
    n: c.n,
    survival_7d: longitudinalSurvival(c, snapshotsByDate, TAU1),
  }));
  const firstLongitudinalDate = firstDate
    ? new Date(new Date(`${firstDate}T00:00:00Z`).getTime() + 7 * 86400000)
        .toISOString()
        .slice(0, 10)
    : null;
  const firstLongitudinal30Date = firstDate
    ? new Date(new Date(`${firstDate}T00:00:00Z`).getTime() + 30 * 86400000)
        .toISOString()
        .slice(0, 10)
    : null;

  // ---- per-pool trends (M3/M6) where >= 2 snapshots exist ------------------
  const trends = [];
  if (dates.length >= 2) {
    const prevDate = dates[dates.length - 2];
    const prevSnap = snapshotsByDate[prevDate];
    const prevByAddr = new Map((prevSnap?.pools || []).map((p) => [p.address, p]));
    const windowHours = Math.round(
      (new Date(`${latestDate}T00:00:00Z`) - new Date(`${prevDate}T00:00:00Z`)) / 3600000,
    );
    for (const p of latestSnap?.pools || []) {
      const old = prevByAddr.get(p.address);
      if (!old) continue;
      const tr = liquidityTrend(old.reserve_usd, p.reserve_usd, windowHours);
      if (tr.cls === 'not-available') continue;
      const pricePct =
        old.price_usd && p.price_usd
          ? ((p.price_usd - old.price_usd) / old.price_usd) * 100
          : null;
      const dec = decomposeTrend(old.reserve_usd, p.reserve_usd, pricePct);
      trends.push({
        address: p.address,
        name: p.name,
        dex_id: p.dex_id,
        from_date: prevDate,
        to_date: latestDate,
        ...tr,
        decomposition: dec,
      });
    }
    trends.sort((a, b) => Math.abs(b.deltaUsd || 0) - Math.abs(a.deltaUsd || 0));
  }

  // ---- data quality ---------------------------------------------------------
  // Null and <= 0 are DIFFERENT problems (F1 / Keisha M2): null = missing
  // data (recorded separately, not counted as failed); a reported 0 or
  // negative = known-invalid (counted as failed, T0).
  const invalidReserveNull = latestPools.filter(
    (p) => p.reserve_usd === null || p.reserve_usd === undefined,
  ).length;
  const invalidReserveZeroOrNegative = latestPools.filter(
    (p) => Number.isFinite(p.reserve_usd) && p.reserve_usd <= 0,
  ).length;
  const dataQuality = {
    snapshot_dates: dates,
    observation_days: dates.length,
    first_snapshot_date: firstDate,
    latest_snapshot_date: latestDate,
    pools_in_latest_snapshot: latestPools.length,
    pools_ever_seen: pools.size,
    pools_not_in_latest_snapshot: pools.size - latestPools.length,
    invalid_reserve_in_latest: invalidReserveNull + invalidReserveZeroOrNegative,
    invalid_reserve_null: invalidReserveNull,
    invalid_reserve_zero_or_negative: invalidReserveZeroOrNegative,
    tokens_without_launch_date: tokens.filter((t) => !t.launchDate).length,
  };

  return {
    generated_at: generatedAt,
    as_of: latestDate,
    snapshot_dates: dates,
    overview,
    prevalence_by_band: prevalenceByBand,
    prevalence_7d: prev7,
    prevalence_30d: prev30,
    tiers,
    graduation,
    cohorts: cohorts.map((c) => ({
      date: c.date,
      n: c.n,
      prospective: c.prospective,
      completeness: c.completeness,
    })),
    cohort_comparison: cohortComparison,
    comparisons,
    longitudinal,
    first_longitudinal_7d_date: firstLongitudinalDate,
    first_longitudinal_30d_date: firstLongitudinal30Date,
    trends: trends.slice(0, 50),
    trends_total: trends.length,
    data_quality: dataQuality,
    methods: {
      unit: 'TOKEN (pools aggregated by base token mint; pool = detail unit)',
      alive_rule: 'total reserve >= tau AND >= 1 pool with volume h24 > 0 AND trades h24 > 0 (Citra §8.2)',
      tau1_usd: TAU1,
      tau2_usd: TAU2,
      cross_sectional_label:
        'Current liquidity prevalence (tokens aged >=d days) — NOT a longitudinal survival rate',
      longitudinal_label:
        'Liquidity survival is prospective-only; labelled "not yet verified" until snapshots cover the window',
      ci: 'Wilson 95% CI; rates not reported when n < 20; differences only when CIs do not overlap',
    },
  };
}

/** Token detail: token record + its pools (latest values) + per-pool metrics. */
export function tokenDetail(mint) {
  const { dates, pools } = loadRegistry();
  const latestDate = dates[dates.length - 1] || null;
  if (!latestDate) return null;
  const tokens = aggregateTokens({ pools }, latestDate);
  const token = tokens.find((t) => t.mint === mint);
  if (!token) return null;
  const poolRows = token.pools.map((p) => ({
    ...p,
    tier: liquidityTier(p.reserve_usd),
    turnover: turnover(p.volume_usd?.h24, p.reserve_usd),
    alive: poolAlive(p, TAU1),
  }));
  // Per-pool trend if >= 2 snapshots.
  let trends = [];
  if (dates.length >= 2) {
    const prevSnap = readSnapshot(dates[dates.length - 2]);
    const prevByAddr = new Map((prevSnap?.pools || []).map((p) => [p.address, p]));
    const windowHours = Math.round(
      (new Date(`${latestDate}T00:00:00Z`) - new Date(`${dates[dates.length - 2]}T00:00:00Z`)) / 3600000,
    );
    trends = token.pools
      .map((p) => {
        const old = prevByAddr.get(p.address);
        if (!old) return null;
        const tr = liquidityTrend(old.reserve_usd, p.reserve_usd, windowHours);
        const pricePct =
          old.price_usd && p.price_usd
            ? ((p.price_usd - old.price_usd) / old.price_usd) * 100
            : null;
        return { address: p.address, ...tr, decomposition: decomposeTrend(old.reserve_usd, p.reserve_usd, pricePct) };
      })
      .filter(Boolean);
  }
  return { token, pools: poolRows, trends, snapshot_dates: dates, as_of: latestDate };
}
