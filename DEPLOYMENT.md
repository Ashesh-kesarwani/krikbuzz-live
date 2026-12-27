# Deploying Krikbuzz Live (zero budget)

This guide deploys Krikbuzz Live for **$0 with no card required** on:

| Piece | Free service | What it does |
| --- | --- | --- |
| App | **Render** — one Free web service in **Singapore** (Blueprint in [`render.yaml`](./render.yaml)) | Serves the REST API, WebSocket live feed **and** the built React SPA (`web/dist`) on the same HTTPS origin |
| Database | **Supabase** — Free project (PostgreSQL) via the **Session pooler** | Stores matches, balls, predictions, chat, Ask facts and the `realtime_events` outbox |
| Multi-instance fan-out | **Upstash Redis** — Free (optional) | Fast Pub/Sub between instances; if unset or down, the Postgres outbox carries cross-instance events |
| AI commentary / summaries | **Groq → Gemini** free tiers (optional keys) | Guarded LLM commentary on live balls while at least one fan is connected, plus innings-summary upgrades and Ask phrasing |
| Keep-awake monitor | **UptimeRobot** Free (optional but recommended) | HTTP check of `/api/health` every 5 minutes so Render does not spin down after 15 idle minutes |

> **Status: live deployment Not verified yet.** Nothing in this guide has been executed against Render, Supabase, Upstash, Groq, Gemini or UptimeRobot from this repository. Every live checklist item below starts as **Not verified**; update it only after you see the real output on the public URL. All local results are in [`README.md`](./README.md) and [`LOAD_TEST.md`](./LOAD_TEST.md).

> **Secrets rule:** never paste `DATABASE_URL`, `JWT_SECRET`, seed passwords, API keys or VAPID private keys into chat, issues or commits. Enter them only in the Render Dashboard (or your local `.env`, which is git-ignored). If a secret leaks, rotate it at the provider immediately.

---

## 0. Free-tier limits and risks (checked 27 Dec 2026)

Free plans change. Re-check each provider's page at signup. These are the limits found in official documentation on 27 Dec 2026:

