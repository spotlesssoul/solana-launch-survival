// One-shot daily snapshot collector — run by the daily cron (or manually).
// Records today's dated snapshot (data/snapshots/YYYY-MM-DD.json) so the
// 7/30-day liquidity-survival metrics can be computed from snapshots this
// app records itself (no free API returns historical liquidity).
//
// What it does:
//   1. Fetches new_pools pages 1-3 (the daily cohort) — getNewPools already
//      records each page into today's snapshot.
//   2. Fetches trending pools and records them too.
//   3. Re-observes every pool address seen in earlier snapshots (the tracked
//      cohort) via pools/multi (30 addresses per call, chunked), and records
//      the successfully re-fetched ones, so a cohort does not vanish from
//      the record once it leaves new_pools. Addresses a batch misses get one
//      individual getPool retry. Pools that fail to re-fetch are logged and
//      skipped; their history stays in earlier snapshot files (see
//      CITRA-METHODOLOGY.md §8.7 for the missing-data rules).
//
// Rate limits are handled by the lib modules (GT self-cap 20/min + 429
// retry with backoff). Expected runtime: ~1-2 minutes for ~150 pools
// (batching cut the re-observation loop from ~150 calls to ~5).
// Exit 0 when today's snapshot has pools; exit 1 only when nothing could
// be recorded at all (total failure — the cron must report that).
import { getNewPools, getTrendingPools, getPool, getPoolsMulti } from '../lib/geckoterminal.mjs';
import { recordSnapshot, listSnapshots, readSnapshot, todayStr } from '../lib/cache.mjs';

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function main() {
  const date = todayStr();
  let fresh = 0;
  let reobserved = 0;
  const errors = [];

  // 1. New pools, pages 1-3 (auto-recorded into today's snapshot).
  const freshAddresses = [];
  for (let page = 1; page <= 3; page++) {
    const r = await getNewPools(page);
    if (r.ok) {
      fresh += r.data.length;
      for (const p of r.data) if (p.address) freshAddresses.push(p.address);
      log(`new_pools page ${page}: ${r.data.length} pools`);
    } else {
      errors.push(`new_pools page ${page}: ${r.error}`);
      log(`new_pools page ${page} FAILED: ${r.error}`);
    }
  }

  // 2. Trending pools (recorded explicitly — getTrendingPools doesn't).
  const tr = await getTrendingPools();
  const trendingAddresses = [];
  if (tr.ok) {
    const rec = recordSnapshot(tr.data);
    for (const p of tr.data) if (p.address) trendingAddresses.push(p.address);
    log(`trending: ${tr.data.length} pools (snapshot now ${rec.pools})`);
  } else {
    errors.push(`trending: ${tr.error}`);
    log(`trending FAILED: ${tr.error}`);
  }

  // 2b. Enrich launchpad data. List endpoints (new_pools, trending_pools)
  // do NOT return launchpad_details — but pools/multi does (verified live
  // 5 Dec 2026). One batched call per 30 addresses fills graduation_pct /
  // completed / migrated_pool for today's fresh + trending pools, so the
  // graduation rate is measurable from day 1 instead of day 2.
  const toEnrich = [...new Set([...freshAddresses, ...trendingAddresses])];
  if (toEnrich.length > 0) {
    const enriched = await getPoolsMulti(toEnrich);
    if (enriched.data.length > 0) {
      const rec = recordSnapshot(enriched.data);
      log(`enriched launchpad for ${enriched.data.length}/${toEnrich.length} pools (snapshot now ${rec.pools})`);
    }
    if (enriched.missing.length > 0) {
      errors.push(`enrich launchpad: ${enriched.missing.length} pools not returned by pools/multi`);
    }
  }

  // 3. Re-observe every pool seen in earlier snapshots.
  const seen = new Set();
  for (const s of listSnapshots()) {
    if (s.date === date) continue; // today's file is being built now
    const snap = readSnapshot(s.date);
    if (!snap) continue;
    for (const p of snap.pools || []) if (p.address) seen.add(p.address);
  }
  log(`re-observing ${seen.size} previously seen pools`);
  const refetched = [];
  const addresses = [...seen];
  const batch = await getPoolsMulti(addresses);
  refetched.push(...batch.data);
  reobserved = batch.data.length;
  log(`pools/multi: ${batch.data.length}/${addresses.length} returned, ${batch.missing.length} missing`);
  // One individual retry per address the batch missed (transient chunk
  // failures only — a second miss is logged and left for the next day).
  for (const address of batch.missing) {
    const r = await getPool(address);
    if (r.ok && r.data) {
      refetched.push(r.data);
      reobserved++;
    } else {
      errors.push(`re-observe ${address}: ${r.error || 'no data'}`);
    }
  }
  if (refetched.length > 0) {
    const rec = recordSnapshot(refetched);
    log(`re-observed ${reobserved} pools recorded (snapshot now ${rec.pools})`);
  }

  const snap = readSnapshot(date);
  const total = snap ? snap.pools.length : 0;
  const summary = { date, fresh, reobserved, total_in_snapshot: total, errors: errors.length, error_list: errors.slice(0, 10) };
  log('SUMMARY ' + JSON.stringify(summary));
  if (total === 0) {
    console.error('FATAL: no pools recorded in today\'s snapshot');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('collector crashed:', err);
  process.exit(1);
});
