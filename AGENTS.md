# kha-ching (SignalX)

Algorithmic trading toolkit for systematic intraday trading on Indian stock markets via Zerodha's Kite Connect API.

## Agent rules

- Use `pnpm`, not `npm`.
- New code is TypeScript. Types live in `types/`.
- Do not place live broker orders. Development must run with `MOCK_ORDERS=true`.
- Market timezone is `Asia/Kolkata`. Do not change trading-time logic to UTC.
- Do not commit `.env` or broker credentials.

## Tech Stack

- **Framework:** Next.js 16 (App + API routes), React 18, Material-UI 5
- **Language:** TypeScript 5 (mixed JS/TS codebase)
- **Database:** PostgreSQL via Drizzle ORM (`lib/drizzle.ts`, `lib/schema.ts`)
- **Queue:** BullMQ 5 with IORedis (`lib/queue.ts`, `lib/queue-processor/`)
- **Broker:** Zerodha Kite Connect (`lib/kiteUtils.ts`, `lib/broker.js`)
- **Auth:** next-iron-session (encrypted cookies)
- **Observability:** Application logs are written to stdout/stderr for Alloy collection
- **Server:** Express (`server.js`) with Bull Board at `/queues`
- **Package manager:** pnpm 10 (use `pnpm`, not `npm`)

## Commands

```bash
pnpm dev           # Dev server
pnpm build         # Production build
pnpm start         # Production server (sets TZ=Asia/Kolkata, runs bootup health check)
pnpm lint          # Biome linter
pnpm format        # Biome formatter
pnpm test          # All tests (Jest)
pnpm unit-test     # Unit tests only
pnpm int-test      # Integration tests only
pnpm drizzle:generate  # Generate DB migrations
pnpm drizzle:push      # Apply migrations to DB
```

## Architecture

### Queue-Driven Trading

Trade execution is fully decoupled via BullMQ queues defined in `lib/queue.ts`:

- **tradingQueue** — Entry order placement (`lib/queue-processor/tradingQueue.ts`)
- **exitTradingQueue** — Exit order handling (`lib/queue-processor/exitTradingQueue.ts`)
- **ancillaryQueue** — Orderbook sync and housekeeping (`lib/queue-processor/ancillaryQueue.ts`)
- **targetPnLQueue** — Profit target logic (`lib/queue-processor/targetPnLQueue.ts`)
- **squareOffQueue** — Forced position closure (`lib/queue-processor/squareOffQueue.js`)
- **chaseQueue** — Subscribe & Chase EMA, entry, trailing SL, and rollover (`lib/queue-processor/chaseQueue.ts`)

### Database Schema (`lib/schema.ts`)

Main tables managed by Drizzle ORM:
- `tradePlans` — User-defined trade strategies and parameters
- `jobExecutions` — BullMQ job lifecycle tracking (plan reference FK)
- `accesstoken` — Zerodha session tokens
- `chase_status` — Open Subscribe & Chase position (side, symbol, stoploss, entry)
- `chase_log` — Chase fills
- `ema` — Hourly 40-EMA snapshots used by Chase

Query helpers live in `lib/drizzleDbUtils.ts`.

### Trading Strategies

- `atmStraddle.ts` (`lib/strategies/`) — ATM straddle (simultaneous PE + CE). Resolves strikes, places orders, and schedules exit jobs.
- `strangle.ts` (`lib/strategies/`) — Strangle (offset strikes). Resolves strikes, places orders, and schedules exit jobs.
- **Subscribe & Chase** (`STRATEGIES.SUBSCRIBE_CHASE`) — Nifty futures trend strategy. Not under `lib/strategies/`. Signal logic is in `lib/chaseSignal.ts`; the BullMQ worker is `lib/queue-processor/chaseQueue.ts`. It recomputes the 40-period EMA on hourly candles, enters when price crosses that EMA, trails the stop-loss, and rolls the futures contract. Entry, exit, and SL updates are posted to Slack. Orders use the `chase` tag.

### Exit Strategies (`lib/exit-strategies/`)

- `autoSquareOff.ts` — Time-based and PnL-based forced exit
- `individualLegExitOrders.ts` — Per-leg stop-loss and target orders

### Key Utilities

- `lib/utils.ts` — Option expiry calculation, strike selection, order placement wrappers
- `lib/constants.ts` — Instrument names, strategy enums, error strings
- `lib/kiteUtils.ts` — Kite Connect SDK wrapper with memoized instrument fetch (5–9 hrs)
- `lib/browserUtils.ts` — Frontend scheduling helpers, time conversion

## Environment Variables

Copy `.env.example` to `.env`. Required vars:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis endpoint |
| `KITE_API_KEY` / `KITE_API_SECRET` | Zerodha broker credentials |
| `SECRET_COOKIE_PASSWORD` | Session encryption (min 32 chars) |
| `TZ` | Must be `Asia/Kolkata` |
| `MOCK_ORDERS` | Set `true` to simulate orders without placing them |

## Docker

Production deployment uses multi-stage Docker build:

```bash
docker compose up          # Full local stack (Postgres, Redis, app)
docker compose up app      # App only (expects external Postgres/Redis)
```

Services in `docker-compose.yml`:
- `postgres:16-alpine` on port 5432
- `redis:7-alpine` on port 6379
- `app` (dev profile via `COMPOSE_PROFILES=local`)

Health check endpoint: `GET /api/health`

## Testing

```bash
pnpm test           # All suites
pnpm unit-test      # Faster, unit only (--detectOpenHandles)
pnpm int-test       # Integration (needs running DB/Redis)
```

Test setup: `__tests__/setupEnv.ts`. Coverage collected from `pages/**` and `lib/**`.

## Code Style

- **Linter/Formatter:** Biome (not ESLint/Prettier) — configured in `biome.json`
- Line width: 100, indent: 2 spaces, trailing commas: ES5
- Pre-commit hook runs `biome check --staged --apply` via Husky
- Mixed JS/TS — new code should be TypeScript; types in `types/`

## Important Domain Notes

- Option strategies trade Nifty, BankNifty, and FinNifty. Subscribe & Chase trades Nifty futures only.
- Market timezone is `Asia/Kolkata` (IST) — always set `TZ` env var
- `MOCK_ORDERS=true` must be set in development to avoid real order placement
- Zerodha access tokens are stored in the `accesstoken` DB table and in encrypted session cookies
- Instruments list is cached aggressively (5–9 hours) via memoized Kite API calls

## File Map

```
lib/
  schema.ts          # Drizzle ORM table definitions
  drizzle.ts         # DB connection pool
  drizzleDbUtils.ts  # Query helpers (Drizzle ORM wrappers)
  queue.ts           # BullMQ queue instances
  queue-processor/   # Job handlers per queue
  strategies/        # ATM straddle and strangle entry logic
  chaseSignal.ts     # Subscribe & Chase signal generation
  exit-strategies/   # Exit/stop-loss logic
  watchers/          # Continuous order watchers (SLM, SLL)
  kiteUtils.ts       # Kite Connect wrapper
  utils.ts           # Core trading utilities
  constants.ts       # Enums, instrument names, error strings
pages/
  api/               # ~20 Next.js API routes
  dashboard.js       # Trading dashboard
  plan.tsx           # Plan creation/management
components/
  trades/            # Per-strategy form + display components
  lib/               # Shared UI components
types/
  trade.ts           # SUPPORTED_TRADE_CONFIG — core trade type
  plans.ts           # Trade plan shapes
  kite.ts            # Kite API response types
```
