# Krikbuzz Live — Technical Walkthrough

Simple-English notes that match the code in this repository. This covers what actually happens during a reconnect, how the AI is kept from inventing cricket facts, how the app survives a Redis outage, how very old simulator cycles are pruned, and what would break first if 100,000 fans connected at once. Where something has only been tested locally, it says so.

---

## 1. Reconnect replay: how no ball is missed or shown twice

### The problem

A phone loses signal for 8 seconds during a 2.5-second live feed. When it comes back, it should see the 3 missed balls once, in order, and continue with the next live ball without a gap or a duplicate.

### Server side (`server/src/realtime/session.ts` and `hub.ts`)

1. **The socket opens with a cursor.** The client connects to `/ws?matchId=demo&since=<lastSeq>` where `since` is the last ball sequence number it already has. `since=0` means "from the start". Invalid or oversized values are rejected with an `error` event and close code `1008`.
2. **The session is registered before replay starts.** `RealtimeHub` adds the new `RealtimeSession` to the match's session set first, then calls `session.start()`. Any live event published from that moment is either buffered (while replaying) or queued (after replay), so nothing can slip between the snapshot and the live stream.
3. **The snapshot fixes the replay boundary.** `start()` opens a `REPEATABLE READ` transaction and calls `getMatchSnapshot`, which reads the current match state and `match_runtime.last_seq` from the same consistent database snapshot. That `snapshotLastSeq` is the boundary. A `since` ahead of the snapshot is clamped back to `snapshotLastSeq`.
4. **Missed balls are read from PostgreSQL in batches.** `fetchRange` calls `listBallsInRange(matchId, afterSeq, snapshotLastSeq, 100)` repeatedly. Each stored ball is sent as a `ball` event with `replay: true` and no full match state. The loop stops at `snapshotLastSeq` and counts `missed`.
5. **`resumed` is sent.** The server sends `{type:"resumed", missed, lastSeq, state}` using the state from the snapshot. The client now has one authoritative scorecard.
6. **Buffered live events are drained.** Events collected during replay are processed in arrival order. For each `ball`:
   - `seq <= lastSentSeq` → dropped (duplicate/older than the boundary),
   - `seq == lastSentSeq + 1` → sent,
   - `seq > lastSentSeq + 1` → gap detected, so `catchUpTo(seq - 1)` reads the missing stored balls from PostgreSQL first, then the event is sent.
   Non-ball events (commentary, chat, leaderboard, summary, etc.) are passed through.
7. **State becomes `live`.** From then on, live events go straight into the ordered per-session queue (`this.queue`), one after another. If the socket closes, the session is marked closed and removed; its buffer is cleared.

The server session state is one of `replaying`, `live`, `closed`.

Live events reach a session's instance through the event bus. With Redis healthy that is Redis Pub/Sub; if Redis is down or not configured for cross-instance traffic, the same events arrive through the PostgreSQL `realtime_events` outbox (section 3). The replay and gap-fill logic above is unchanged either way, so an event that arrives a little later from the outbox is either sent in order or filled in from PostgreSQL first.

### Client side (`web/src/hooks/useLiveMatch.ts` and `web/src/lib/liveState.ts`)

- The live reducer tracks `lastSeq`, `balls` (deduplicated by `seq`, capped at 120), `live` match state, and `pendingReplay`.
- On the first connection the client starts with `since=lastSeq` from saved state, opens the socket, sends `subscribe_stats`, and sends a `ping` every 5 seconds for latency (`pong` gives RTT).
- If the socket closes while the browser is online, it reconnects with exponential backoff: `500 ms × 2^attempt`, capped at `8000 ms`, plus up to 250 ms jitter. `attempt` resets on open. The browser's `online` / `offline` events also trigger reconnect or offline state.
- On reconnect (`hasConnected` was true or `lastSeq > 0`), the client sets `pendingReplay`. While `pendingReplay` is true, incoming `replay: true` balls are also collected in `recapBuffer` (last 12). When `resumed` arrives, if `missed > 0`, the reducer stores a `recap` with the last 6 buffered balls for the dismissible "What you missed" banner. Normal live balls from before are not put into the recap.
- On every `resumed`, the hook also refreshes auxiliary data from REST: match details, chat history, and both leaderboards (all-time and current cycle). Live balls stay deduplicated by `seq` even if REST and WebSocket overlap.
- Once hydrated, the latest scorecard, last 40 balls, summaries, leaderboards, and last 30 chat messages are saved to `localStorage` as an offline snapshot. If the app loads offline with a saved snapshot, it shows that snapshot; otherwise it shows an unavailable state with a retry button.
- Slow WebSocket consumers (`bufferedAmount > 1,000,000` bytes) are closed by the server with code `1013`; the client then reconnects with `since=lastSeq` and catches up through the same replay path.

