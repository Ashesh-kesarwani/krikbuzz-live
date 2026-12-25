# Krikbuzz Live 🏏⚡️

**Krikbuzz Live** is a real-time, production-grade T20 cricket match centre built with React, Vite, TypeScript, Tailwind CSS, Framer Motion, Node.js (Express & WebSockets), PostgreSQL (Neon), Redis (Upstash) Pub/Sub, and guarded AI (Groq/Gemini). Designed as a ranked hiring assignment, it delivers sub-second ball delivery to 50+ concurrent live clients, secure over predictions, AI-moderated fan chat, and a fully grounded "Ask the match" Q&A endpoint.

---

## Architecture & Tech Stack

- **Monorepo Structure (`npm workspaces`):**
  - `shared/`: TypeScript interfaces, cricket scoring invariants, team rosters (22 players), and prediction bucket rules.
  - `server/`: Node.js Express 5, raw SQL migrations (no ORM), WebSocket hub, Redis pub/sub origin deduplication, Postgres session advisory locks for simulator leader election, AI circuit breaker & guards, and Ask pipeline.
  - `web/`: React 18, Vite, Tailwind CSS, Framer Motion, persistent offline localStorage snapshot, WebSocket reconnect state machine with "What you missed" replay, PWA service worker, and Web Speech API voice Ask.
- **Database:** PostgreSQL (Neon / local dev) with strictly enforced check constraints and transactions.
- **Realtime:** WebSocket (`/ws?matchId=demo&since=seq`) with robust gap catch-up, live sequence numbers (`seq` strictly increasing), and Redis pub/sub cross-instance fan-out.

---

## Quick Start & Local Development

### Prerequisites
- Node.js >= 22
- PostgreSQL (running locally on port 5433 or via connection string)
- Redis (running locally on port 6380 or via connection string)

### Environment Setup
Copy `.env.example` to `server/.env`:
```env
PORT=4000
NODE_ENV=development
DATABASE_URL=postgres://krikbuzz:krikbuzz@localhost:5433/krikbuzz
TEST_DATABASE_URL=postgres://krikbuzz:krikbuzz@localhost:5433/krikbuzz_test
REDIS_URL=redis://localhost:6380
REDIS_CHANNEL=krikbuzz:live:events
JWT_SECRET=dev-jwt-secret-key-change-in-production
ADMIN_EMAIL=admin@krikbuzz.local
ADMIN_PASSWORD=admin-local-dev-pass
FAN_EMAIL=fan@krikbuzz.local
FAN_PASSWORD=fan-local-dev-pass
AI_PROVIDER=none
SIMULATOR_ENABLED=true
```

### Install & Run
```bash
# Install dependencies across workspaces
npm install

# Run database migrations and seed data
npm run db:setup -w server

# Run typecheck across all workspaces
npm run typecheck

# Run full test suite (Shared + Server + Web = 192 tests)
npm test

# Start development servers (Express backend + Vite frontend)
npm run dev
```

---

## API Contract

- `GET /api/health` → `{"status":"ok"}`
- `POST /api/auth/signup` & `POST /api/auth/login` → `{token, user}`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{"balls":[...]}`
- `WS /ws?matchId=<id>&since=<seq>` → Real-time ball, commentary, summary, leaderboard, and chat events.
- `POST /api/matches/:id/predictions` → Lock next-over run bucket (10/3/0 points).
- `GET /api/matches/:id/leaderboard?cycle=current|<id>`
- `POST /api/matches/:id/chat` → Rate-limited & moderated chat message.
- `POST /api/matches/:id/ask` → Grounded Q&A with proof balls.
- `POST /api/matches/:id/simulate` → Admin-only ball simulation trigger.

---

## Testing

The codebase maintains rigorous unit and integration test suites:
- **Shared:** 11 tests (scoring invariants, legal deliveries, wide/no-ball extras).
- **Server:** 149 tests (auth, matches, simulator leader election with advisory locks, real-time WebSocket session & gap replay, predictions locking, chat moderation & 429 rate limits, AI circuit breaker & guards, Ask rule & classifier parser fixtures).
- **Web:** 32 tests (live state reducer re-connection logic, API client error mapping, component integration tests for prediction locking, chat errors, and Ask proof rendering).
- Run all tests: `npm test`.
