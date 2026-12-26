# Deploying Krikbuzz Live

This guide deploys the API to **Fly.io** (two always-on Machines) and the web app to **Vercel**, with **Neon** PostgreSQL and **Upstash** Redis. Nothing in this guide has been executed in the development environment that produced it: `docker`, `flyctl`, `vercel` and cloud credentials were not available. Treat deployment and the live link as **pending** until every verification step at the bottom passes.

## 0. Accounts, cards and costs (check current pricing at signup)

Pricing and card requirements can change; confirm in each provider's dashboard before entering payment details.

| Service | Purpose | Card / payment | Cost expectation |
| --- | --- | --- | --- |
| **Fly.io** | API + WebSocket servers, 2 always-on `shared-cpu-1x` 512 MB Machines | A payment method is generally required for always-on Machines beyond trial/free allowances | Budget roughly a few USD per Machine per month plus bandwidth; check Fly pricing and region |
| **Neon** | Serverless PostgreSQL | Free tier usually available without a card; paid plans require one | Free tier may be enough for a demo; paid plans scale with compute/storage |
| **Upstash Redis** | Pub/Sub fan-out between API instances | Free tier available | Free tier is usually enough for the demo; check request/bandwidth limits |
| **Vercel** | Static Vite frontend / PWA | Hobby tier generally does not require a card | Free for personal/demo use |
| **Groq / Gemini** | Optional AI commentary, summaries and Ask phrasing | API key; free tier may require signup | Optional — the app runs on deterministic templates/rules without keys |
| **Domain** | Optional custom domain | Registrar card | Optional; Fly and Vercel give `*.fly.dev` and `*.vercel.app` URLs |

Accounts/credentials a person must provide: Fly.io account + payment method, Neon account, Upstash account, Vercel account (GitHub sign-in works), and optionally Groq or Gemini API key. You also need the GitHub repo access and a unique Fly app name.

## 1. Prepare PostgreSQL (Neon)

