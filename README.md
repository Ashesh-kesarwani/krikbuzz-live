# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre: a ball-by-ball live scorecard, over predictions with a leaderboard, moderated fan chat, grounded "Ask the match" answers with proof balls, AI-assisted commentary and innings summaries, PWA install support, and wicket Web Push. It ships with one always-live demo match (`demo`) whose simulator loops forever, bowling one delivery every 2.5 seconds.

**Live link:** _Pending — not deployed yet._ Local verification only is recorded below; nothing is claimed about a production URL until it is actually deployed and checked on the live URL.

## Features

- **Live match centre** — score hero, run-rate gauge, this-over chips, commentary feed, live match title, connected-fan count, latency, and connection status.
- **Viewer-aware AI commentary** — while **at least one fan is connected**, every ball waits briefly for a guarded LLM line (Groq → Gemini fallback chain) **before** it is broadcast, so the ball event itself carries the AI text (`commentarySource: "ai"`). With **zero connected fans**, the server makes **zero LLM calls** and uses deterministic template commentary only. If providers are unavailable, fail, time out (`BALL_AI_TIMEOUT_MS=2000` total budget), hit quota, or the guard rejects the output, the template line is used and the feed continues. A `commentary` WebSocket event is no longer emitted for live balls (the explicit `upgradeBallCommentary()` helper remains for the legacy upgrade flow).
- **AI innings summaries** — a template summary with exactly 3 highlights is stored and broadcast immediately when an innings ends; an AI upgrade runs in the background only while fans are watching and only replaces the stored/broadcast summary if its guard passes.
- **Reconnect replay without gaps or duplicates** — WebSocket clients connect with `since=<lastSeq>`. The server replays missed balls from PostgreSQL, sends `resumed` with authoritative state, then drains buffered live events in order. The client deduplicates by `seq` and shows a dismissible "What you missed" recap.
- **Redis outage resilience (G1)** — Redis Pub/Sub fans events out between multiple API instances. Every event is also written to a `realtime_events` PostgreSQL outbox table (and each instance polls it, deduplicating by event id), so **startup never fails when Redis is down** and cross-instance balls **and presence** keep flowing through Postgres. Redis reconnects automatically and resumes the fast path. A single instance with no `REDIS_URL` uses an in-memory bus.
- **Safe storage retention** — only very old **completed** simulator cycles are deleted: completed cycles older than `CYCLE_RETENTION_HOURS` (default 24 h) beyond the newest `CYCLE_RETENTION_KEEP` (default 3) completed cycles per match. The live/current cycle and the cycle referenced by `match_runtime.current_cycle_id` are never touched; `seq` is never reset and the loop keeps running. Cascades remove that cycle's innings, balls, predictions and summaries. Runs on simulator leadership and every `CYCLE_CLEANUP_INTERVAL_MS` (default 10 min).
- **Offline scorecard** — the latest match snapshot is cached in `localStorage`; when the network drops the app shows the saved card and reconnects automatically with backoff.
- **Predictions and leaderboard** — pick the run bucket (`0-5`, `6-10`, `11+`) for the next over. Exact bucket = 10 points, adjacent bucket = 3 points, otherwise 0. One pick per user per over, locked on the server. Leaderboards are available all-time and for the current cycle.
- **Fan chat** — authenticated chat with moderation (blocked terms return HTTP 422) and a rolling rate limit of 5 accepted messages per 10 seconds per user (6th returns HTTP 429 with `Retry-After`). Messages are broadcast over WebSocket.
- **Grounded Ask the match** — deterministic pre-checks refuse predictions/off-topic questions, an optional LLM classifier can only choose from a fixed query schema, and hand-written parameterized SQL computes every fact and proof ball. The LLM may only rephrase SQL facts under a numeric/name guard; otherwise a deterministic answer is returned. Unsupported questions return HTTP 200 with `supported: false` and `queryType: "unsupported"`.
- **Guest access** — guests can view the live score and stats without signing in. Predictions, chat, and the Ask screen ask the fan to sign in first.
- **PWA / theme / notifications** — installable manifest, icons and service worker, light/dark theme toggle, in-tab wicket notifications, and optional Web Push wicket notifications for signed-in fans when VAPID keys are configured.
- **Accessibility and mobile layout** — mobile bottom navigation, desktop sidebar, keyboard-focusable controls, reduced-motion support, and touch targets sized for mobile.

## Tech stack