### What has been verified locally

- Server integration tests cover replay, deduplication, and reconnect ordering with real PostgreSQL/Redis.
- Web reducer tests cover duplicate `seq`, recap building, and reconnect actions.
- The local 50-client load harness dropped one client, replayed 3 missed balls, then delivered 8 live balls after resume with 0 duplicates and 0 gaps. This held on the simulator leader **and** on the non-leader while Redis was deliberately unreachable (see `LOAD_TEST.md`).
- Not verified: reconnect behavior on a deployed URL or real flaky mobile network.

---

## 2. How the AI is stopped from inventing stats

The core rule in this codebase: **the LLM never computes a number, never writes SQL, and never decides a cricket fact.** Deterministic code computes facts first; the AI may only rephrase them, and every AI output is checked before it can replace the template.

### 2.1 Ball commentary (`server/src/modules/ai/guards.ts`, `commentary/service.ts`, `simulator/publisher.ts`)

1. Every delivery is committed to PostgreSQL with deterministic template commentary (`commentary_source = 'template'`).
2. `publishBallResult` checks how many fans are connected right now (`viewers = hub.connectedFans`):
   - **Zero connected fans:** no LLM call is made at all. The stored template line is published.
   - **At least one connected fan**, AI available, and the ball still has template commentary: the publisher awaits `generateGuardedBallCommentary` before broadcasting the `ball` event. The prompt contains only that delivery's data (innings, over, ball in over, batter, bowler, runs, extras, wicket, dismissed batter) — no score, teams or history. The total time budget for this step is `BALL_AI_TIMEOUT_MS` (default **2000 ms**), shared across provider attempts.
3. **Provider chain.** `AI_PROVIDER=auto` tries **Groq** (`openai/gpt-oss-20b` by default) first, then **Gemini** (`gemini-3.5-flash-lite` by default). Each provider has its own circuit breaker (`AI_FAILURE_THRESHOLD=3` consecutive failures, `AI_COOLDOWN_MS=30000`). A failed or open-circuit provider is skipped; the remaining budget is passed to the next attempt. If every provider fails, times out or is open, the template is kept.
4. **The guard** accepts an AI line only if:
   - it is a single line, not empty, at most 220 characters, and contains no markdown characters (`*`, `#`, `_`, `>`, backticks, etc.);
   - every numeric token in the text is one of the delivery's own values: `runsBat`, `extraRuns`, `totalRuns`, `over`, or `ballInOver`;
   - every roster player/team name mentioned is one of `batter`, `bowler`, `nonStriker`, or `dismissedBatter` from that ball;
   - wicket wording appears on a wicket ball, and no "out/wicket/caught/lbw/..." claim appears on a non-wicket ball;
   - "wide" is claimed only when `extraType === 'wide'`; "no-ball" only when `extraType === 'noball'`;
   - "four"/"boundary" is claimed only when `runsBat >= 4`; "six"/"maximum" only when `runsBat === 6`;
   - explicit phrases like "3 runs" match `runsBat`, `extraRuns`, or `totalRuns` of the delivery.
