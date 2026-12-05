// Unit tests for lib/metrics.mjs — node:test, no network, no mocks.
// Run: node --test test/metrics.test.mjs   (from app/)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  liquidityTier, wilsonCI, prevalence, ratesDiffer, median, quartiles,
  liquidityTrend, decomposeTrend, turnover, volumeVsBaseline, inactivityStreak,
  poolAlive, poolActivity, ageDays, utcDate, TAU1,
} from '../lib/metrics.mjs';

test('M1 tiers — boundaries from Keisha §2.2', () => {
  assert.equal(liquidityTier(0), 'T0');
  assert.equal(liquidityTier(99.99), 'T0');
  assert.equal(liquidityTier(100), 'T1');
  assert.equal(liquidityTier(999), 'T1');
  assert.equal(liquidityTier(1000), 'T2');
  assert.equal(liquidityTier(9999), 'T2');
  assert.equal(liquidityTier(10000), 'T3');
  assert.equal(liquidityTier(99999), 'T3');
  assert.equal(liquidityTier(100000), 'T4');
  assert.equal(liquidityTier(1000000), 'T4');
  // Missing/invalid data is NOT a tier (Keisha §1.1 / Citra §8.2).
  assert.equal(liquidityTier(null), null);
  assert.equal(liquidityTier(undefined), null);
  assert.equal(liquidityTier(NaN), null);
  assert.equal(liquidityTier(-97.36), null); // negative reserve seen in docs
});

test('M2 Wilson 95% CI — matches Keisha §3.5 reference table', () => {
  const approx = (a, b, tol = 0.015) => Math.abs(a - b) <= tol;
  let ci = wilsonCI(10, 20); // p=0.50, n=20 -> [0.30, 0.70]
  assert.ok(approx(ci.lo, 0.30) && approx(ci.hi, 0.70), `n=20: ${JSON.stringify(ci)}`);
  ci = wilsonCI(15, 30); // p=0.50, n=30 -> [0.33, 0.67]
  assert.ok(approx(ci.lo, 0.33) && approx(ci.hi, 0.67), `n=30: ${JSON.stringify(ci)}`);
  ci = wilsonCI(50, 100); // p=0.50, n=100 -> [0.40, 0.60]
  assert.ok(approx(ci.lo, 0.40) && approx(ci.hi, 0.60), `n=100: ${JSON.stringify(ci)}`);
  ci = wilsonCI(120, 200); // p=0.60, n=200 -> [0.53, 0.67]
  assert.ok(approx(ci.lo, 0.53) && approx(ci.hi, 0.67), `n=200: ${JSON.stringify(ci)}`);
  assert.deepEqual(wilsonCI(0, 0), { lo: null, hi: null });
  // Edges stay inside [0,1].
  ci = wilsonCI(0, 20);
  assert.ok(ci.lo >= 0 && ci.hi <= 1 && ci.lo === 0);
  ci = wilsonCI(20, 20);
  assert.ok(ci.lo >= 0 && ci.hi <= 1 && ci.hi === 1);
});

test('M2 prevalence — right-censoring + missing-data rules (Keisha §3.2; F-C2a: ageDays null = missing)', () => {
  const items = [
    { ageDays: 10, alive: true },
    { ageDays: 10, alive: true },
    { ageDays: 10, alive: false },
    { ageDays: 3, alive: true }, // censored: not yet 7 days old
    { ageDays: 3, alive: false }, // censored, NOT failed
    { ageDays: 12, alive: null }, // missing data: excluded, counted
    // No launch date = UNKNOWN age: missing data, NOT "too young" (F-C2a).
    // (Old rule counted it as censored; the fix counts it as missing.)
    { ageDays: null, alive: true },
  ];
  const r = prevalence(items, 7);
  assert.equal(r.k, 2);
  assert.equal(r.n, 3);
  assert.equal(r.censored, 2);
  assert.equal(r.missing, 2);
  assert.equal(r.unknown_age, 1);
  assert.ok(Math.abs(r.rate - 2 / 3) < 1e-9);
  assert.equal(r.reportable, false); // n=3 < 20: show raw counts only
  // n >= 20 is reportable; 20..29 is low-confidence.
  const big = Array.from({ length: 25 }, (_, i) => ({ ageDays: 10, alive: i < 15 }));
  const r2 = prevalence(big, 7);
  assert.equal(r2.reportable, true);
  assert.equal(r2.lowConfidence, true);
  assert.equal(r2.k, 15);
  assert.equal(r2.n, 25);
});