1. Create a Neon project and database (for example `krikbuzz`).
2. Copy two connection strings:
   - **Pooled** connection string → `DATABASE_URL` (used by normal API traffic).
   - **Direct** connection string → `DATABASE_URL_DIRECT` (used by migrations and the simulator's session advisory lock; do not use a pooler for this one).
3. From the repository root, run migrations and seed against Neon from your machine:

```bash
DATABASE_URL='postgresql://...pooled...' \
DATABASE_URL_DIRECT='postgresql://...direct...' \
SEED_ADMIN_EMAIL='admin@your-domain.example' \
SEED_ADMIN_PASSWORD='<strong-admin-password>' \
SEED_FAN_EMAIL='fan@your-domain.example' \
SEED_FAN_PASSWORD='<strong-fan-password>' \
JWT_SECRET='<at-least-32-random-characters>' \
npm run db:setup -w server
```

This applies `server/migrations/001_init.sql` idempotently and seeds the admin, demo fan and the `demo` match/cycle. Keep these values for Fly secrets in step 3.

## 2. Prepare Redis (Upstash)

1. Create an Upstash Redis database in a region close to the Fly region.
2. Copy the TLS connection URL (`rediss://...`) for `REDIS_URL`.
3. Keep `REDIS_CHANNEL=krikbuzz:events` (or your own channel name) consistent across both API instances.

Redis Pub/Sub is what makes two API Machines behave as one realtime feed. If both instances are not given the same `REDIS_URL` and `REDIS_CHANNEL`, clients on different instances will miss events.

## 3. Generate Web Push keys (optional but recommended)

```bash
npx web-push generate-vapid-keys
```

Store the public and private keys as `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, and set `VAPID_SUBJECT=mailto:you@your-domain.example`. Without both keys Web Push stays disabled (`/api/push/key` returns `enabled: false`); in-tab notifications still work. Web Push requires HTTPS in the browser, which Fly and Vercel provide.

## 4. Deploy the API to Fly.io (2 always-on Machines)

The repository includes `Dockerfile` (multi-stage Node 22 build; the server bundle inlines `@krikbuzz/shared`) and `fly.toml`. The Fly config sets:

- `auto_stop_machines = false` and `min_machines_running = 2`
- one `shared-cpu-1x` 512 MB VM size
- health check `GET /api/health`
- region `bom` (Mumbai) — change `primary_region` and `[[vm]]` if you prefer another region

Steps:

```bash
# Install and log in to Fly (if not already installed)
curl -L https://fly.io/install.sh | sh
fly auth login

# 1. Edit fly.toml and set `app` to a globally unique name, e.g. krikbuzz-live-api-yourname
# 2. Create the app without an interactive launch (uses the existing fly.toml)
fly apps create <your-unique-app-name>

# 3. Set production secrets BEFORE first deploy (repeat/combine as needed; do NOT commit them)
fly secrets set \
  NODE_ENV=production \
  DATABASE_URL='postgresql://...pooled...' \
  DATABASE_URL_DIRECT='postgresql://...direct...' \
  REDIS_URL='rediss://...' \
  REDIS_CHANNEL=krikbuzz:events \
  DB_POOL_MAX=10 \
  JWT_SECRET='<at-least-32-random-characters>' \
  WEB_ORIGIN='https://<your-vercel-domain>' \
  SEED_ADMIN_EMAIL='admin@your-domain.example' \
  SEED_ADMIN_PASSWORD='<strong-admin-password>' \
  SEED_FAN_EMAIL='fan@your-domain.example' \
  SEED_FAN_PASSWORD='<strong-fan-password>' \
  AI_PROVIDER=auto \
  VAPID_PUBLIC_KEY='<public-key>' \
  VAPID_PRIVATE_KEY='<private-key>' \
  VAPID_SUBJECT='mailto:you@your-domain.example'

# Optional AI key(s)
# fly secrets set GROQ_API_KEY='...'
# or: fly secrets set GEMINI_API_KEY='...'

# 4. Deploy, then ensure exactly two Machines are running and stay on in the same region
fly deploy --config fly.toml
fly scale count 2 --region bom
fly status
```

Notes:

- `fly secrets set` restarts Machines so new config is picked up.
- Verify both Machines stay started and the health checks are green. If Fly shows only one Machine, run `fly scale count 2 --region bom` and check `fly status`.
- The simulator uses a PostgreSQL session advisory lock, so only one Machine produces balls at a time. The standby takes over if the leader's database connection drops. Both Machines still serve REST and WebSocket traffic and fan out events through Redis.
- `WEB_ORIGIN` must be the final web origin (for example `https://krikbuzz-live-yourname.vercel.app`). You can list multiple comma-separated origins. If it changes later, update the secret and redeploy.
- Production startup rejects placeholder `JWT_SECRET` or seed passwords.

The Docker image and Fly config were **not built or deployed locally** because Docker and `flyctl` were unavailable in this workspace. The production server bundle itself was built locally with `npm run build -w server` and verified to contain no external `@krikbuzz/shared` import.

## 5. Deploy the web app to Vercel

`vercel.json` at the repository root configures:

- framework `vite`
- install command `npm install` (workspaces)
- build command `npm run build -w web`
- output directory `web/dist`

Steps:

1. Import the GitHub repository in Vercel (or run `vercel` from the repository root), leaving the project root as the repository root so `vercel.json` and npm workspaces are used.
2. Add Production environment variables:
   - `VITE_API_URL=https://<your-fly-app>.fly.dev`
   - `VITE_WS_URL=wss://<your-fly-app>.fly.dev`
3. Deploy (`vercel --prod` or the Vercel dashboard). `VITE_*` values are baked in at build time, so redeploy after changing them.
4. Copy the production Vercel URL (and any custom domain) into Fly's `WEB_ORIGIN` secret, then redeploy/restart the Fly app if needed.

## 6. Post-deploy verification checklist

Run these only after the deployment exists, and record real output:

1. **API health:** `curl -i https://<api-host>/api/health` → HTTP 200 `{"status":"ok"}` from both Machines (Fly health checks green).
2. **Web:** open `https://<web-host>` in desktop and mobile Chromium; welcome screen, live score, no CORS errors.
3. **WebSocket:** confirm live balls advance every ~2.5s and the client reconnects after a network blip with replay/recap.
4. **Auth:** sign up a new fan, sign out, sign in again; confirm seeded demo fan can sign in.
5. **Guest gates:** live score and stats visible signed out; predictions, chat and Ask prompt sign-in; Ask works after sign in.
6. **Product checks:** place a prediction, post chat, ask a grounded question with proof balls, trigger an unsupported Ask refusal.
7. **Push:** with VAPID keys set, `GET /api/push/key` returns `enabled: true`; sign in on a supported browser, allow notifications, trigger a wicket (or run admin `/simulate` while a wicket occurs) and verify notification delivery. This was not verified locally.
8. **Deployed load test (optional, pending):**
   ```bash
   npm run loadtest -w server -- --base-url=https://<api-host> --clients=50 --duration=15
   ```
   This has not been run against a deployed URL yet. Do not claim deployed load results until it is run.

## Secret handling

- Never commit `server/.env`, `.env` files, API keys, database URLs, VAPID private keys, or JWT secrets.
- `.gitignore` excludes `.env`, `node_modules`, `dist`, `coverage`, and logs; `.env.example` contains placeholders only.
- If a real secret is ever pasted into a commit, rotate it immediately with the provider before rewriting history.