5. **Inline swap before broadcast.** If the guard passes, the server updates the ball row only while it still holds template text (`UPDATE ... WHERE match_id = ... AND seq = ... AND commentary_source = 'template'`), swaps the AI text into the ball and the match-state copies (`lastBall`, `thisOver`), and only then publishes the `ball` event with `commentarySource: "ai"`. A concurrent `/simulate` call can never overwrite an already-upgraded line. The deterministic template is the fallback on any failure, timeout, quota error or guard rejection.
6. **No separate live `commentary` event.** Because the AI line is attached to the `ball` event itself, clients render it with the ball. The older template-first helper `upgradeBallCommentary()` remains for explicit callers/tests and emits a `commentary` event; live publishing no longer uses it.

**Trade-off to understand:** while fans are connected, each ball waits up to ~2 s for the AI call before it is broadcast. The simulator still keeps its 2.5 s cadence based on the last ball's timestamp, so a slow provider can reduce the gap before the next ball but cannot stall the loop forever. Free AI quotas are far below 24×7 ball-by-ball coverage (~34,560 balls/day); after quota is exhausted the app intentionally runs on templates while still delivering every ball.

### 2.2 Innings summaries (`server/src/modules/summaries/service.ts`, `ai/guards.ts`)

1. When an innings ends, a deterministic template summary with **exactly 3 highlights** is stored immediately in `innings_summaries` and broadcast as a `summary` event (`source: 'template'`).
2. Only if fans are watching and AI is available, a background task asks for JSON with only two keys: `summary` and `highlights` (same total timeout budget, `AI_TIMEOUT_MS=6000` across providers).
3. `guardAiSummary(raw, facts)`:
   - strips an optional JSON code fence and parses strict JSON;
   - rejects extra keys; requires `summary` of 20–600 characters and exactly 3 highlights of 5–200 characters each;
   - collects every number and every roster/team name found in the SQL facts for that innings, and rejects the whole output if any number or known name in the summary/highlights is not in those facts.
4. A failed guard, timeout, quota error, open circuit or `source` already upgraded leaves the template summary in place. A passed upgrade updates the row only while it is still `template`, then broadcasts the stored summary as `source: 'ai'` (clients accept the newer `updatedAt`).

### 2.3 Ask the match (`server/src/modules/ask/service.ts`, `queries.ts`, `facts.ts`)

The Ask pipeline has five gates:

1. **Deterministic pre-check.** Predictions/betting/odds, other matches, weather, jokes, unrelated topics, prompt-injection phrases ("ignore instructions", "system prompt"), etc. are refused before any AI or SQL call. The response is HTTP 200 with `supported: false`, `queryType: "unsupported"`, `source: "rules"`, and empty proof balls.
2. **Constrained classifier.** If an AI client is available, it can only answer with a Zod-validated schema: either `unsupported` or one of nine fixed query types — `score`, `over_runs`, `top_scorer`, `top_bowler`, `boundaries`, `last_wicket`, `last_cycle_result`, `player_runs`, `player_wickets` — with strict, bounded parameters (for example over 1–20, player must be one of the 22 roster names, scope `1 | 2 | "cycle"`). Invalid JSON, schema failures, or AI errors fall back to the rule parser.
3. **Deterministic parser fallback.** `parseAskQuestion` handles supported English/Hinglish phrasings when there is no AI or the classifier fails. Unsupported statistics (powerplay, partnerships, dot balls, strike rate, comparisons, etc.) return `null` and therefore the unsupported response.
4. **Fixed parameterized SQL in one snapshot.** `resolveAskQuery` opens a `REPEATABLE READ` transaction and runs hand-written queries with bound parameters for that match and current cycle. There is no text-to-SQL. It returns the deterministic answer, structured `facts`, and `proof` balls from the same snapshot. Every number in the answer comes from these rows.
5. **Guarded phrasing.** Only if the classifier chose the query and there is data, the AI is given `{question, verifiedAnswer, facts}` and asked to rephrase. `guardAiPhrasing` then requires a single line, at most 500 characters, no markdown, and only numbers/names found anywhere in the grounding object (`facts`, `verifiedAnswer`, `proof`). If valid, `source: "ai"`; otherwise the deterministic answer is returned (`source: "template"` for classifier queries, `source: "rules"` for parser queries).

Other guards:

- **No key / `AI_PROVIDER=none`:** `AiClient.available` is false, so all three features use templates/rules only.
- **Circuit breaker + fallback chain:** Groq and Gemini each have their own breaker; after `AI_FAILURE_THRESHOLD` (default 3) consecutive failures for that provider, calls to it are skipped for `AI_COOLDOWN_MS` (default 30 s), then one half-open probe is allowed. Each `complete()` call shares one deadline (`AI_TIMEOUT_MS`, default 6 s; `BALL_AI_TIMEOUT_MS`, default 2 s for ball commentary) across attempts.
- **Ask abuse controls:** per-IP fixed-window rate limit (default 30 requests per 60 s) returns HTTP 429 with `Retry-After`; malformed input returns HTTP 400 `VALIDATION_ERROR`. Unsupported questions are intentionally HTTP 200, not an error.
- **Chat moderation** is separate and deterministic-first: normalized word/leet/repeat/space-split checks run before any optional AI classifier; blocked messages return HTTP 422 and are never stored or counted by the rate limiter.

### What has been verified locally

Unit and integration tests cover guards, provider fallback order (Groq → Gemini), independent per-provider circuit breakers, the total per-call timeout budget, template fallbacks, viewer-aware gating, classifier validation/fallback, grounded Ask responses, refusals, proof balls, moderation and rate limits — with AI stubbed or disabled. **Live calls to Groq/Gemini were not verified** in this environment and remain **Not verified** on the deployed URL.

---

## 3. Redis outage fallback (G1) and safe data retention

### 3.1 Event bus: fast path + PostgreSQL outbox (`server/src/realtime/bus.ts`)

- **No `REDIS_URL`:** `MemoryEventBus` is used. It dispatches events to local WebSocket sessions and ignores `presence` events (nothing to aggregate across processes). This is the normal zero-budget single-Render-instance mode.
- **`REDIS_URL` set:** `RedisEventBus` is used for multi-instance fan-out.
  - `publish(event)` first delivers to local listeners, then inserts a row into `realtime_events` (event id, channel, origin instance, JSON event), then publishes an envelope to Redis **only if** the publisher connection is `ready`. A Redis error is logged once and never rejects the publish.
  - Each instance has a subscriber on the configured channel (`REDIS_CHANNEL`, default `krikbuzz:events`). Remote envelopes are delivered through `deliverRemote`, which skips any envelope id already seen (in-memory FIFO set of the last 5000 ids).
  - Each instance also polls the `realtime_events` outbox every **300 ms** (`SELECT ... WHERE channel = $1 AND id > $2 ORDER BY id ASC LIMIT 200`), starting from the max id captured at startup. Own-origin rows are skipped, and rows from other instances go through the same `deliverRemote` dedupe set. That is how **presence** (connect/disconnect/heartbeat) and live events still cross instances when Redis is down or absent.
  - **Startup never fails because of Redis.** `start()` initializes the outbox cursor first, then tries to connect Redis in the background with a 2 s connect timeout and retry backoff capped at 5 s. If Redis is unreachable, the bus stays up on the outbox path; ioredis keeps reconnecting and re-subscribes when Redis becomes ready.
  - If PostgreSQL itself is unavailable, the publish still delivers locally and logs once; the outbox poll retries. Outbox rows older than **15 minutes** are cleaned every 60 s.
  - When Redis comes back, both paths can briefly deliver the same event; the event-id dedupe set drops the duplicate, and sessions still protect ordering/dedupe by `seq`.

**Local verification (real processes, Redis deliberately unreachable):** with built server instances on `:4101` and `:4102`, both using `REDIS_URL=redis://127.0.0.1:6399` and the default channel:

- both instances started without errors and logged the Postgres outbox fallback;
- one WebSocket client on each instance saw `connectedFans=2` (presence aggregated through the outbox);
- two consecutive live balls were delivered **once each** to both clients, in order, with no duplicates or gaps (template commentary, since AI was disabled);
- `/api/health` returned `{"status":"ok"}` and `/` returned the built SPA HTML on both;
- the 50-client harness run against the non-leader passed with 0 missed/duplicates/gaps and a working 3-ball reconnect replay, adding roughly 118–290 ms latency from the 300 ms outbox poll (see `LOAD_TEST.md`).