| Layer | Technology |
| --- | --- |
| Monorepo | npm workspaces (`shared`, `server`, `web`) |
| Shared | TypeScript types, T20 scoring invariants, team rosters, prediction bucket rules |
| API | Node.js 22+, Express 5, TypeScript, Zod, `ws`, raw SQL with `pg` |
| Database | PostgreSQL (Supabase free Session pooler in production; local Docker for development) |
| Realtime fan-out | Redis Pub/Sub via `ioredis` **plus** PostgreSQL `realtime_events` outbox fallback; in-memory bus when `REDIS_URL` is absent |
| Auth | JWT bearer tokens (`jsonwebtoken`) + bcrypt password hashing |
| Web Push | `web-push` + browser Service Worker / Push API |
| Web app | React 18, Vite 6, TypeScript, Tailwind CSS 3, Framer Motion |
| Tests | Vitest, Supertest, Testing Library, real PostgreSQL + Redis in server integration tests |
| Production bundle | `tsup` (server), Vite (web) |

## Architecture

The zero-budget production target is **one Render free web service (Singapore)** that serves both the API/WebSocket backend and the built React SPA (`web/dist`) on the same origin, backed by a **Supabase free PostgreSQL** project. Upstash Redis, Groq/Gemini keys and UptimeRobot monitoring are optional/free add-ons (see free-tier risks in `DEPLOYMENT.md`).

```mermaid
flowchart LR
  subgraph Browser["Browser / installed PWA"]
    UI["React app: Home, Predict, Ask, Stats, Chat"]
    SW["Service Worker (cache + Web Push)"]
    WS["WebSocket client with since=lastSeq"]
    UI --- WS
    UI --- SW
  end

  subgraph Render["Render free web service (Singapore, one service)"]
    Web["Express 5 static web/dist + SPA fallback"]
    API["REST API + WebSocket hub"]
    Sim["Simulator leader (Postgres advisory lock) + retention"]
    Bus["Event bus: Redis Pub/Sub if configured, else memory/outbox"]
    Web --- API --- Sim --- Bus
  end

  PG[("Supabase PostgreSQL (Session pooler)\n+ realtime_events outbox")]
  Redis[("Upstash Redis (optional free)")]
  AI["Optional free AI:\nGroq -> Gemini fallback chain"]
  Push["Browser push services"]
  Uptime["UptimeRobot free check /api/health every 5 min"]

  UI -->|HTTPS same origin| Web
  UI -->|WSS /ws| API
  API <--> PG
  Bus <-.-> Redis
  API -.->|viewer-aware commentary / summary / Ask| AI
  API -->|wicket Web Push| Push
  Push -.-> SW
  Uptime -.->|keeps free service awake| Web
```

Request flow for a delivery:

1. One API instance wins the PostgreSQL session advisory lock and runs the simulator ticker; leader failover is automatic when that instance stops.
2. `produceNextBall` locks the match runtime row, applies the delivery, stores the ball (template commentary), and settles finished-over predictions in one transaction.
3. `publishBallResult` checks connected fans:
   - **fans > 0 and AI available** → generates one guarded AI commentary line within the total `BALL_AI_TIMEOUT_MS` budget (Groq → Gemini fallback, independent circuit breakers), stores it only if the row still holds template text, and swaps it into the ball/state before publishing. Any failure keeps the template.
   - **fans = 0** → zero LLM calls; template commentary is published.
4. The `ball` event is saved to the `realtime_events` outbox and (when healthy) published to Redis; local sockets receive it first. Peers either get it through Redis or, if Redis is down/absent, by polling the outbox every 300 ms and deduplicating by event id.
5. `predictions_settled` / refreshed `leaderboard` events follow when an over ends; a template `summary` follows when an innings ends. Background tasks (AI summary upgrade only while fans watch, wicket Web Push) never block the live feed.

## Project structure

