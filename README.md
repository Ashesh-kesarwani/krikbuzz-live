# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre: a ball-by-ball live scorecard, over predictions with a leaderboard, moderated fan chat, grounded "Ask the match" answers with proof balls, AI-assisted commentary and innings summaries, PWA install support, and wicket Web Push. It ships with one always-live demo match (`demo`) whose simulator loops forever, bowling one delivery every 2.5 seconds.

**Live link:** _Pending — not deployed yet._ Local verification only is recorded below; nothing is claimed about a production URL until it is actually deployed and checked.

## Features

- **Live match centre** — score hero, run-rate gauge, this-over chips, commentary feed, live match title, connected-fan count, latency, and connection status. The server owns a single simulator delivery loop; the client renders whatever the server publishes.
- **Reconnect replay without gaps or duplicates** — WebSocket clients connect with `since=<lastSeq>`. The server replays missed balls from PostgreSQL, sends a `resumed` event with the authoritative state, then drains buffered live events in order. The client deduplicates by `seq` and shows a dismissible "What you missed" recap.
- **Offline scorecard** — the latest match snapshot is cached in `localStorage`; when the network drops the app shows the saved card and reconnects automatically with backoff.
- **Predictions and leaderboard** — pick the run bucket (`0-5`, `6-10`, `11+`) for the next over. Exact bucket = 10 points, adjacent bucket = 3 points, otherwise 0. One pick per user per over, locked on the server. Leaderboards are available all-time and for the current cycle.
- **Fan chat** — authenticated chat with moderation (blocked terms return HTTP 422) and a rolling rate limit of 5 accepted messages per 10 seconds per user (6th returns HTTP 429 with `Retry-After`). Messages are broadcast over WebSocket.
- **Grounded Ask the match** — deterministic pre-checks refuse predictions/off-topic questions, an optional LLM classifier can only choose from a fixed query schema, and hand-written parameterized SQL computes every fact and proof ball. The LLM may only rephrase SQL facts under a numeric/name guard; otherwise a deterministic answer is returned. Unsupported questions return HTTP 200 with `supported: false` and `queryType: "unsupported"`.
- **AI commentary and innings summaries** — deterministic template commentary and a template summary with 3 highlights are stored and broadcast first. Optional AI upgrades run in the background and are replaced with the template if a guard fails. With no AI key, the app runs on templates/rules only.
- **Guest access** — guests can view the live score and stats without signing in. Predictions, chat, and the Ask screen ask the fan to sign in first.
- **PWA / theme / notifications** — installable manifest, icons and service worker, light/dark theme toggle, in-tab wicket notifications, and optional Web Push wicket notifications for signed-in fans when VAPID keys are configured.
- **Accessibility and mobile layout** — mobile bottom navigation, desktop sidebar, keyboard-focusable controls, reduced-motion support, and touch targets sized for mobile.

## Tech stack

| Layer | Technology |
| --- | --- |
| Monorepo | npm workspaces (`shared`, `server`, `web`) |
| Shared | TypeScript types, T20 scoring invariants, team rosters, prediction bucket rules |
| API | Node.js 22+, Express 5, TypeScript, Zod, `ws`, raw SQL with `pg` |
| Database | PostgreSQL (local Docker or Neon) |
| Realtime fan-out | Redis Pub/Sub via `ioredis` (in-memory fallback when `REDIS_URL` is absent) |
| Auth | JWT bearer tokens (`jsonwebtoken`) + bcrypt password hashing |
| Web Push | `web-push` + browser Service Worker / Push API |
| Web app | React 18, Vite 6, TypeScript, Tailwind CSS 3, Framer Motion |
| Tests | Vitest, Supertest, Testing Library, real PostgreSQL + Redis in server integration tests |
| Production bundle | `tsup` (server), Vite (web) |

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser / installed PWA"]
    UI["React app: Home, Predict, Ask, Stats, Chat"]
    SW["Service Worker (outbox cache + Web Push)"]
    WS["WebSocket client with since=lastSeq"]
    UI --- WS
    UI --- SW
  end

  subgraph Edge["Vercel (static PWA)"]
    Web["web/dist"]
  end

  subgraph API["Fly.io: 2 always-on API Machines"]
    A1["Express 5 + WS hub (instance A)"]
    A2["Express 5 + WS hub (instance B)"]
    Sim["Simulator leader (Postgres advisory lock)"]
    A1 --- Sim
  end

  PG[("PostgreSQL (Neon)")]
  Redis[("Redis Pub/Sub (Upstash)")]
  AI["Optional AI provider (Groq or Gemini)"]
  Push["Browser push services"]

  UI -->|HTTPS REST| A1
  UI -->|WSS /ws| A1
  UI -->|HTTPS REST / WSS| A2
  A1 <--> Redis
  A2 <--> Redis
  A1 --> PG
  A2 --> PG
  A1 -.->|background commentary / summary / Ask phrasing| AI
  A1 -->|wicket Web Push| Push
  Push -.-> SW
  Edge --> UI
