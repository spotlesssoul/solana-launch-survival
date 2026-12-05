# Solana Launch Survival & Liquidity Intelligence

Analytics dashboard for the Superteam Earn **Long Tail — Analytics, Data & Media**
track: which Solana launches keep their liquidity — and which fade?

Built with free public APIs only (CoinGecko with a free Demo key +
keyless GeckoTerminal). No wallet, no transactions, no paid services,
no mock data.

New project built during the hackathon, 5–15 Dec 2026.

## Run

Requires **Node.js ≥ 18** (tested on v24.22.1).

```bash
cp .env.example .env   # optional — only if you have a free CoinGecko Demo key
npm install            # installs chart.js locally; a postinstall script
                       # copies it into public/vendor/ (no CDN)
npm run collect        # FIRST RUN: collect today's snapshot — a fresh clone
                       # has no snapshot (data/snapshots/*.json is gitignored)
npm start              # serves http://localhost:3000
```

Open http://localhost:3000. The dashboard shows real data on first load:
market overview, liquidity prevalence by token age, tier distribution, cohort
comparison, generated insights, new-launch watch, token + pool explorers.

Daily snapshot collection (the survival data pipeline):

```bash
npm run collect        # node scripts/collect-snapshot.mjs
```

Runs daily at ~12:00 WIB via cron (`long-tail-snapshot-daily`). Do not rename
or move this command — the cron depends on it.

## Screenshots

![Dashboard overview — market overview, liquidity prevalence by token age](screenshots/shot-1-overview.png)
![Cohort comparison — prevalence by launch venue and age band, with 95% CIs](screenshots/shot-2-cohorts.png)
![Insights — generated insights with data, method, and limitations](screenshots/shot-3-insights.png)
![Token and pool explorer — pool detail with tier, turnover, and 30-day chart](screenshots/shot-4-explorer.png)

## How CoinGecko API is Used

CoinGecko's public API is used for **market context and discovery** — never
for pool-level liquidity, which CoinGecko does not provide:

| Endpoint | Use in this app |
|---|---|
| `GET /simple/price?ids=solana,bitcoin` | SOL + BTC price, 24h change, market cap (dashboard header, market overview). |
| `GET /coins/solana` | SOL market data (market cap, volume, 24h change). |
| `GET /search?query=...` | Coin search — used because GeckoTerminal `/search` returns 404 (verified). Search finds CoinGecko-listed coins, not pool addresses. |

- **Free CoinGecko Demo key** (`.env`, `COINGECKO_API_KEY`) — self-cap
  25 calls/min. Without a key the app still runs keyless at a 10/min
  self-cap (documented ~5–15/min). The key is never committed and never logged.
- CoinGecko data is labelled with its fetch time wherever shown.
- **What CoinGecko is NOT used for:** pool reserves, pool survival, OHLCV —
  those come from GeckoTerminal (below). CoinGecko has no endpoint for
  historical pool liquidity.

## How Solana is Used

All on-chain Solana data comes from **GeckoTerminal's public API**
(`api.geckoterminal.com/api/v2/networks/solana/...`), which indexes Solana
DEXs. The app reads Solana data in four ways:

| Endpoint | Use in this app |
|---|---|
| `GET /new_pools` (pages 1–3) | Daily launch cohort — the population whose survival is tracked. Recorded into the dated snapshot. |
| `GET /dexes` | DEX registry — the launchpad list (`LAUNCHPAD_DEXES` in `lib/analysis.mjs`, 19 IDs) was verified against this endpoint live on 6 Dec 2026. |
| `GET /trending_pools`, `GET /pools?sort=...`, `GET /dexes/{dex}/pools` | Trending / top pools per DEX, launchpad breakdown. Only two `sort` values are accepted upstream: `h24_volume_usd_desc` and `h24_tx_count_desc` (verified live 6 Dec 2026; every other candidate returns 400). |
| `GET /pools/{address}`, `GET /pools/multi/{a,b,...}` (≤30/call), `GET /tokens/{address}`, `GET /tokens/{address}/pools` | Pool + token detail (reserve, volume, transactions, launchpad details). `pools/multi` is the re-observation workhorse: it also returns `launchpad_details`, which list endpoints omit. |
| `GET /pools/{address}/info` | Token info (categories, GeckoTerminal score, holders, honeypot flag, developer) — rendered in the pool detail view. |
| `GET /pools/{address}/ohlcv/day` | Price + volume history only (no reserve). Used for activity survival (I4), volume baseline / spike / collapse (M8), inactivity streak (M8b), and the 30-day price/volume charts. `include_empty_intervals=true` is passed so zero-trade days appear as explicit zero-volume candles. |

