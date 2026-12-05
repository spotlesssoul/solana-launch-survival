// CoinGecko public API (api.coingecko.com/api/v3) — keyless, free.
// Documented keyless limit ~5-15 calls/min; free Demo key raises it to
// 25/min. We self-cap at config.cgRatePerMin (10 keyless, 25 with Demo key).
// Verified endpoints (5 Dec 2026, live from this VM — see KIRANI-TECHNICAL.md):
//   /simple/price, /coins/{id}, /search
// NOT available keyless: /onchain/* (401 — needs a key; GeckoTerminal
// covers the same on-chain data, so this is not a blocker).
// NOTE: /coins/markets and /coins/{id}/market_chart were removed in Tahap 3
// (dead code — exported with no callers; Alya I1). Re-add them if a feature
// needs them.
import { config } from './config.mjs';
import { createLimiter } from './ratelimit.mjs';
import { cacheGet, cacheSet } from './cache.mjs';

const limiter = createLimiter(config.cgRatePerMin, 'coingecko');

function cgHeaders() {
  const h = { accept: 'application/json' };
  if (config.coingeckoApiKey) h['x-cg-demo-api-key'] = config.coingeckoApiKey;
  return h;
}

async function cgFetch(path, { ttl = 0 } = {}) {
  const key = `cg:${path}`;
  if (ttl > 0) {
    const hit = cacheGet(key);
    if (hit) return { ok: true, data: hit, cached: true };
  }
  let res;
  // Same 429 retry policy as GeckoTerminal (see lib/geckoterminal.mjs).
  const backoffs = [10000, 25000];
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      res = await limiter.schedule(async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);
        try {
          return await fetch(`${config.cgBase}${path}`, { headers: cgHeaders(), signal: ctrl.signal });
        } finally {
          clearTimeout(t);
        }
      });
    } catch (err) {
      return { ok: false, error: `network/timeout: ${err.message}` };
    }
    if (res.status !== 429) break;
    if (attempt === backoffs.length) {
      return { ok: false, error: 'rate limited (429) after retries — back off and retry later' };
    }
    await new Promise((r) => setTimeout(r, backoffs[attempt]));
  }
  if (res.status === 401) return { ok: false, error: 'unauthorized (401) — endpoint needs an API key' };
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, error: 'invalid JSON from upstream' };
  }
  if (ttl > 0) cacheSet(key, json, ttl);
  return { ok: true, data: json, cached: false };
}

export async function getSimplePrices(ids = ['solana', 'bitcoin']) {
  const q = new URLSearchParams({
    ids: ids.join(','),
    vs_currencies: 'usd',
    include_24hr_change: 'true',
    include_market_cap: 'true',
  });
  const r = await cgFetch(`/simple/price?${q}`, { ttl: config.ttl.price });
  if (!r.ok) return r;
  const out = {};
  for (const [id, v] of Object.entries(r.data)) {
    out[id] = {
      price_usd: v.usd ?? null,
      change_24h_pct: v.usd_24h_change ?? null,
      market_cap_usd: v.usd_market_cap ?? null,
    };
  }
  return { ok: true, data: out, cached: r.cached };
}

export async function getCoin(coinId) {
  const q = new URLSearchParams({
    localization: 'false',
    tickers: 'false',
    market_data: 'true',
    community_data: 'false',
    developer_data: 'false',
    sparkline: 'false',
  });
  const r = await cgFetch(`/coins/${encodeURIComponent(coinId)}?${q}`, { ttl: config.ttl.markets });
  if (!r.ok) return r;
  const md = r.data.market_data || {};
  return {
    ok: true,
    data: {
      id: r.data.id,
      symbol: r.data.symbol,
      name: r.data.name,
      price_usd: md.current_price?.usd ?? null,
      market_cap_usd: md.market_cap?.usd ?? null,
      volume_24h_usd: md.total_volume?.usd ?? null,
      change_24h_pct: md.price_change_percentage_24h ?? null,
      change_7d_pct: md.price_change_percentage_7d ?? null,
      change_30d_pct: md.price_change_percentage_30d ?? null,
      // NOTE: for the native SOL coin, `platforms` has no 'solana' key —
      // asset_platform_id is NOT the same as the GeckoTerminal network id.
      platforms: Object.keys(r.data.platforms || {}),
    },
    cached: r.cached,
  };
}

/** CoinGecko search — the working substitute for GeckoTerminal /search (404). */
export async function searchCoins(query) {
  const q = new URLSearchParams({ query });
  const r = await cgFetch(`/search?${q}`, { ttl: config.ttl.search });
  if (!r.ok) return r;
  return {
    ok: true,
    data: (r.data.coins || []).slice(0, 10).map((c) => ({
      id: c.id,
      symbol: c.symbol,
      name: c.name,
      market_cap_rank: c.market_cap_rank ?? null,
      thumb: c.thumb || null,
    })),
    cached: r.cached,
  };
}
