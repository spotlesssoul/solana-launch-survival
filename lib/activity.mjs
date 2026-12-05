// OHLCV-based analysis (activity survival I4 + dormant watch I6).
// These are the ONLY metrics that use backfilled OHLCV data — and they are
// labelled as what they are:
//   - Activity survival (I4): "pool had a trade on day T after launch"
//     — NOT liquidity survival (volume on day T says nothing about reserve).
//   - Dormant watch (I6): consecutive zero-volume days in the last 7 days.
// Both need one OHLCV call per pool, so results are persisted to
// data/activity/ and served from there while fresh (24h for activity,
// 6h for dormant) instead of re-fetching on every request.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOhlcv } from './geckoterminal.mjs';
import { loadRegistry } from './analysis.mjs';
import { listSnapshots } from './cache.mjs';
import { volumeVsBaseline, inactivityStreak, utcDate } from './metrics.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const ACTIVITY_DIR = join(ROOT, '..', 'data', 'activity');

function ensureDir() {
  mkdirSync(ACTIVITY_DIR, { recursive: true });
}

function readPersisted(file, maxAgeMs) {
  try {
    const p = join(ACTIVITY_DIR, file);
    if (!existsSync(p)) return null;
    const obj = JSON.parse(readFileSync(p, 'utf8'));
    const age = Date.now() - new Date(obj.generated_at).getTime();
    if (Number.isFinite(age) && age < maxAgeMs) return obj;
    return null;
  } catch {
    return null;
  }
}

function persist(file, obj) {
  try {
    ensureDir();
    writeFileSync(join(ACTIVITY_DIR, file), JSON.stringify(obj, null, 2));
  } catch {
    // Persistence failure must never break the response.
  }
}

const todayStr = () => new Date().toISOString().slice(0, 10);

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Pools of one launch-date cohort (UTC date of pool_created_at), reserve desc. */
export function cohortPools(launchDate) {
  const { pools } = loadRegistry();
  return [...pools.values()]
    .filter((p) => utcDate(p.pool_created_at) === launchDate)
    .sort((a, b) => (b.reserve_usd || 0) - (a.reserve_usd || 0));
}

/**
 * Activity survival for one cohort at day T (Keisha §5.4, Citra §8.4 Jalur 2).
 * sampled: pools from the cohort (reserve desc, capped at `limit`).
 * checked: pools with a usable OHLCV candle on the target date.
 * active:  checked pools with volume > 0 on the target date.
 * missing: no candle on the target date even with include_empty_intervals
 *          — counted separately, NEVER as inactive.
 */
export async function computeActivitySurvival(cohortDate, tDays = 7, limit = 15) {
  // Defense in depth (S3): the route validates the date format, but this
  // function also refuses garbage input instead of throwing in addDays().
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cohortDate || '')) {
    return {
      cohort_date: cohortDate,
      t_days: tDays,
      measurable: false,
      reliable: false,
      reason: 'invalid cohort date — expected YYYY-MM-DD',
      generated_at: new Date().toISOString(),
    };
  }
  const file = `activity-${cohortDate}-t${tDays}.json`;
  const cached = readPersisted(file, 24 * 3600 * 1000);
  if (cached) {
    // Backfill `reliable` for results persisted before the Tahap 3 fix
    // (F-C6f): the field is derived from `checked`, which is stored.
    const reliable = cached.reliable ?? (typeof cached.checked === 'number' ? cached.checked >= 5 : false);
    return { ...cached, reliable, served_from: 'persisted' };
  }
  const targetDate = addDays(cohortDate, tDays);
  const today = todayStr();
  if (targetDate > today) {
    return {
      cohort_date: cohortDate,
      t_days: tDays,
      target_date: targetDate,
      measurable: false,
      reliable: false,
      earliest_date: targetDate,
      reason: `day ${tDays} of cohort ${cohortDate} falls on ${targetDate} — not yet reached`,
      generated_at: new Date().toISOString(),
    };
  }
  const { pools } = loadRegistry();
  const cohort = [...pools.values()]
    .filter((p) => utcDate(p.pool_created_at) === cohortDate)
    .sort((a, b) => (b.reserve_usd || 0) - (a.reserve_usd || 0));
  const sample = cohort.slice(0, limit);
  const firstSnapshotDate = listSnapshots()[0]?.date || null;
  const cohortType =
    firstSnapshotDate && cohortDate >= firstSnapshotDate ? 'prospective' : 'discovered';
  let checked = 0;
  let active = 0;
  let missing = 0;
  const rows = [];
  for (const p of sample) {
    const r = await getOhlcv(p.address, 'day', {
      aggregate: 1,
      limit: 40,
      include_empty_intervals: true,
    });
    if (!r.ok) {
      missing++;
      rows.push({ address: p.address, name: p.name, data: false, error: r.error });
      continue;
    }
    const candles = (r.data || []).slice().sort((a, b) => a.timestamp - b.timestamp);
    const candle = candles.find((c) => {
      const d = new Date(c.timestamp * 1000).toISOString().slice(0, 10);
      return d === targetDate;
    });
    if (!candle) {
      missing++;
      rows.push({ address: p.address, name: p.name, data: false, reason: 'no candle on target date' });
      continue;
    }
    checked++;
    const isActive = candle.volume_usd > 0;
    if (isActive) active++;
    rows.push({
      address: p.address,
      name: p.name,
      data: true,
      volume_on_target_day_usd: candle.volume_usd,
      active: isActive,
    });
  }
  const result = {
    cohort_date: cohortDate,
    t_days: tDays,
    target_date: targetDate,
    cohort_type: cohortType,
    cohort_completeness:
      cohortType === 'prospective'
        ? 'complete — prospective cohort (tracked since the first snapshot)'
        : 'partial — discovered cohort (incomplete denominator); figures are an upper bound',
    measurable: true,
    // A rate from fewer than 5 checked pools is not a finding (F-C6f):
    // consumers must check `reliable` before quoting the rate.
    reliable: checked >= 5,
    cohort_size: cohort.length,
    sampled: sample.length,
    checked,
    active,
    missing,
    rate: checked > 0 ? active / checked : null,
    sample: rows,
    method:
      'Daily OHLCV (aggregate=1, include_empty_intervals=true): volume on day T > 0 = active. Sample = cohort pools sorted by largest reserve.',
    limitation:
      'Activity survival is NOT liquidity survival: volume on day T does not prove reserve is still there. Sample, not census.',
    generated_at: new Date().toISOString(),
  };
  persist(file, result);
  return result;
}