```

Request flow for a delivery:

1. One API instance wins the PostgreSQL session advisory lock and runs the simulator ticker.
2. `produceNextBall` locks the match runtime row, applies the delivery, stores the ball, and settles finished-over predictions in one transaction.
3. `publishBallResult` publishes `ball` first, then `predictions_settled` and refreshed leaderboards when an over ends, then a template `summary` when an innings ends.
4. Redis Pub/Sub fans the event to every API instance; each instance's `RealtimeHub` routes it to local `RealtimeSession`s, which deduplicate and deliver in `seq` order.
5. Background AI upgrades (commentary/summary) and wicket Web Push run after the live event and never block the feed.

## Project structure

```text
krikbuzz-live/
├── shared/                  # shared types, teams, T20 scoring rules, tests
├── server/
│   ├── migrations/          # raw SQL schema
│   ├── src/
│   │   ├── modules/         # auth, matches, simulator, predictions, chat, ask, ai, summaries, push
│   │   ├── realtime/        # event bus, hub, per-client session state machine
│   │   ├── db/              # pool, migrate, seed
│   │   └── http/            # error shape and auth middleware
│   └── tests/               # unit, integration, contract and load harness
├── web/
│   ├── public/              # manifest, service worker, icons
│   ├── src/                 # App, components, hooks, API client, live reducer
│   └── tests/               # reducer, API, panels and live-focus integration tests
├── Dockerfile / fly.toml    # API deployment config (not built in this environment)
├── vercel.json              # static web deployment config
├── DEPLOYMENT.md            # step-by-step deployment, accounts, costs, always-on notes
├── LOAD_TEST.md             # local 50-client load harness and measured results
└── WALKTHROUGH.md           # reconnect replay, AI grounding, 100k-fan bottleneck analysis
```

## Local setup

### Prerequisites

- Node.js >= 22 and npm
- PostgreSQL 16 (or use `docker compose up -d`, which starts PostgreSQL on port `5433`)
- Redis 7 (or use `docker compose up -d`, which starts Redis on port `6380`)

### 1. Start local dependencies

```bash
docker compose up -d
```

### 2. Configure environment

Copy `server/.env.example` to `server/.env` and replace the placeholders. `.env` is ignored by git. A minimal local development setup looks like:

```env
NODE_ENV=development
PORT=4000
DATABASE_URL=postgres://krikbuzz:krikbuzz@localhost:5433/krikbuzz
DATABASE_URL_DIRECT=postgres://krikbuzz:krikbuzz@localhost:5433/krikbuzz
REDIS_URL=redis://127.0.0.1:6380
JWT_SECRET=local-dev-only-jwt-secret-not-for-production-123456
WEB_ORIGIN=http://localhost:5173
SEED_ADMIN_EMAIL=admin@krikbuzz.local
SEED_ADMIN_PASSWORD=admin-local-dev-pass
SEED_FAN_EMAIL=fan@krikbuzz.local
SEED_FAN_PASSWORD=fan-local-dev-pass
AI_PROVIDER=none
SIMULATOR_ENABLED=true
```

The local defaults above are development-only values. Production rejects placeholder JWT/seed passwords.

### 3. Install and prepare the database

```bash
npm install
npm run db:setup -w server
```

Create a separate test database once for the server integration tests:

```bash
docker compose exec postgres psql -U krikbuzz -d postgres -c "CREATE DATABASE krikbuzz_test"
```

### 4. Run locally

```bash
npm run dev
```

- Web app: `http://localhost:5173` (Vite proxies `/api` and `/ws` to `http://localhost:4000`)
- API health: `http://localhost:4000/api/health` → `{"status":"ok"}`

The Vite dev server is bound to `localhost`; use `http://localhost:5173`, not `127.0.0.1:5173`.

## Environment variables

