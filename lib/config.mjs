// Configuration — no secrets here. Optional COINGECKO_API_KEY comes from .env
// (see .env.example) or from the process environment (which takes precedence,
// so a host like Render can set PORT/HOST without a .env file).
// GeckoTerminal is keyless; CoinGecko runs with the free
// Demo key when configured (25/min self-cap), keyless (10/min) otherwise.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env parser (no dependency). Lines: KEY=value, # comments ignored.
export function loadEnv() {
  const env = {};
  const path = join(ROOT, '.env');
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

// Process env takes precedence over .env (host platforms set PORT/HOST as
// process env vars; .env remains the local fallback). Defaults unchanged.
const env = { ...loadEnv(), ...process.env };

export const config = {
  port: Number(env.PORT || 3000),
  // Bind localhost by default (S1, Safira Tahap 3): the server has no auth
  // and shares the Demo-key quota, so it must not listen on all interfaces
  // unless the operator explicitly opts in with HOST=0.0.0.0.
  host: env.HOST || '127.0.0.1',
  coingeckoApiKey: env.COINGECKO_API_KEY || '',
  // GeckoTerminal public API: documented 30 calls/min, free, no key.
  // We cap ourselves at 20/min: during verification a 429 was observed
  // after parallel curl batches (burst), so the self-cap is deliberately
  // below the documented limit and gtFetch retries 429s with backoff.
  gtRatePerMin: 20,
  // CoinGecko public API keyless: documented ~5-15 calls/min.
  // Conservative self-cap: 10/min keyless, 25/min with a free Demo key.
  cgRatePerMin: env.COINGECKO_API_KEY ? 25 : 10,
  // Cache TTLs (seconds). Upstream data changes slowly; these keep us
  // far below the rate limits while the dashboard stays fresh.
  ttl: {
    price: 60,
    markets: 300,
    poolsList: 120,
    poolDetail: 120,
    ohlcv: 300,
    dexes: 3600,
    search: 300,
  },
  gtBase: 'https://api.geckoterminal.com/api/v2',
  cgBase: 'https://api.coingecko.com/api/v3',
  network: 'solana',
  dataDir: join(ROOT, 'data', 'snapshots'),
};