test('M2 ratesDiffer — only when 95% CIs do not overlap (Keisha §3.5)', () => {
  const a = { ci: { lo: 0.1, hi: 0.3 } };
  const b = { ci: { lo: 0.4, hi: 0.6 } };
  const c = { ci: { lo: 0.25, hi: 0.5 } };
  assert.equal(ratesDiffer(a, b), true);
  assert.equal(ratesDiffer(a, c), false);
  assert.equal(ratesDiffer(a, { ci: { lo: null, hi: null } }), null);
});

test('median / quartiles', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([5, null, 7]), 6);
  const q = quartiles([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(q.median, 4.5);
  assert.ok(q.q1 <= q.median && q.median <= q.q3);
});

test('M3 liquidity trend — ±20% + $500 floor, window >= 24h (Keisha §4)', () => {
  assert.equal(liquidityTrend(1000, 1300, 24).cls, 'stable'); // +30% but +$300 below $500 floor
  assert.equal(liquidityTrend(5000, 6500, 24).cls, 'up'); // +30%, +$1500
  assert.equal(liquidityTrend(5000, 3500, 48).cls, 'down'); // -30%, -$1500
  assert.equal(liquidityTrend(5000, 4500, 24).cls, 'stable'); // -10%
  assert.equal(liquidityTrend(100, 200, 24).cls, 'stable'); // +100% but +$100 < $500 floor
  assert.equal(liquidityTrend(5000, 6500, 12).cls, 'not-available'); // window < 24h
  assert.equal(liquidityTrend(0, 1000, 24).cls, 'not-available'); // R1 <= 0
  assert.equal(liquidityTrend(null, 1000, 24).cls, 'not-available');
});

test('M6 decomposition — price-driven vs flow-driven (Keisha §4.3)', () => {
  // Reserve -50%, price -48%: same direction, diff 2pp -> price-driven.
  let d = decomposeTrend(10000, 5000, -48);
  assert.equal(d.cls, 'price-driven');
  // Reserve -50%, price +5%: opposite directions -> flow-driven.
  d = decomposeTrend(10000, 5000, 5);
  assert.equal(d.cls, 'flow-driven');
  // Reserve -50%, price -10%: same direction but diff 40pp -> flow-driven.
  d = decomposeTrend(10000, 5000, -10);
  assert.equal(d.cls, 'flow-driven');
  // No price data -> unclassified, never infer flow (G6).
  d = decomposeTrend(10000, 5000, null);
  assert.equal(d.cls, 'unclassified');
  assert.equal(d.flowEstimateUsd, null);
  // Flow estimate: dR - R1*dP% = -5000 - 10000*(-0.48) = -200.
  d = decomposeTrend(10000, 5000, -48);
  assert.ok(Math.abs(d.flowEstimateUsd - (-200)) < 1e-6);
  // Zero edges (F8, Keisha Tahap 3): exactly one side zero cannot be
  // explained by price — it is flow. Both sides exactly zero = no move.
  d = decomposeTrend(10000, 5000, 0);
  assert.equal(d.cls, 'flow-driven'); // reserve -50%, price 0%
  d = decomposeTrend(10000, 15000, 0);
  assert.equal(d.cls, 'flow-driven'); // reserve +50%, price 0%
  d = decomposeTrend(10000, 10000, 5);
  assert.equal(d.cls, 'flow-driven'); // reserve 0%, price +5%
  d = decomposeTrend(10000, 10000, 0);
  assert.equal(d.cls, 'price-driven'); // both 0%: no move, same direction
  d = decomposeTrend(0, 1000, 5);
  assert.equal(d.cls, 'unclassified'); // R1 = 0: % change undefined
  d = decomposeTrend(0, 0, 0);
  assert.equal(d.cls, 'unclassified');
});

test('poolActivity — volume > 0 AND trades > 0, ignoring reserve (F4)', () => {
  const ok = { volume_usd: { h24: 100 }, transactions: { h24: { buys: 1, sells: 0 } } };
  assert.equal(poolActivity(ok), true);
  assert.equal(poolActivity({ ...ok, volume_usd: { h24: 0 } }), false); // no volume
  assert.equal(poolActivity({ ...ok, transactions: { h24: { buys: 0, sells: 0 } } }), false); // no trades
  assert.equal(poolActivity({ ...ok, reserve_usd: 0 }), true); // reserve ignored — a 0-reserve pool can still trade
  assert.equal(poolActivity({ ...ok, volume_usd: { h24: null } }), null); // missing volume -> null
  assert.equal(poolActivity({ ...ok, transactions: null }), null); // missing tx data -> null
  assert.equal(poolActivity({}), null);
  assert.equal(poolActivity(null), null);
});