| Service | Official free limits | Risk for this app |
| --- | --- | --- |
| **Render** Free web service | 750 Free instance hours per workspace per month; **0.1 CPU / 512 MB RAM**; spins down after **15 minutes without inbound traffic** (HTTP requests **or WebSocket messages** from existing connections); spins back up in about 1 minute; ephemeral disk; outbound bandwidth is metered and, without a payment method, Render suspends free services for the rest of the month if exceeded. Sources: [Free docs](https://render.com/docs/free) | **One always-on service** (720–744 h/month) roughly fits the 750 h allowance, with only ~6–30 h spare. **Two always-on free services would exceed it**, so a live 2-instance cloud test is not part of this plan (the two-instance Redis-down fallback was verified locally instead). If UptimeRobot stops checking for 15 minutes, the app sleeps and the simulator pauses until the next request. |
| **Supabase** Free (database-only) | 500 MB database size, 5 GB egress, unlimited API requests, **2 active projects**; free projects **pause after 1 week of inactivity**. Sources: [Pricing](https://supabase.com/pricing), [Free project pausing](https://supabase.com/docs/guides/platform/free-project-pausing) | 24 h of completed-cycle retention keeps ball data small (tens of MB); chat messages and users are not pruned. If Render sleeps and nothing queries the database for a week, Supabase may pause until you resume it in the dashboard. Use the **Session pooler**; do not point this app at the transaction pooler (session advisory locks need a session). |
| **Upstash Redis** Free | 250 MB max data, 10 GB bandwidth, **500K commands/month**. Source: [Pricing](https://upstash.com/pricing/redis) | Continuous Pub/Sub + presence + outbox polling can approach or exceed 500K commands/month. If Redis fails or the quota is hit, the app keeps working through the Postgres `realtime_events` outbox (no crash). For a single Render instance, leaving `REDIS_URL` unset is the lowest-risk free choice. |
| **Groq** Free tier | Default model **`openai/gpt-oss-20b`**: 10 requests/min, **100 requests/day**, 8K tokens/min, 200K tokens/day. `llama-3.1-8b-instant` was shut down on 16 Aug 2026, so it is no longer the default. Sources: [Rate limits](https://console.groq.com/docs/rate-limits), [Deprecations](https://console.groq.com/docs/deprecations) | 100 calls/day is only about 4 minutes of ball-by-ball commentary (one ball every 2.5 s), so Groq alone cannot cover an always-live match. On failure/quota the chain immediately tries Gemini. |
| **Gemini** Free tier | Default model **`gemini-3.5-flash-lite`**; input and output are free of charge on the Free tier. Exact free RPM/RPD are shown per project in [AI Studio rate limits](https://aistudio.google.com/rate-limit) (community reports around 15 RPM / 500 RPD for this model class; official docs no longer publish one fixed number). `gemini-2.0-flash` was shut down on 1 Jun 2026. Sources: [Pricing](https://ai.google.dev/gemini-api/docs/pricing), [Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), [Deprecations](https://ai.google.dev/gemini-api/docs/deprecations) | Even with both providers, free quota is far below 24×7 coverage of ~**34,560 balls/day**. Once quota is exhausted, every provider fails, and the server deliberately falls back to deterministic template commentary so the feed never stops. |
| **UptimeRobot** Free | 50 monitors, **5-minute** monitoring interval, email/mobile alerts. Source: [Pricing](https://uptimerobot.com/pricing/) | 5-minute `/api/health` checks keep Render inside the 15-minute inbound-traffic window and keep Supabase active. If the monitor pauses, the service can sleep and the simulator pauses until the next visit. |

**Honesty note:** "LLM for every ball while at least one fan is connected" is implemented and verified locally with stubbed providers (and template fallback on failure, timeout or guard rejection). **Free quotas cannot sustain 24/7 LLM commentary.** Live Groq/Gemini calls are **Not verified** until keys are added and checked on the deployed URL.

---

## 1. What you need before starting

- A **GitHub account** with access to `Ashesh-kesarwani/krikbuzz-live` (branch `main`).
- A **Render account** (sign in with GitHub).
- A **Supabase account** (sign in with GitHub). No card required for the Free plan.
- Optional: Upstash, Groq, Google AI Studio (Gemini) and UptimeRobot accounts.
- No cloud CLI is required. Everything below is done in provider dashboards, plus one `curl`/`npm` command for verification.

Repository files used by this guide:

- `render.yaml` — Render Blueprint for one free web service (Singapore).
- `server/migrations/001_init.sql`, `server/migrations/002_realtime_events.sql` — applied automatically by the start command.
- `server/src/db/setup.ts` — idempotent migrations + seed (admin, demo fan, `demo` match and runtime). It never resets `seq`, cycles or existing data.

---

## 2. Step 1 — Create the Supabase project and copy the Session pooler URI

1. Go to [supabase.com/dashboard](https://supabase.com/dashboard) → **New project**.
2. Pick an organization and a project name (for example `krikbuzz-live`).
3. **Database password:** generate a strong password and save it in your password manager. It is shown only here. Do not paste it into chat.
4. **Region:** choose the region closest to Render's **Singapore** region (for example **Southeast Asia (Singapore)** if offered, otherwise the nearest Asia region).
5. Keep the **Free** plan and create the project. Wait until provisioning finishes.
6. In the project, click **Connect** (top bar).
7. Open the **Session pooler** tab / **Connection string** view:
   - It uses port **5432**, a host like `aws-0-<region>.pooler.supabase.com`, a user like `postgres.<project-ref>`, and ends with `?sslmode=require` (add it if missing).
   - **Do not** use the **Transaction pooler** (port 6543) for this app. Migrations take a session advisory lock and the simulator leader holds a session advisory lock on a dedicated connection. The Session pooler supports both.
   - Copy the full URI (it contains the database password). Keep it private.
8. In the Supabase dashboard's SQL editor you can confirm later that tables exist after the first Render deploy (see Step 2).

**Notes**

- `DATABASE_URL_DIRECT` is optional. If you leave it unset, migrations and the simulator leader lock use `DATABASE_URL`. With Supabase, that same **Session pooler** URI is correct.
- Supabase says to use the Session pooler for persistent connections. The app pool is small (`DB_POOL_MAX=10` by default), which fits the free tier.

---

## 3. Step 2 — Deploy the Blueprint on Render

1. Go to [dashboard.render.com](https://dashboard.render.com) and sign in with GitHub.
2. Choose **New +** → **Blueprint**.
3. Connect the repository `Ashesh-kesarwani/krikbuzz-live` and select branch `main` (the Blueprint file `render.yaml` is detected at the repo root).
4. Render shows the Blueprint configuration from `render.yaml`:
   - Service name `krikbuzz-live` (Render adds a suffix if the name is already taken).
   - Runtime **Node**, plan **Free**, region **Singapore**, `autoDeploy: true`.
   - Build command: `npm install --include=dev && npm run build`
   - Start command: `npm run db:setup -w server && npm run start -w server`
   - Health check path: `/api/health`
5. Render prompts for the one environment variable marked `sync: false`:
   - **`DATABASE_URL`** → paste the Supabase **Session pooler** URI from Step 1.
6. Click **Apply**. Render builds and deploys. The first build takes a few minutes.
7. When the deploy is live, open the service → **Environment** to view the values Render generated once for you:
   - `JWT_SECRET` (random, strong)
   - `SEED_ADMIN_PASSWORD` (random, strong)
   - `SEED_FAN_PASSWORD` (random, strong)
   - Default accounts: `admin@krikbuzz.local` (Admin) and `fan@krikbuzz.local` (Demo Fan). Copy the passwords into your password manager; they are only viewable in the Render dashboard. Do not paste them into chat.
8. Your public URL is shown at the top of the service (for example `https://krikbuzz-live-xxxx.onrender.com`). Render injects `RENDER_EXTERNAL_URL` automatically, and the server adds it to allowed browser/WebSocket origins, so you do **not** need to set `WEB_ORIGIN` for the default `onrender.com` URL. If you attach a custom domain later, add it to `WEB_ORIGIN` (comma-separated) and redeploy.

**What the build and start commands do**

- `npm install --include=dev` installs workspace devDependencies (`tsup`, `vite`, `tsx`) even though `NODE_ENV=production` is set.
- `npm run build` builds the server bundle (`server/dist`) and the web SPA (`web/dist`); the server auto-detects `web/dist` and serves it with SPA fallback + CSP.
- `npm run db:setup -w server` runs migrations `001_init.sql` and `002_realtime_events.sql` and seeds the admin, demo fan and `demo` match/runtime **idempotently** on every start. It never resets `seq`, cycles or balls.
- `npm run start -w server` starts the API, WebSocket hub, simulator and SPA host.

**After the first successful deploy**

- Check the Render **Logs**: you should see migrations applied, the demo cycle ready, a bus log line (Redis connected, or no Redis), `[server] ... bus=memory` (or `bus=redis`), and `[simulator] instance ... acquired leadership for demo`.
- If the build or start fails, see Troubleshooting at the bottom.

---

## 4. Step 3 — Optional services (add only if you want them)

After the first deploy works, add any of these in Render → your service → **Environment** → **Edit**. Saving triggers a restart/redeploy. Leave optional variables **unset** rather than pasting fake values.

### 4.1 Upstash Redis (optional; safe to skip for one instance)

- Without `REDIS_URL`, the single Render instance uses an in-memory bus, which is enough because every WebSocket client is connected to that one instance.
- You only need Redis for fast cross-instance fan-out if you ever run more than one API instance. On the free plan, two always-on Render services would exceed the 750 instance-hour allowance, so **Redis is optional** here.
- To add it: create a free Upstash Redis database in a region near Singapore, copy the TLS connection string (`rediss://...`), and set:
  - `REDIS_URL` = the `rediss://...` URL
  - `REDIS_CHANNEL` = `krikbuzz:events` (default; any instances you run must share the same channel)
- If Redis is unreachable, too slow, or out of quota, startup still succeeds and events/presence use the Postgres `realtime_events` outbox (one row per event, polled every 300 ms). When Redis recovers, fast Pub/Sub resumes automatically.
- Upstash free limits checked 27 Dec 2026: 500K commands/month, 250 MB data, 10 GB bandwidth ([pricing](https://upstash.com/pricing/redis)). Exceeding the command limit triggers the outbox fallback, not a crash.

### 4.2 Groq + Gemini keys (optional; enables live AI features)

- Create a Groq API key at [console.groq.com/keys](https://console.groq.com/keys). Default model: **`openai/gpt-oss-20b`** (override with `GROQ_MODEL` if Groq changes models; `llama-3.1-8b-instant` was shut down on 16 Aug 2026).
- Create a Gemini API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Default model: **`gemini-3.5-flash-lite`** (override with `GEMINI_MODEL`; `gemini-2.0-flash` was shut down on 1 Jun 2026).
- In Render → Environment, set **`GROQ_API_KEY`** and/or **`GEMINI_API_KEY`**. `AI_PROVIDER=auto` is already set in `render.yaml` and walks **Groq first, then Gemini**, each with its own circuit breaker.
- Tunables (defaults shown, usually leave unchanged):
  - `BALL_AI_TIMEOUT_MS=2000` — total time budget for one live ball's commentary across all fallback attempts.
  - `AI_TIMEOUT_MS=6000` — per-call timeout for summaries and Ask.
  - `AI_FAILURE_THRESHOLD=3`, `AI_COOLDOWN_MS=30000` — per-provider circuit breaker.
- Without any key the app still runs: deterministic template commentary, template innings summaries and rules-based Ask work normally.
- **Expect template fallback after free quota runs out** (see the table in section 0). That is by design; the live feed keeps moving. Check the Render logs for `[ai]` lines showing failures/fallbacks.

### 4.3 Web Push VAPID keys (optional; real wicket push notifications)

1. On your own machine (not in Render), generate keys:

   ```bash
   npx web-push generate-vapid-keys
   ```

2. In Render → Environment, set:
   - `VAPID_PUBLIC_KEY` = public key
   - `VAPID_PRIVATE_KEY` = private key
   - `VAPID_SUBJECT` = `mailto:you@your-domain.example` (contact address for push services)
3. Redeploy/restart. `GET https://<service>.onrender.com/api/push/key` should return `{"enabled":true,"publicKey":"..."}`. Without both keys it returns `enabled:false` and push subscription returns `503 PUSH_NOT_CONFIGURED`; in-tab wicket notifications still work without keys.
4. Do not commit these keys. Render provides HTTPS, which browsers require for Web Push.

### 4.4 UptimeRobot monitor (recommended to prevent free spin-down)

1. Create a free account at [uptimerobot.com](https://uptimerobot.com) and choose **Add New Monitor**.
2. Monitor type: **HTTP(s)**.
3. Friendly name: `Krikbuzz Live health`.
4. URL: `https://<your-service>.onrender.com/api/health` (use your real Render URL).
5. Monitoring interval: **5 minutes** (Free plan).
6. Select an alert contact (email is fine), then **Create Monitor**.
7. Wait for the first green check. Render no longer sees 15 minutes without inbound traffic, so the service stays awake; the database also keeps receiving queries, which avoids Supabase's 1-week inactivity pause.
8. Caveat: the single always-on service uses roughly 720–744 of the 750 free instance hours per month. Do not add a second always-on free service in the same workspace, or Render suspends all free services until the next month.

---

## 5. Post-deploy verification checklist (run on the live URL)

Until a row is actually run and its real output recorded, its status is **Not verified**. Do not report live results from local runs.

Set a shell variable first:

```bash
SERVICE_URL='https://<your-service>.onrender.com'
```

| # | Check | How to verify | Pass criteria | Status |
| --- | --- | --- | --- | --- |
| 1 | Health + cold start | `curl -si "$SERVICE_URL/api/health"` | HTTP `200`, JSON `{"status":"ok"}` | **Not verified** |
| 2 | SPA + cache headers | `curl -sD - -o /dev/null "$SERVICE_URL/"` and `.../matches/demo` | `200`, `Content-Type: text/html`, `Cache-Control: no-cache`; the page loads in a browser | **Not verified** |
| 3 | API/WS 404 contract | `curl -si "$SERVICE_URL/api/does-not-exist"` and `curl -si "$SERVICE_URL/ws"` | JSON error body `{error, code}` with HTTP `404` (not the SPA HTML) | **Not verified** |
| 4 | WebSocket live feed | Open `$SERVICE_URL` in a browser and watch the score/commentary; optionally run the 50-client harness (row 12) | Score and commentary advance about every 2.5 s; reconnecting keeps `seq` contiguous | **Not verified** |
| 5 | Seed login | Sign in with `fan@krikbuzz.local` and `admin@krikbuzz.local` using the passwords from Render → Environment | Both sign in; `/api/auth/me` returns the right user | **Not verified** |
| 6 | Signup + guest gates | Sign up a new fan in the UI; sign out; view the live page signed out; open Predictions, Chat and Ask while signed out | Guests see live score/stats; Predictions, Chat and Ask ask to sign in; signup/signin works | **Not verified** |
| 7 | Predictions + leaderboard | Sign in, place a pick for the next over; try a second pick for the same over | First pick `201`; second returns `409`; leaderboard shows the entry; scoring rules are 10/3/0 | **Not verified** |
| 8 | Chat moderation + rate limit | Post a normal message, a blocked term, then 6 messages quickly | Normal `201`; blocked `422 MODERATION_REJECTED`; 6th accepted-window message `429 RATE_LIMITED` with `Retry-After` | **Not verified** |
| 9 | Ask grounded + unsupported + limits | Ask "Who scored the most runs?" (or a similar supported question), an off-topic question, and invalid input | Supported answer `200` with proof balls; unsupported `200` with `supported:false, queryType:"unsupported"`; invalid `400 VALIDATION_ERROR`; over-limit `429` | **Not verified** |
| 10 | AI commentary (live providers) | With a Groq/Gemini key set, keep at least one browser tab open on the match; inspect WebSocket `ball` frames or commentary labels and Render logs. Close all tabs for a while and check logs | With ≥1 fan: guarded AI lines (`commentarySource:"ai"`) until free quota runs out, then template lines without gaps. With 0 fans: **no** LLM calls and template lines only | **Not verified** |
| 11 | Web Push wicket | With VAPID keys set: `curl -s "$SERVICE_URL/api/push/key"`, then allow notifications in a supported browser, sign in, and wait for/trigger a wicket (`POST /api/matches/demo/simulate` as admin can speed this up) | `/api/push/key` shows `enabled:true`; a wicket push notification arrives in the browser/OS | **Not verified** |
| 12 | 50-client load on live URL | From the repo on Node 22: `npm run loadtest -w server -- --base-url="$SERVICE_URL" --clients=50 --duration=15` | Exit code 0; `missed=0`, `duplicates=0`, `gaps=0`, reconnect `ok=true`; record latency in `LOAD_TEST.md` | **Not verified** |
| 13 | Retention | Automatic on the leader. On a fresh deploy there are not yet old completed cycles; after 24 h+ check in Supabase SQL editor that old completed cycles beyond the newest 3 are gone and `match_runtime.last_seq` kept increasing | No live/current cycle or `seq` reset; old completed cycles pruned | **Not verified** on live (covered by local integration tests) |
| 14 | Redis outage fallback | Single free Render instance does not exercise cross-instance traffic. Locally verified with two real instances while Redis was unreachable (see `README.md` / `LOAD_TEST.md`) | Two instances stay up, share events/presence via the Postgres outbox, no duplicates/gaps | **Not verified** on live (verified locally with 2 instances) |
| 15 | PWA + theme + offline snapshot | Browser: install prompt/service worker registered, switch light/dark, go offline and reload after a prior visit | PWA installable, theme persists, saved scorecard shown offline, auto-reconnect resumes with `since=lastSeq` | **Not verified** |

**Live checkout rule:** if a check fails, note the actual HTTP status/response and Render logs, fix the cause, redeploy (push to `main` auto-deploys), and re-run the check. Do not mark a row verified based on local tests.

---

## 6. Troubleshooting

- **Build fails:** Read the Render build log. Confirm the Blueprint uses `npm install --include=dev && npm run build` (the `--include=dev` flag is required because `NODE_ENV=production` is set). If the repo's `package-lock.json` is out of sync, run `npm install` locally and commit the lockfile change.
- **Start fails with `Invalid environment configuration`:** Check the Render Environment tab. `DATABASE_URL` must be set; `JWT_SECRET` must be at least 32 characters and not a placeholder; seed passwords must not contain `replace-with`. Blank optional values (for example `REDIS_URL=""`) are treated as unset.
- **Start fails during `db:setup`:** Usually a wrong/expired Supabase URI, missing `?sslmode=require`, or a paused Supabase project. Open Supabase → Connect → **Session pooler** and copy the URI again; resume the project if it is paused. Make sure it is not the transaction pooler (port 6543).
- **Service sleeps / first request takes ~1 minute:** That is Render's free idle spin-down (15 minutes without inbound traffic, including WebSocket messages on existing connections). Confirm the UptimeRobot monitor is running and green; open the page to wake the service.
- **Log says `Redis unavailable ... using Postgres outbox fallback`:** Expected when `REDIS_URL` is wrong, Redis is down, or the Upstash quota is exhausted. The app keeps working. Fix/remove `REDIS_URL` if it keeps logging; for a single instance you can simply unset it.
- **Commentary is always template:** Expected with no AI keys, after free AI quota runs out, or while every provider circuit is open. Check the Render logs for `[ai]` failure/fallback lines and confirm keys and default model names are current.
- **Push says `PUSH_NOT_CONFIGURED`:** Both `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` must be set; `/api/push/key` then returns `enabled:true`. Browsers also require HTTPS and notification permission.
- **WebSocket connect fails in the browser:** Open the page on the same `onrender.com` URL (same origin) so the browser uses `wss://<same-host>/ws`. If you add a custom domain or split the frontend to another origin, set `WEB_ORIGIN` to the exact browser origin and redeploy.

## 7. Local alternative configs in this repository

`Dockerfile`, `fly.toml` and `vercel.json` remain from an earlier Fly.io + Vercel setup. They are **not** the zero-budget target and were not deployed here. Use `render.yaml` for the free single-service deployment described above.

## 8. Secret handling

- Never commit `server/.env`, `.env` files, database URLs, API keys, VAPID private keys or JWT secrets. `.gitignore` excludes `.env`, `node_modules`, `dist`, `coverage` and logs; `server/.env.example` holds placeholders only.
- Never paste secrets in chat. Enter them directly in the Render Dashboard; view generated seed passwords there too.
- If a secret is ever committed or shared accidentally, rotate it at the provider right away.
