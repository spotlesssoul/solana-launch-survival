// In-memory TTL cache + dated JSON snapshot store.
//
// Why snapshots exist: no free API returns HISTORICAL liquidity/reserve.
// GeckoTerminal gives only the CURRENT reserve_in_usd (snapshot) plus
// OHLCV price/volume history. A 7/30-day liquidity-survival metric can
// therefore only be computed from snapshots THIS app records over time.
// Every pool-list fetch writes one dated snapshot file:
//   data/snapshots/YYYY-MM-DD.json  { fetched_at, pools: [{address, name,
//   dex_id, pool_created_at, reserve_in_usd, volume_usd_h24, fdv_usd, ...}] }
// Later runs read back earlier snapshots to measure survival. Snapshots are
// local data files, never committed (see .gitignore).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';

const mem = new Map(); // key -> { expiresAt, value }

export function cacheGet(key) {
  const hit = mem.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    mem.delete(key);
    return null;
  }
  return hit.value;
}

export function cacheSet(key, value, ttlSeconds) {
  mem.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

export function cacheStats() {
  // Only the entry count — the key list (upstream URL strings) has no
  // diagnostic value for a judge and leaks queried pool/token addresses
  // (S6, Safira Tahap 3).
  return { entries: mem.size };
}

// ---- dated snapshots -------------------------------------------------------

function snapshotPath(dateStr) {
  mkdirSync(config.dataDir, { recursive: true });
  return join(config.dataDir, `${dateStr}.json`);
}

export function todayStr(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

/** Append/merge a pool list into today's snapshot (deduped by address). */
export function recordSnapshot(pools) {
  const path = snapshotPath(todayStr());
  let snap = { date: todayStr(), fetched_at: new Date().toISOString(), pools: [] };
  if (existsSync(path)) {
    try {
      snap = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      // Corrupt snapshot: keep the fresh data, do not crash the server.
      snap = { date: todayStr(), fetched_at: new Date().toISOString(), pools: [] };
    }
  }
  const seen = new Map(snap.pools.map((p) => [p.address, p]));
  for (const p of pools) {
    const prev = seen.get(p.address) || {};
    // Keep the earliest first_seen_at; update the latest observed values.
    seen.set(p.address, {
      ...prev,
      ...p,
      first_seen_at: prev.first_seen_at || p.observed_at || new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
    });
  }
  snap.pools = [...seen.values()];
  snap.fetched_at = new Date().toISOString();
  writeFileSync(path, JSON.stringify(snap, null, 2));
  return { date: snap.date, pools: snap.pools.length, path };
}

/** List available snapshot dates + pool counts (for the survival analysis). */
export function listSnapshots() {
  if (!existsSync(config.dataDir)) return [];
  return readdirSync(config.dataDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      try {
        const snap = JSON.parse(readFileSync(join(config.dataDir, f), 'utf8'));
        return { date: snap.date, pools: snap.pools.length, fetched_at: snap.fetched_at };
      } catch {
        return { date: f.replace('.json', ''), pools: null, fetched_at: null };
      }
    });
}

/** Read one dated snapshot (or null). The date is validated (S9) so a
 *  bad value can never reach the filesystem path. */
export function readSnapshot(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
  const path = snapshotPath(dateStr);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}