Defined and validated in `server/src/config/env.ts`. See `server/.env.example` for placeholders.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | no | `development` | `development`, `test`, or `production` |
| `PORT` | no | `4000` | API port |
| `DATABASE_URL` | yes | — | PostgreSQL connection string (use Neon pooled URL in production) |
| `DATABASE_URL_DIRECT` | recommended | `DATABASE_URL` | Direct PostgreSQL URL for migrations and session advisory locks (Neon direct URL) |
| `DB_POOL_MAX` | no | `10` | Max Postgres pool connections per API instance (1–50) |
| `REDIS_URL` | no | — | Redis URL; without it the server uses an in-memory bus |
| `REDIS_CHANNEL` | no | `krikbuzz:events` | Pub/Sub channel for realtime events |
| `JWT_SECRET` | yes | — | Signing secret, minimum 32 characters |
| `JWT_EXPIRES_IN` | no | `7d` | Token lifetime |
| `BCRYPT_ROUNDS` | no | `10` | Password hash cost (4–15) |
| `WEB_ORIGIN` | no | `http://localhost:5173` | Allowed browser origins, comma-separated; `*` allows all |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` / `SEED_ADMIN_NAME` | no | local defaults | Seeded admin account |
| `SEED_FAN_EMAIL` / `SEED_FAN_PASSWORD` / `SEED_FAN_NAME` | no | local defaults | Seeded demo fan account |
| `DEMO_OVERS` | no | `20` | Demo match overs per innings (T20 max 20) |
| `DEMO_BALL_INTERVAL_MS` | no | `2500` | Simulator cadence (2500–3000 ms) |
| `SIMULATOR_ENABLED` | no | `true` | Enables the always-live simulator ticker |
| `AI_PROVIDER` | no | `auto` | `auto`, `groq`, `gemini`, or `none` |
| `GROQ_API_KEY` / `GROQ_MODEL` | no | empty / `llama-3.1-8b-instant` | Groq credentials/model |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | no | empty / `gemini-2.0-flash` | Gemini credentials/model |
| `AI_TIMEOUT_MS` | no | `6000` | Per-call AI timeout |
| `AI_FAILURE_THRESHOLD` | no | `3` | Consecutive failures before the circuit opens |
| `AI_COOLDOWN_MS` | no | `30000` | Circuit-breaker cooldown |
| `ASK_RATE_LIMIT_MAX` | no | `30` | Ask requests per IP per window |
| `ASK_RATE_WINDOW_MS` | no | `60000` | Ask rate-limit window |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | no | empty | Enables Web Push when both are set |
| `VAPID_SUBJECT` | no | `mailto:admin@krikbuzz.local` | VAPID contact subject |

The web build additionally reads `VITE_API_URL` (REST base, e.g. `https://api.example.com`) and `VITE_WS_URL` (WebSocket base, e.g. `wss://api.example.com`). Leave both empty for local development where Vite proxies `/api` and `/ws`.

Server tests use `TEST_DATABASE_URL` and `TEST_REDIS_URL` if set; otherwise they default to the local `krikbuzz_test` database on port `5433` and Redis on port `6380` (see `server/tests/setup.ts`).

## API contract

Base URL is `/api`. JSON error responses use:

```json
{ "error": "Human readable message", "code": "MACHINE_CODE", "details": "optional" }
```

### REST endpoints

| Method & path | Auth | Body / query | Success response |
| --- | --- | --- | --- |
| `GET /api/health` | public | — | `200 {"status":"ok"}` |
| `POST /api/auth/signup` | public | `{email, password, name}` | `201 {token, user}`; duplicate email `409 EMAIL_TAKEN` |
| `POST /api/auth/login` | public | `{email, password}` | `200 {token, user}`; bad credentials `401` |
| `GET /api/auth/me` | bearer | — | `200 {user}` |
| `GET /api/matches` | public | — | `200 {matches: [...]}` |
| `GET /api/matches/:id` | public | — | `200 {match}` |
| `GET /api/matches/:id/balls` | public | `?since=<seq>` | `200 {balls: [...]}` (balls with `seq > since`) |
| `GET /api/matches/:id/chat` | public | `?limit=1..100` (default 50) | `200 {messages: [...]}` oldest → newest |
| `POST /api/matches/:id/chat` | bearer | `{text}` (1–280 chars) | `201 {message}`; moderated `422 MODERATION_REJECTED`; rate limited `429 RATE_LIMITED` + `Retry-After` |
| `POST /api/matches/:id/predictions` | bearer | `{innings, over, bucket}` | `201 {prediction}`; locked/conflict `409` |
| `GET /api/matches/:id/predictions/me` | bearer | `?cycle=current` or `?cycle=<id>` | `200 {cycleId, predictions}` |
| `GET /api/matches/:id/leaderboard` | public | optional `?cycle=current` or `?cycle=<id>` | `200 {scope, cycleId, leaderboard}` |
| `POST /api/matches/:id/ask` | public (rate-limited per IP) | `{question}` | `200 AskResponse` (including `supported:false` refusal); `429` on rate limit |
| `POST /api/matches/:id/simulate` | admin bearer | — | `201` produced ball result (manual admin delivery) |
| `GET /api/push/key` | public | — | `200 {enabled, publicKey}` |
| `POST /api/push/subscribe` | bearer | `{subscription: {endpoint, keys: {p256dh, auth}}, userAgent?}` | `201 {subscribed, id, endpoint}`; `503 PUSH_NOT_CONFIGURED` without VAPID keys |
| `DELETE /api/push/subscribe` | bearer | `{endpoint}` | `200 {unsubscribed}` |