```text
krikbuzz-live/
├── shared/                       # shared types, teams, T20 scoring rules, tests
├── server/
│   ├── migrations/               # 001_init.sql, 002_realtime_events.sql
│   ├── src/
│   │   ├── modules/              # auth, matches, simulator (+retention), predictions, chat, ask, ai, commentary, summaries, push
│   │   ├── realtime/             # event bus (Redis + Postgres outbox fallback), hub, per-client session
│   │   ├── db/                   # pool, migrate, seed, setup
│   │   └── http/                 # error shape and auth middleware
│   └── tests/                    # unit, integration, contract and load harness
├── web/
│   ├── public/                   # manifest, service worker, icons
│   ├── src/                      # App, components, hooks, API client, live reducer
│   └── tests/                    # reducer, API, panels and live-focus integration tests
├── render.yaml                   # zero-budget one-service Render Blueprint (primary target)
├── Dockerfile / fly.toml         # alternative API deployment configs (not built here)
├── vercel.json                   # alternative split static web deployment config
├── DEPLOYMENT.md                 # step-by-step Render + Supabase (+ optional Upstash/Groq/Gemini/UptimeRobot)
├── LOAD_TEST.md                  # local 50-client harness, results, live status
└── WALKTHROUGH.md                # reconnect replay, viewer-aware AI, Redis fallback, retention, 100k-fan analysis
```

## Local setup

### Prerequisites

- Node.js >= 22 and npm
- PostgreSQL 16 (or use `docker compose up -d`, which starts PostgreSQL on port `5433`)
- Redis 7 (optional locally; `docker compose up -d` also starts Redis on port `6380`)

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

The local defaults above are development-only values. Production rejects placeholder JWT/seed passwords. `REDIS_URL` can be left empty; single-instance local runs then use the in-memory bus, and multi-instance runs fall back to the Postgres outbox if Redis is unreachable.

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
- Built one-service mode: `npm run build` then `npm run start -w server` serves the SPA and API together on `http://localhost:4000` (`web/dist` is auto-detected).

The Vite dev server is bound to `localhost`; use `http://localhost:5173`, not `127.0.0.1:5173`.

## Environment variables

Defined and validated in `server/src/config/env.ts`. See `server/.env.example` for placeholders. Empty optional variables (for example `REDIS_URL=""` or `DATABASE_URL_DIRECT=""`) are treated as unset.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | no | `development` | `development`, `test`, or `production` (production rejects placeholder secrets) |
| `PORT` | no | `4000` | API port (Render sets its own port) |
| `DATABASE_URL` | yes | — | PostgreSQL connection string (Supabase **Session pooler** URI in production) |
| `DATABASE_URL_DIRECT` | no | `DATABASE_URL` | Connection for migrations + session advisory locks; with Supabase Session pooler you can leave it unset or equal to `DATABASE_URL` |
| `DB_POOL_MAX` | no | `10` | Max Postgres pool connections per API instance (1–50) |
| `REDIS_URL` | no | — | Optional Redis URL; empty = in-memory bus on a single instance. If set and Redis is down, Postgres outbox fallback carries cross-instance events |
| `REDIS_CHANNEL` | no | `krikbuzz:events` | Pub/Sub channel / outbox channel name (must match across instances) |
| `JWT_SECRET` | yes | — | Signing secret, minimum 32 characters |
| `JWT_EXPIRES_IN` | no | `7d` | Token lifetime |
| `BCRYPT_ROUNDS` | no | `10` | Password hash cost (4–15) |
| `WEB_ORIGIN` | no | `http://localhost:5173` | Allowed browser origins, comma-separated; `*` allows all. `RENDER_EXTERNAL_URL` is added automatically on Render |
| `WEB_DIST_DIR` | no | auto (`web/dist`) | Override built SPA directory for single-service hosting |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` / `SEED_ADMIN_NAME` | no | local defaults | Seeded admin account |
| `SEED_FAN_EMAIL` / `SEED_FAN_PASSWORD` / `SEED_FAN_NAME` | no | local defaults | Seeded demo fan account |
| `DEMO_OVERS` | no | `20` | Demo match overs per innings (T20 max 20) |
| `DEMO_BALL_INTERVAL_MS` | no | `2500` | Simulator cadence (2500–3000 ms) |
| `SIMULATOR_ENABLED` | no | `true` | Enables the always-live simulator ticker |
| `CYCLE_RETENTION_HOURS` | no | `24` | Completed cycles older than this become deletion candidates (0.01–720) |
| `CYCLE_RETENTION_KEEP` | no | `3` | Newest N completed cycles per match are always kept |
| `CYCLE_CLEANUP_INTERVAL_MS` | no | `600000` | Periodic retention cleanup interval (min 10000 ms) |
| `AI_PROVIDER` | no | `auto` | `auto` (Groq → Gemini fallback chain), `groq`, `gemini`, or `none` |
| `GROQ_API_KEY` / `GROQ_MODEL` | no | empty / `openai/gpt-oss-20b` | Groq credentials/model (`llama-3.1-8b-instant` was shut down on 16 Aug 2026) |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | no | empty / `gemini-3.5-flash-lite` | Gemini credentials/model (`gemini-2.0-flash` was shut down on 1 Jun 2026) |
| `AI_TIMEOUT_MS` | no | `6000` | Per-call AI timeout budget |
| `BALL_AI_TIMEOUT_MS` | no | `2000` | Total timeout budget for one live ball's commentary, shared across fallback attempts |
| `AI_FAILURE_THRESHOLD` | no | `3` | Consecutive failures before a provider's circuit opens (each provider has its own breaker) |
| `AI_COOLDOWN_MS` | no | `30000` | Circuit-breaker cooldown |
| `ASK_RATE_LIMIT_MAX` | no | `30` | Ask requests per IP per window |
| `ASK_RATE_WINDOW_MS` | no | `60000` | Ask rate-limit window |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | no | empty | Enables Web Push when both are set |
| `VAPID_SUBJECT` | no | `mailto:admin@krikbuzz.local` | VAPID contact subject |

The web build additionally reads `VITE_API_URL` (REST base, e.g. `https://api.example.com`) and `VITE_WS_URL` (WebSocket base, e.g. `wss://api.example.com`). Leave both empty for same-origin deployments (Render one-service) and local development where Vite proxies `/api` and `/ws`.