- **Keyless** (self-cap 20 calls/min, documented 30/min; 429s retried with backoff).
- **Solana is read-only here.** The app never sends a transaction, never
  connects a wallet, never signs anything. It only reads public DEX data.
- **Token vs pool:** the primary unit of analysis is the **token** (pools
  aggregated by base token mint); the pool is the detail unit. A token's
  launch time is its earliest `pool_created_at` in the recorded data.
- **Launchpads:** a pool's launchpad is its DEX (`dex_id`) — but only for
  the 19 verified launchpad DEXes (`LAUNCHPAD_DEXES` in `lib/analysis.mjs`,
  checked against `GET /dexes` live 6 Dec 2026) — plus `launchpad_details`
  (graduation %, completed, migrated destination pool). Any other DEX
  (raydium, orca, pumpswap, …) is a trading venue, not a launchpad.

## How it works (architecture)

```
public/                 dashboard (vanilla JS + vendored Chart.js, no CDN)
server.mjs              Node built-in http server; proxies all upstream calls
package.json            scripts (collect/start/test), engines (Node >= 18),
                        postinstall (vendors chart.js into public/vendor/)
.env.example            template for the optional CoinGecko Demo key + PORT
.gitignore              node_modules, .env, data/snapshots/*.json,
                        data/activity/*.json
lib/
  config.mjs            .env loader, rate caps, TTLs (no secrets in code)
  ratelimit.mjs         token-bucket queue (GT 20/min, CG 10/25/min)
  cache.mjs             in-memory TTL cache + dated JSON snapshot store
  geckoterminal.mjs     GeckoTerminal client (pools, tokens, OHLCV, pools/multi)
  coingecko.mjs         CoinGecko client (prices, coin data, search)
  metrics.mjs           PURE metric functions M1–M10 (unit-tested)
  analysis.mjs          snapshot store -> token aggregation -> cohorts ->
                        prevalence, tiers, graduation, trends, survival
  insights.mjs          insight templates I1–I7 (conclusion + data + period
                        + method + source + limitation)
  activity.mjs          OHLCV-based I4 + I6 (persisted to data/activity/)
scripts/
  collect-snapshot.mjs  daily collector (new pools + trending + enrichment
                        + re-observation via pools/multi)
  vendor-chart.mjs      copies chart.js from node_modules to public/vendor/
data/
  snapshots/YYYY-MM-DD.json   dated pool snapshots (gitignored)
  activity/*.json             persisted OHLCV results (24h / 6h freshness,
                              gitignored)
test/
  metrics.test.mjs      unit tests (node:test, no network)
  integration.mjs       end-to-end checks vs live server + real data
```

The browser never calls CoinGecko/GeckoTerminal directly: `server.mjs`
proxies everything, so the dashboard runs on the free CoinGecko Demo key +
keyless GeckoTerminal and stays far under the free rate limits. The server
binds `127.0.0.1` by default (set `HOST=0.0.0.0` in `.env` only if you need
a public demo — it has no auth).

## Metrics (M1–M10)

All formulas in `lib/metrics.mjs`, defined in `KEISHA-METRICS.md`:

- **M1 Liquidity tiers** — T0 < $100 · T1 $100–999 · T2 $1,000–9,999 ·
  T3 $10,000–99,999 · T4 ≥ $100,000. A *null* reserve is *missing data*
  (excluded from denominators, never counted as failed); a *reported*
  reserve of 0 (or negative) is a known value — it fails the tier test
  (T0). The same rule governs the alive test (M2).
- **M2 Liquidity prevalence** — share of tokens aged ≥ d days that are alive
  today. Labelled **"Current liquidity prevalence"**, never "survival
  rate" (cross-sectional, not longitudinal). Wilson 95% CI; rate not
  reported when n < 20; right-censored tokens (too young) and missing data
  are excluded and counted, never treated as failed.
- **M3 Liquidity trend** — reserve change ≥ ±20% **and** ≥ $500 within
  ≥ 24h (two snapshots).
- **M6 Price vs flow** — reserve move explained by price (same direction,
  < 10pp apart) vs liquidity flow; unclassified without price data.
- **M7 Turnover** — volume h24 / reserve; bands dormant < 0.05, normal
  0.05–1, hot 1–5, extreme ≥ 5. Not computed when reserve < $100.
- **M8 Volume baseline** — today's volume vs median of the last 7 daily
  volumes (needs ≥ 4 days): spike > 3× baseline and ≥ $1,000; collapse
  < 0.1× baseline. The collapse test only fires when the baseline itself
  is ≥ $1,000 — a tiny baseline collapsing to zero is noise, not a signal.