`AskResponse` shape:

```ts
{
  answer: string;
  queryType: string;       // e.g. "score", "over_runs", ..., or "unsupported"
  supported: boolean;
  source: 'ai' | 'template' | 'rules';
  proof: { summary: string; balls: ProofBall[] };
}
```

The Ask HTTP endpoint remains public and per-IP rate-limited in the backend. The current web UI asks guests to sign in before showing the Ask form.

### WebSocket

Connect to `ws(s)://<api>/ws?matchId=demo&since=<lastSeq>`.

- `matchId` defaults to `demo`; `since` must be a non-negative integer (default `0`).
- The server validates the browser `Origin` against `WEB_ORIGIN`.
- Server events: `ball` (live, includes full `state`), `ball` with `replay: true` (historical catch-up), `resumed` (`{missed, lastSeq, state}`), `commentary`, `chat`, `leaderboard`, `predictions_settled`, `summary`, `stats`, `pong`, `error`.
- Client messages: `{type:"ping", t}`, `{type:"subscribe_stats"}`, `{type:"unsubscribe_stats"}`.
- Invalid query parameters receive an `error` event and close code `1008`.

## Demo fan login

After `npm run db:setup -w server`, the seeded local development accounts use:

- **Demo fan:** `fan@krikbuzz.local` / `fan-local-dev-pass`
- **Admin:** `admin@krikbuzz.local` / `admin-local-dev-pass`

These are local defaults only; production uses the `SEED_*` environment variables and rejects placeholder passwords. New fans can also create an account from the Sign up form.

## Tests and builds

Verified locally on 26 Dec 2026:

```bash
npm run typecheck
npm test
npm run build
```

Latest verified results:

- **Shared:** 11 tests passed (1 file)
- **Server:** 160 tests passed (22 files), using real local PostgreSQL and Redis
- **Web:** 34 tests passed (5 files), including the live-update password-focus regression test
- **Total:** 205 tests passed
- `npm run typecheck`: passed across all workspaces
- `npm run build`: passed for server (`tsup`, 173.06 KB bundle) and web (`vite build`, dist generated)

## 50-client load test

With the API running locally on `http://127.0.0.1:4000` and the simulator active:

```bash
npm run loadtest -w server -- --base-url=http://127.0.0.1:4000 --clients=50 --duration=15
```

The harness opens 50 concurrent WebSocket clients, verifies every live ball delivery for 15 seconds, then drops one client and reconnects it with `since=<lastSeq>` to verify replay.

Latest local result (verified 26 Dec 2026 against `http://127.0.0.1:4000`):

- 50 clients, 15 seconds, 12 live balls delivered (baseline seq `16186` → `16198`)
- Latency across 601 samples: min `0 ms`, avg `2.16 ms`, p50 `2 ms`, p95 `4 ms`, p99 `5 ms`, max `6 ms`
- Missed balls: `0`; duplicate seqs: `0`; sequence gaps: `0`
- Reconnect: `ok=true`, 3 balls missed while away, 3 replayed, 8 live balls received after resume, 0 duplicates, 0 gaps

This is a **local 50-client** measurement only. The harness has not been run against a live deployment, and no 100k-fan load test has been run. See `LOAD_TEST.md` for details.

## Deployment steps

Full step-by-step instructions, account/card requirements, cost notes, and the two always-on API Machines setup are in [`DEPLOYMENT.md`](./DEPLOYMENT.md). Summary:

1. Create a Neon PostgreSQL database; run `npm run db:setup -w server` from your machine with `DATABASE_URL` (pooled) and `DATABASE_URL_DIRECT` (direct) pointing at Neon.
2. Create an Upstash Redis database; set `REDIS_URL` and `REDIS_CHANNEL`.
3. Generate VAPID keys with `npx web-push generate-vapid-keys` if you want Web Push.
4. In `fly.toml`, change `app` to a unique name, then deploy the API with Fly.io. Scale to **2 always-on Machines** in the same region (`auto_stop_machines = false`, `min_machines_running = 2`), and set production secrets with `fly secrets set` (`DATABASE_URL`, `DATABASE_URL_DIRECT`, `REDIS_URL`, `JWT_SECRET`, `WEB_ORIGIN`, `SEED_*`, optional `GROQ_API_KEY`/`GEMINI_API_KEY`, `VAPID_*`).
5. Deploy `web/` to Vercel using `vercel.json` with `VITE_API_URL` and `VITE_WS_URL` set to the Fly API URL (`https://...` / `wss://...`).
6. Set `WEB_ORIGIN` to the Vercel production URL, redeploy the API if it changed, and verify `/api/health`, the live feed, signup/login, Ask, chat, predictions and notification opt-in.

The deployment config files in this repository were **not built or deployed** in this environment (`docker`, `flyctl`, `vercel` and cloud credentials were unavailable). The live link remains **pending** until someone completes those steps and verifies the deployed URL.

## Requirements status and missing items

No separate requirements/specification file was found in the repository or workspace, so this checklist is based on the task brief summarised during development:

| Requirement | Status |
| --- | --- |
| T20 2×20 overs, 10 wickets, demo match `demo`, ball every 2.5s looping forever | Implemented and tested locally |
| Strictly increasing `seq`, reconnect replay with no gaps/duplicates | Implemented and covered by unit/integration tests and local 50-client load test |
| Predictions 10/3/0 points, server-locked one per user per over, leaderboard | Implemented and tested locally |
| Chat 5 accepted messages per rolling 10s per user, abuse moderation 422, 429 with `Retry-After` | Implemented and tested locally |
| Public rate-limited Ask with fixed SQL, proof balls, unsupported refusal `200`, input validation `400`, rate limit `429`, shared `{error, code, details?}` errors | Implemented and tested locally |
| Seed admin + demo fan, Redis fan-out verified with 2 instances | Implemented and tested locally |
| AI commentary/summary with template fallback and grounded 3-highlight innings summary | Implemented and tested locally with stubbed AI; live external AI provider calls are **not verified** |
| Mobile-first accessible UI, guest live score, sign-in gates for predictions/chat/Ask, password-focus regression test | Implemented and verified via web tests plus local desktop/mobile Chromium checks |
| PWA, icons, theme switch, Web Push wicket notifications + tests | Implemented and tested locally; real browser push delivery to a deployed HTTPS server is **not verified** |
| Deployment configs and docs | Added; Docker build / Fly / Vercel deployment are **not verified** |
| Live deployed URL and cloud verification | **Missing / pending** — needs cloud accounts, payment method and credentials |
| Exact requirements traceability | **Missing** — no requirements file exists to audit against |
| 100k-fan load behaviour | Analysis only in `WALKTHROUGH.md`; not load-tested |

## Known limitations

- **Not deployed:** there is no live URL yet. Cloud health, CORS, Web Push and real-device checks against production remain pending.
- **One demo match only:** matches are seeded with the fixed `demo` id; there is no admin UI for creating new matches or resetting/ending the demo cycle.
- **Ask auth gate is UI-only:** the backend Ask endpoint stays public and rate-limited per IP as originally contracted. The fixed-window Ask limiter is in-memory per instance, so with two API Machines each instance has its own counter.
- **Simulator is single-writer by design:** one Postgres advisory lock elects one simulator leader; failover is tested locally, but this is not a horizontally sharded multi-match simulator.
- **AI was tested with stubs/no-key mode locally:** template fallback is exercised and unit/integration tests cover guards and circuit breaking; live Groq/Gemini responses were not verified in this environment.
- **Notification delivery:** in-tab and service-worker notifications are wired, and VAPID configuration is documented, but end-to-end push delivery from a deployed server to a real browser/device was not verified.
- **Deployment files untested:** `Dockerfile`, `fly.toml`, `vercel.json` and `DEPLOYMENT.md` were written in an environment without Docker/Fly/Vercel tooling or credentials.
- **Scale target not measured:** local load testing covered 50 clients, not 100,000. Bottleneck analysis in `WALKTHROUGH.md` is based on the code and is not a measured 100k result.
- **Auth basics only:** no password reset, email verification, refresh tokens, or account management screens.
- **Voice Ask** relies on the browser Web Speech API and is not available in every browser.