Server tests use `TEST_DATABASE_URL` and `TEST_REDIS_URL` if set; otherwise they default to the local `krikbuzz_test` database on port `5433` and Redis on port `6380` (see `server/tests/setup.ts`).

### Free-tier limits and risks (checked 27 Dec 2026)

All services below are usable without a paid plan or card, but free limits are real and can change. Verify current limits in each dashboard before relying on them.

| Service | Free limits checked | Main risk for this project |
| --- | --- | --- |
| **Render** (web service, Singapore) | 750 free instance hours per workspace per month; **0.1 CPU / 512 MB RAM**; free web service spins down after 15 min without inbound traffic (HTTP requests or WebSocket messages); spins up in ~1 min; ephemeral disk; outbound bandwidth is metered and, without a payment method, exceeding it suspends free services for the rest of the month ([docs](https://render.com/docs/free)) | One always-on service roughly fits 750 h/month (720–744 h), but **two always-on services would exceed it**. If UptimeRobot stops checking for 15 min, the service sleeps and the simulator pauses; a cold request takes ~1 min. |
| **Supabase** (PostgreSQL database-only) | 500 MB database per project, 5 GB egress, 2 active projects, projects paused after **1 week of inactivity**; unlimited API requests ([pricing](https://supabase.com/pricing), [pausing](https://supabase.com/docs/guides/platform/free-project-pausing)) | 24 h of ball data is roughly 35k balls (~tens of MB) thanks to retention, well under 500 MB; chat history is not pruned. If Render sleeps and nothing queries the DB for a week, Supabase can pause the project until resumed from the dashboard. |
| **Upstash Redis** | 250 MB max data, 10 GB bandwidth, 500K commands/month free ([pricing](https://upstash.com/pricing/redis)) | Continuous ball + presence traffic can approach/exceed 500K commands in a month; when Redis fails or quota is hit, this app automatically rides the Postgres outbox fallback (no crash). For a single Render instance, leaving `REDIS_URL` unset is the lowest-risk free choice. |
| **Groq** (free tier) | `openai/gpt-oss-20b`: 10 requests/min, **100 requests/day**, 8K tokens/min, 200K tokens/day ([rate limits](https://console.groq.com/docs/rate-limits)) | 100 calls/day is only ~4 minutes of ball-by-ball live commentary, so Groq alone cannot cover always-on demos. On failure/quota the chain immediately tries Gemini. |
| **Gemini** (free tier) | `gemini-3.5-flash-lite`: input/output free of charge on Free tier ([pricing](https://ai.google.dev/gemini-api/docs/pricing)); exact free RPM/RPD are shown per project in [AI Studio rate limits](https://aistudio.google.com/rate-limit) (community reports ~15 RPM / 500 RPD for this class of model; official docs no longer publish a fixed number) | Free quota is still far below 24×7 ball-by-ball coverage (~34,560 calls/day at one ball per 2.5 s). Once free quota is exhausted, providers fail and the app falls back to deterministic template commentary — every ball still works. |
| **UptimeRobot** | Free plan: 50 monitors, 5-minute HTTP checks, email/mobile alerts ([pricing](https://uptimerobot.com/pricing/)) | 5-minute `/api/health` checks keep Render awake (inbound traffic within 15 min) and keep Supabase active; if the monitor is paused, sleeping/pausing can follow. |

**Important honesty note:** "LLM for every ball while a fan is connected" is implemented and verified with stubbed providers and fallbacks, but **free AI quotas cannot sustain 24/7 LLM commentary** at one ball every 2.5 s. Template fallback is expected once free limits are hit. Live Groq/Gemini calls still need to be verified after keys are added.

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

When the server also hosts the built SPA (`web/dist`), `/` and client-side routes such as `/matches/demo` return `index.html` with `Cache-Control: no-cache`; `/assets/*` are cached as immutable; unknown `/api/*` and `/ws` HTTP requests still return JSON 404. CSP allows the inline theme bootstrap script, inline styles, Google Fonts, and same-origin/WS connections only.

### WebSocket

Connect to `ws(s)://<host>/ws?matchId=demo&since=<lastSeq>`.

- `matchId` defaults to `demo`; `since` must be a non-negative integer (default `0`).
- The server validates the browser `Origin` against `WEB_ORIGIN` (plus `RENDER_EXTERNAL_URL` on Render).
- Server events: `ball` (live, includes full `state`; live balls carry AI or template commentary inline), `ball` with `replay: true` (historical catch-up), `resumed` (`{missed, lastSeq, state}`), `commentary` (only from the explicit upgrade helper, not live publishing), `chat`, `leaderboard`, `predictions_settled`, `summary`, `stats`, `pong`, `error`.
- Client messages: `{type:"ping", t}`, `{type:"subscribe_stats"}`, `{type:"unsubscribe_stats"}`.
- Invalid query parameters receive an `error` event and close code `1008`.

## Demo fan login

After `npm run db:setup -w server`, the seeded local development accounts use:

- **Demo fan:** `fan@krikbuzz.local` / `fan-local-dev-pass`
- **Admin:** `admin@krikbuzz.local` / `admin-local-dev-pass`

These are local defaults only; production uses the `SEED_*` environment variables and rejects placeholder passwords. On Render (`render.yaml`), emails default to `admin@krikbuzz.local` and `fan@krikbuzz.local` while `JWT_SECRET` and both seed passwords are generated by Render — view them in the Render Dashboard → your service → **Environment**. New fans can also create an account from the Sign up form.

## Tests and builds

Verified locally on 26–27 Dec 2026 after the final code changes:

```bash
npm run typecheck
npm test
npm run build
```

Latest verified results:

- **Shared:** 11 tests passed (1 file)
- **Server:** 178 tests passed (24 files), using real local PostgreSQL and Redis; includes new outbox fallback, Redis-down two-instance, retention, static SPA hosting, provider fallback chain and viewer-aware AI tests
- **Web:** 34 tests passed (5 files), including the live-update password-focus regression test
- **Total:** 223 tests passed
- `npm run typecheck`: passed across all workspaces
- `npm run build`: passed for server (`tsup`) and web (`vite build`, `web/dist` generated)

## Local load and resilience checks

Local real two-instance check with Redis deliberately unreachable (`REDIS_URL=redis://127.0.0.1:6399`, built server on `:4101` and `:4102`):

- Both instances started without errors and logged the Postgres outbox fallback.
- One WebSocket client on each instance reported `connectedFans=2` via presence through the `realtime_events` outbox.
- Two consecutive live balls were delivered once each to both clients with no duplicates/gaps.
- 50-client harness against leader `:4101`: 13 live balls, p50/p95/p99/max = `1/3/4/5 ms`, missed `0`, duplicates `0`, gaps `0`, reconnect replay `3`, live after resume `8`.
- 50-client harness against non-leader `:4102` while Redis was down (outbox poll path): 12 live balls, p50/p95/p99/max = `118/289/290/290 ms`, missed `0`, duplicates `0`, gaps `0`, reconnect replay `3`, live after resume `8`.

See `LOAD_TEST.md` for details. **Not verified:** 50-client harness against the deployed Render URL (run it once the live URL exists), live 2-instance Render deployment (free workspace hours only cover one always-on service), and a 100k-fan load test.

## Deployment (zero budget)

`render.yaml` is a ready Render Blueprint for **one free web service (Singapore)** serving the API + WebSocket + built SPA on the same origin, connected to a **Supabase free** PostgreSQL project through the Session pooler. Full click-by-click steps (including optional Upstash Redis, Groq + Gemini keys, VAPID keys and UptimeRobot monitoring) are in [`DEPLOYMENT.md`](./DEPLOYMENT.md).

The live link remains **pending / Not verified** until the Blueprint is deployed and the post-deploy checklist passes on the public URL. Alternative Fly.io + Vercel/Docker configs from earlier work remain in the repo but are not the zero-budget target.

## Requirements status and missing items

No separate requirements/specification file exists in the repository or workspace, so this checklist is based on the task brief summarised during development. Labels such as M1–M7/G1/G2 from an unseen attachment cannot be traced individually.

| Requirement | Status |
| --- | --- |
| T20 2×20 overs, 10 wickets, demo match `demo`, ball every 2.5 s looping forever | Verified locally (tests + live local run) |
| Strictly increasing `seq`, reconnect replay with no gaps/duplicates | Verified locally (unit/integration tests + 50-client harness); live URL **Not verified** |
| Predictions 10/3/0 points, server-locked one per user per over, leaderboard | Verified locally by tests |
| Chat 5 accepted messages per rolling 10 s per user, moderation 422, 429 with `Retry-After` | Verified locally by tests |
| Public rate-limited Ask with fixed SQL, proof balls, unsupported `200`, validation `400`, rate limit `429`, shared error shape | Verified locally by tests |
| Viewer-aware LLM commentary: LLM on every ball when fans connected, zero calls + template when nobody watches | Verified locally with stubbed AI; **live Groq/Gemini calls Not verified** |
| AI innings summary with exactly 3 highlights + template fallback, never blocks feed | Verified locally with stubbed AI; live provider calls **Not verified** |
| Seed admin + demo fan | Verified locally; Render seed via `startCommand` and generated passwords **Not verified** on live URL |
| Redis fan-out with 2 local instances (G1) and app keeps working when Redis is down (outbox fallback for events + presence) | Verified locally with 2 real instances and Redis unreachable; 2-instance live cloud **Not verified** (1 free Render service) |
| Old-cycle retention deletes only very old completed cycles, never live/current | Verified locally by integration tests |
| Single-service SPA serving + CSP + API 404 contract | Verified locally by contract tests and local built server |
| Mobile-first accessible UI, guest live score, sign-in gates for predictions/chat/Ask, password-focus regression | Verified locally via web tests and earlier local Chromium checks |
| PWA, icons, theme switch, Web Push wicket notifications + tests | Implemented and tested locally; real deployed push delivery **Not verified** |
| Deployed live URL + full live verification checklist | **Pending — Not verified** (no cloud accounts/secrets yet; deployment proceeds step by step) |
| 50-client load test on the live URL | **Not verified** (local passed) |
| 100k-fan load behaviour | Analysis only in `WALKTHROUGH.md`; not tested |

## Known limitations

- **Not deployed yet:** there is no live URL; cloud health, CORS/WS, static hosting, AI keys, push delivery and Render/Supabase behavior remain unverified until the live checklist runs.
- **Free AI quotas:** even with Groq + Gemini fallback, free daily limits only cover a limited period of LLM ball-by-ball commentary; after quotas are exhausted the app deliberately falls back to template commentary (still every ball, no crashes).
- **One demo match only:** matches are seeded with fixed `demo`; there is no admin UI for creating new matches or resetting/ending the demo cycle.
- **Render free sleeps:** without inbound HTTP/WS traffic for 15 minutes the service spins down; UptimeRobot 5-minute checks keep it awake but consume the single-service 750 h/month allowance.
- **Upstash free command limit:** 500K commands/month may be exhausted by continuous pub/sub; the Postgres outbox fallback takes over automatically, or omit `REDIS_URL` for a single instance.
- **Ask auth gate is UI-only:** the backend Ask endpoint stays public and rate-limited per IP as contracted; the fixed-window Ask limiter is in-memory per instance.
- **Simulator is single-writer by design:** one Postgres advisory lock elects one simulator leader; failover is tested locally, and cross-instance fan-out relies on Redis or the Postgres outbox.
- **Auth basics only:** no password reset, email verification, refresh tokens, or account management screens.
- **Voice Ask** relies on the browser Web Speech API and is not available in every browser.


Live link: https://krikbuzz-live-vuid.onrender.com/