- **M8b Inactivity streak** — consecutive trailing zero-volume days.
- **M9 Signals** — per-pool summary of M7/M8/M8b.
- **M10 Cohort comparison** — per DEX × age band; two rates differ only
  when their 95% CIs do not overlap.

Thresholds: τ₁ = $1,000 (real liquidity), τ₂ = $10,000 (healthy). A token
is **alive** when total reserve ≥ τ **and** ≥ 1 pool has volume h24 > 0
**and** trades h24 > 0 (all three must hold).

## Insights (I1–I7)

Every insight carries conclusion + supporting data + period + method +
source + limitation. An insight whose data is not available yet is shown as
**"not yet available"** with its reason — never invented.

- **I1** Liquidity decay curve (prevalence by age band).
- **I2** Cohort comparison (DEX × age band).
- **I3** Liquidity trend (needs ≥ 2 snapshots).
- **I4** Activity survival day-T from OHLCV backfill — **not** liquidity
  survival (volume on day T proves trading, not reserve).
- **I5** Market overview / snapshot health.
- **I6** Dormant watch (3+ days without volume).
- **I7** New-launch watch (pools < 7 days old).

## Data honesty — read this before quoting any number

- **Historical liquidity is NOT available from any free API.** GeckoTerminal
  returns only the *current* reserve plus OHLCV price/volume history. That
  is why this app records **dated snapshots** (`data/snapshots/`):
  7-day liquidity survival is first measurable **12 Dec 2026** and 30-day
  survival first **4 Jan 2027**. Until then both are labelled
  "not yet verified", not shown as numbers.
- **Prevalence ≠ survival.** Age-band figures are today's prevalence among
  *different* tokens, not one cohort followed over time.
- **Discovered cohorts are partial.** Tokens launched before the first
  snapshot (5 Dec 2026) were found via new_pools/trending — their
  denominators are incomplete, so their figures are an **upper bound**.
- **Missing data is never "failed".** Pools/tokens without usable data are
  excluded from denominators and counted separately.
- **OHLCV has no reserve.** Volume spikes/collapses describe trading
  activity, not liquidity.
- **Launchpad data coverage is reported.** `launchpad_details` only exist
  in pool-detail / `pools/multi` responses, not list endpoints; the
  graduation rate states how many launchpad-DEX pools actually have
  launchpad data (58/171 on 5 Dec 2026; completed by daily re-observation).
- **Every price/figure carries its source and fetch time.** Nothing here is
  mock data.

## API reference

| Route | Returns |
|---|---|
| `GET /api/health` | uptime, cache stats, snapshots, rate limits |
| `GET /api/overview` | SOL/BTC prices, new pools, launchpads, trending |
| `GET /api/analysis` | full token-level analysis + snapshot insights (I1,I2,I3,I5,I7) + SOL price |
| `GET /api/cohorts` | daily cohorts + prospective longitudinal survival |
| `GET /api/tokens?sort=reserve\|volume\|turnover\|age&limit=N` | top tokens (token-level aggregation) |
| `GET /api/tokens/:address` | live token data + token-level analysis (pools, trends) |
| `GET /api/activity?date=YYYY-MM-DD&t=7&limit=15` | activity survival for one cohort (OHLCV, persisted 24h) |
| `GET /api/insights/ohlcv` | I4 + I6 (OHLCV-based, persisted 6h; first call ~1 min) |
| `GET /api/pools/trending`, `/api/pools/new?page=N`, `/api/pools/top`, `/api/pools/dex/:dex` | pool lists |
| `GET /api/pools/:address` | pool detail + metrics (tier, turnover, alive, M8, trend) + 30d OHLCV |
| `GET /api/search?q=...` | CoinGecko coin search |
| `GET /api/snapshots`, `GET /api/snapshots/:date` | snapshot inventory / one snapshot |

## Tests

```bash
npm test              # unit tests: node --test test/metrics.test.mjs
npm run test:integration   # end-to-end vs a running server (port 3000)
```

Validation evidence lives in `../TESTS.md` (scenario / expected / actual /
PASS-FAIL-NOT VERIFIED / evidence). No PASS without evidence; no mock data
presented as real data.

## Attribution

Data provided by [CoinGecko](https://www.coingecko.com)

On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com)

Not affiliated with CoinGecko or Superteam.
Built for the Long Tail Analytics track (Superteam Earn × CoinGecko),
submission deadline **15 Dec 2026 23:59 UTC**.