**Not verified:** real two-instance Redis-down behaviour on Render. Two always-on free Render services would exceed the 750 h/month allowance, so the cloud plan uses one service; the fallback is covered by the local two-instance run and automated tests.

### 3.2 Retention: delete only very old completed cycles (`server/src/modules/simulator/retention.ts`)

`cleanupOldCycles()` deletes a cycle only when **all** of these hold:

- `cycles.status = 'completed'` (live cycles are never candidates);
- the cycle is **not** `match_runtime.current_cycle_id` for its match;
- it is beyond the newest `CYCLE_RETENTION_KEEP` (default **3**) completed cycles for that match, ranked by `completed_at DESC, id DESC`;
- `completed_at` is older than `now() - CYCLE_RETENTION_HOURS` (default **24 h**).

The cleanup runs in one transaction under a transaction advisory lock (`krikbuzz:cycles:retention`) so concurrent callers serialize. Deletes cascade to that cycle's innings, balls, predictions and innings summaries. Chat, users, matches, the active/current cycle and `match_runtime.last_seq` are never touched — so the simulator's `seq` keeps increasing and the loop does not reset. Only the simulator **leader** runs retention: once when it acquires leadership and then every `CYCLE_CLEANUP_INTERVAL_MS` (default **10 min**). Integration tests cover deleting old completed cycles (children removed, recent + live + current kept, `seq` continues), protecting a completed cycle still referenced by `match_runtime.current_cycle_id`, and the leader's run-on-leadership + interval scheduling.

---

## 4. What breaks first at 100,000 fans?

This section is a code-based analysis, not a load-test result. The load tests run so far are 50 local WebSocket clients for 15 seconds in a single instance (0 missed, 0 duplicates, 0 gaps) and the same 50-client harness against a second local instance while Redis was unreachable (same zero-error result, ~118–290 ms extra latency). No 100,000-fan test has been run.

At 100,000 concurrent fans on the zero-budget target (one Render free instance: **0.1 CPU / 512 MB RAM**; Supabase Free database), breakage would likely happen in this order:

### 1. WebSocket connections, memory, and per-socket work on the Node process

- The `ws` server keeps one socket, one `RealtimeSession`, queues, and hub maps per fan. A 512 MB / 0.1 CPU instance will hit memory pressure, event-loop lag, or open-file limits long before 50,000 sockets; even 5,000–10,000 concurrent sockets on a free instance is optimistic and would be measured first in practice (not measured here).
- Every event is serialized separately for every socket in `sendToSocket`: `ws.send(JSON.stringify(event))`. On top of that, `broadcastStats()` sends a fresh `stats` event to every stats-subscribed client on every live ball, every connection/disconnect, every snapshot, every presence heartbeat (3 s), and whenever the connected-fan count changes. With 100k fans, that is huge repeated JSON serialization and syscall overhead, and stats traffic can dwarf actual ball traffic.
- `broadcastStats()` loops over all sessions synchronously, which can block the event loop and delay the next ball or ping.
- **What would help:** serialize a ball/stat payload once and send the same string/buffer to all sockets; send stats only on a timer (or only when changed, throttled) instead of on every event; cap/streamline stats; run more/larger instances or an edge WebSocket gateway; enable explicit backpressure handling beyond the 1 MB close threshold.

### 2. PostgreSQL pool, outbox, and query load