test('M7 turnover — bands + $100 reserve floor (Keisha §5.1)', () => {
  // Real verified example: P=NIS/SOL, reserve $67,603.58, vol h24 $7,550,797.26 -> 111.7x extreme.
  const t = turnover(7550797.26, 67603.58);
  assert.ok(Math.abs(t.ratio - 111.7) < 0.05, `ratio ${t.ratio}`);
  assert.equal(t.band, 'extreme');
  assert.equal(turnover(100, 10000).band, 'dormant'); // 0.01
  assert.equal(turnover(5000, 10000).band, 'normal'); // 0.5
  assert.equal(turnover(20000, 10000).band, 'hot'); // 2
  assert.equal(turnover(1000, 50).ratio, null); // reserve < $100: not computed
  assert.equal(turnover(null, 10000).ratio, null);
});

test('M8 volume vs 7-day median baseline (Keisha §5.2)', () => {
  // Baseline median of [100,110,90,105,95,100] = 100; today 5000 -> spike.
  let r = volumeVsBaseline([100, 110, 90, 105, 95, 100, 5000]);
  assert.equal(r.cls, 'spike');
  assert.equal(r.baseline, 100);
  // Today 5 vs baseline 1000 -> collapse (0.005x < 0.1x, baseline >= $1000).
  r = volumeVsBaseline([1000, 1100, 900, 1050, 950, 1000, 5]);
  assert.equal(r.cls, 'collapse');
  // Normal day.
  r = volumeVsBaseline([100, 110, 90, 105, 95, 100, 120]);
  assert.equal(r.cls, 'normal');
  // < 4 days of history -> baseline unavailable, never zero.
  r = volumeVsBaseline([100, 200, 300]);
  assert.equal(r.cls, 'baseline-unavailable');
  assert.equal(r.baseline, null);
  // Spike needs today >= $1,000: 3x median but tiny absolute -> normal.
  r = volumeVsBaseline([10, 10, 10, 10, 10, 10, 50]);
  assert.equal(r.cls, 'normal');
});

test('M8b inactivity streak (Keisha §5.3)', () => {
  assert.deepEqual(inactivityStreak([10, 5, 3, 2]).streak, 0);
  assert.deepEqual(inactivityStreak([10, 5, 0, 0, 0]).streak, 3);
  assert.deepEqual(inactivityStreak([0, 0, 0, 0]).streak, 4);
  assert.deepEqual(inactivityStreak([0, 5, 0]).streak, 1); // only trailing zeros count
  assert.deepEqual(inactivityStreak([]).streak, 0);
});

test('poolAlive — Citra §8.2: all three conditions, missing data is null (G1)', () => {
  const base = { reserve_usd: 5000, volume_usd: { h24: 100 }, transactions: { h24: { buys: 2, sells: 1 } } };
  assert.deepEqual(poolAlive(base, TAU1), { alive: true, failed: [] });
  assert.equal(poolAlive({ ...base, reserve_usd: 500 }, TAU1).alive, false); // below tau
  assert.equal(poolAlive({ ...base, volume_usd: { h24: 0 } }, TAU1).alive, false); // no volume
  assert.equal(poolAlive({ ...base, transactions: { h24: { buys: 0, sells: 0 } } }, TAU1).alive, false); // no trades
  assert.equal(poolAlive({ ...base, reserve_usd: null }, TAU1).alive, null); // missing -> null, not failed
  assert.equal(poolAlive({ ...base, reserve_usd: -97.36 }, TAU1).alive, false); // invalid reserve
  assert.equal(poolAlive({ ...base, transactions: null }, TAU1).alive, null); // missing tx data
  assert.equal(poolAlive({ ...base, volume_usd: null }, TAU1).alive, null);
});

test('ageDays / utcDate', () => {
  assert.equal(ageDays('2026-12-05', '2026-12-05'), 0);
  assert.equal(ageDays('2026-12-05', '2026-12-12'), 7);
  assert.equal(ageDays('2026-12-05', '2026-12-04'), -1);
  assert.equal(ageDays(null, '2026-12-12'), null);
  assert.equal(ageDays('garbage', '2026-12-12'), null);
  assert.equal(utcDate('2026-12-05T16:41:56Z'), '2026-12-05');
  assert.equal(utcDate(null), null);
});