/** Most recent cohort (with >= minMembers) whose day-7 target date is measurable. */
export function bestActivityCohort(minMembers = 5, tDays = 7) {
  const { pools } = loadRegistry();
  const byDate = new Map();
  for (const p of pools.values()) {
    const d = utcDate(p.pool_created_at);
    if (!d) continue;
    byDate.set(d, (byDate.get(d) || 0) + 1);
  }
  const today = todayStr();
  return [...byDate.entries()]
    .filter(([d, n]) => n >= minMembers && addDays(d, tDays) <= today)
    .sort(([a], [b]) => (a < b ? 1 : -1))[0]?.[0] || null;
}

/**
 * Dormant watch (M8/M8b): top pools by reserve, last 7 daily volumes.
 * Sample mixes the largest pools overall with the largest RECENT pools
 * (launched <= 30 days ago) — a watchlist of only old giants would never
 * catch a fresh launch going quiet. Returns streak of trailing zero-volume
 * days + volume vs 7-day median.
 */
export async function computeDormantWatch(limit = 10) {
  const file = 'dormant.json';
  const cached = readPersisted(file, 6 * 3600 * 1000);
  if (cached) return { ...cached, served_from: 'persisted' };
  const { pools } = loadRegistry();
  const all = [...pools.values()].filter((p) => Number.isFinite(p.reserve_usd));
  const byReserve = [...all].sort((a, b) => b.reserve_usd - a.reserve_usd);
  const today = todayStr();
  const recent = all
    .filter((p) => {
      const d = utcDate(p.pool_created_at);
      return d && (new Date(`${today}T00:00:00Z`) - new Date(`${d}T00:00:00Z`)) / 86400000 <= 30;
    })
    .sort((a, b) => b.reserve_usd - a.reserve_usd);
  const half = Math.ceil(limit / 2);
  const picked = new Map();
  for (const p of byReserve.slice(0, half)) picked.set(p.address, p);
  for (const p of recent.slice(0, limit - picked.size)) picked.set(p.address, p);
  const top = [...picked.values()];
  const rows = [];
  for (const p of top) {
    const r = await getOhlcv(p.address, 'day', {
      aggregate: 1,
      limit: 8,
      include_empty_intervals: true,
    });
    if (!r.ok) {
      rows.push({ address: p.address, name: p.name, reserve_usd: p.reserve_usd, data: false, error: r.error });
      continue;
    }
    const candles = (r.data || []).slice().sort((a, b) => a.timestamp - b.timestamp);
    const volumes = candles.map((c) => c.volume_usd);
    const vs = volumeVsBaseline(volumes);
    const streak = inactivityStreak(volumes);
    rows.push({
      address: p.address,
      name: p.name,
      reserve_usd: p.reserve_usd,
      data: true,
      daily_volumes_usd: volumes,
      volume_class: vs.cls,
      baseline_volume_usd: vs.baseline,
      today_volume_usd: vs.today,
      streak_days: streak.streak,
      streak_label: streak.label,
    });
  }
  const result = {
    checked: rows.filter((r) => r.data).length,
    pools: rows,
    sample_note: 'Mixed sample: largest pools by reserve + largest pools launched <= 30 days ago.',
    method: 'M8/M8b: daily OHLCV, 8 candles (include_empty_intervals=true); baseline = 7-day median; streak = consecutive zero-volume days.',
    limitation: 'Dormant = no trading, not "dead": reserve may still be there. Check reserve + snapshots before concluding.',
    generated_at: new Date().toISOString(),
  };
  persist(file, result);
  return result;
}