- Each instance has `DB_POOL_MAX=10` by default (max 50), and Supabase Free is a shared small database. All REST clients also hit PostgreSQL directly.
- Every event published on the bus — ball, chat, predictions_settled, leaderboard, summary, presence — is written as a row in `realtime_events` even when Redis is healthy, and each instance polls that table every 300 ms. At two instances and one ball per 2.5 s, this is low; with many chatty instances or a presence storm it adds sustained insert + poll traffic on the same free database. Outbox rows are pruned after 15 minutes.
- Every browser tab does an initial REST bootstrap of 4 calls (match, chat, both leaderboards). On a big spike that is hundreds of thousands of queries, including leaderboard aggregations over `predictions`; the pool queues for up to 10 s before failing.
- Every WebSocket connection and reconnect runs a `REPEATABLE READ` transaction (`getMatchSnapshot`) and queries historical balls in batches of up to 100. A mass reconnect (for example after a deploy or when the free service wakes up) multiplies that at once.
- Retention now bounds growth: completed cycles older than 24 h beyond the newest 3 are pruned, so the `balls`/`predictions` tables no longer grow forever. The live cycle and its 244-ish deliveries, plus up to 3 recent completed cycles, remain — and chat messages and user rows are never pruned.
- **What would help:** cache current match state/snapshot and leaderboards in Redis (invalidate on ball/settlement); reduce the 4-call bootstrap; use a larger database plan / PgBouncer and read replicas; batch/cap reconnect replay; prune chat history; raise pool sizes carefully.

### 3. Redis Pub/Sub and presence at scale

- With Redis healthy, each instance subscribes to one channel and dispatches every ball/event to its local sessions. Redis Pub/Sub itself is fast for small payloads, but under a mass reconnect or high event rate the single channel and per-instance async handlers become a shared bottleneck.
- If Redis slows or drops, the Postgres outbox keeps the app working, but it adds polling latency (about 118–290 ms p50–max for the ball path in the local 50-client non-leader run) and puts extra read/write load on PostgreSQL. On Upstash Free, the 500K commands/month quota can be reached by long-running multi-instance traffic; the fallback is automatic.
- Presence publishes on connect/disconnect (debounced 40 ms) and every 3 s per instance; every presence change can trigger `broadcastStats()` across all local sessions, combining with bottleneck #1.
- **What would help:** keep event volume low, avoid per-event presence/stat storms, shard channels by match/region, and monitor Redis latency. Horizontal scaling still requires all instances to share the same Redis channel or outbox channel.

### 4. Push notification storm on a wicket (when Web Push is enabled)

- `PushService.notifyWicket` loads **all** `push_subscriptions` rows and sends to them with an unbounded `Promise.all` in the background. With 100k subscribers, one wicket creates 100k simultaneous HTTP requests and memory pressure. Even though it is not on the ball path, it can exhaust outbound sockets/memory on the API instance.
- **What would help:** queue jobs, batch sends with concurrency limits, paginate subscriptions, and move push delivery to a dedicated worker.

### Lower risk for this scale, but worth noting

- Chat writes are serialized per user with a Postgres advisory lock and rate limited to 5 per 10 s; a 100k-fan chat burst is a database write problem, so keep `chat_messages` indexes and retention in mind.
- Predictions writes are one per user per over and settled per over with SQL updates; DB load grows with active predictors.
- The Ask rate limiter is in-memory per instance, so with two instances the effective limit is per-instance unless moved to Redis.

### Bottom line

At 100,000 fans, the first failure is almost certainly **connection/event-loop capacity and per-socket stats fan-out on the Node WebSocket process** (much sooner on the 0.1 CPU / 512 MB free instance). After that, **Postgres pool and bootstrap/replay/outbox query volume** become the bottleneck, with **Redis fan-out/presence** and **unbounded Web Push fan-out** close behind. A Redis outage no longer takes multi-instance delivery down, but it shifts load and latency to PostgreSQL. The current local evidence stops at 50 concurrent clients.

---

## Verified vs not verified (quick summary)

| Item | Status |
| --- | --- |
| Reconnect replay/gap/dedupe logic, local 50-client load (leader + non-leader) | Verified locally (tests + harness) |
| Two real local instances with Redis unreachable (outbox events + presence) | Verified locally |
| Retention deletes only old completed cycles, never live/current, keeps `seq` increasing | Verified locally (integration tests) |
| AI guards/templates/viewer-aware gating/fallback chain/Ask grounding with stubbed or absent AI | Verified locally (tests) |
| Live Groq/Gemini provider calls | **Not verified** |
| Deployed Render/Supabase URL, SPA hosting, live Redis | **Not verified / pending** |
| Real Web Push delivery | **Not verified** |
| Two-instance Redis-down on live cloud | **Not verified** (single free Render service) |
| 100,000-fan behavior | **Not tested** — analysis above only |
