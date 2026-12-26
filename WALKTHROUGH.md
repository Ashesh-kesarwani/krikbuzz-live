# Krikbuzz Live — Technical Walkthrough

Simple-English notes that match the code in this repository. This covers what actually happens during a reconnect, how the AI is kept from inventing cricket facts, and what would break first if 100,000 fans connected at once. Where something has only been tested locally, it says so.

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
- The local 50-client load harness dropped one client, replayed 3 missed balls, then delivered 8 live balls after resume with 0 duplicates and 0 gaps (see `LOAD_TEST.md`).
- Not verified: reconnect behavior on a deployed server or real flaky mobile network.

---

## 2. How the AI is stopped from inventing stats

The core rule in this codebase: **the LLM never computes a number, never writes SQL, and never decides a cricket fact.** Deterministic code computes facts first; the AI may only rephrase them, and every AI output is checked before it can replace the template.

### 2.1 Ball commentary (`server/src/modules/ai/guards.ts`, `commentary/service.ts`)

1. Every delivery is stored and broadcast with deterministic template commentary (`commentarySource: 'template'`).
2. Only after the `ball` event is published does a background task ask the AI to rephrase that single delivery. AI failure, timeout, or an open circuit breaker never blocks or breaks the live feed.
3. `guardAiCommentary(raw, ballFacts)` accepts the AI line only if:
   - it is a single line, not empty, at most 220 characters, and contains no markdown characters (`* # ` _ >`);
   - every numeric token in the text is one of the delivery's own values: `runsBat`, `extraRuns`, `totalRuns`, `over`, or `ballInOver`;
   - every roster player/team name mentioned is one of `batter`, `bowler`, `nonStriker`, or `dismissedBatter` from that ball;
   - wicket wording appears on a wicket ball, and no "out/wicket/caught/lbw/..." claim appears on a non-wicket ball;
   - "wide" is claimed only when `extraType === 'wide'`; "no-ball" only when `extraType === 'noball'`;
   - "four"/"boundary" is claimed only when `runsBat >= 4`; "six"/"maximum" only when `runsBat === 6`;
   - explicit phrases like "3 runs" match `runsBat`, `extraRuns`, or `totalRuns` of the delivery.
4. If the guard fails, the rejected line is logged and the stored template commentary stays. If it passes, a `commentary` WebSocket event updates the client (only the matching `seq`, kept as `source: 'ai'`).

### 2.2 Innings summaries (`server/src/modules/summaries/service.ts`, `ai/guards.ts`)

1. When an innings ends, a deterministic template summary with **exactly 3 highlights** is stored immediately in `innings_summaries` and broadcast as a `summary` event (`source: 'template'`).
2. If AI is available, a background task asks for JSON with only two keys: `summary` and `highlights`.
3. `guardAiSummary(raw, facts)`:
   - strips an optional JSON code fence and parses strict JSON;
   - rejects extra keys; requires `summary` of 20–600 characters and exactly 3 highlights of 5–200 characters each;
   - collects every number and every roster/team name found in the SQL facts for that innings, and rejects the whole output if any number or known name in the summary/highlights is not in those facts.
4. A failed guard, timeout, or circuit breaker leaves the template summary in place. A passed upgrade is stored and broadcast as `source: 'ai'`, updating the existing summary on clients (newer `updatedAt` wins).

### 2.3 Ask the match (`server/src/modules/ask/service.ts`, `queries.ts`, `facts.ts`)

The Ask pipeline has five gates:

1. **Deterministic pre-check.** Predictions/betting/odds, other matches, weather, jokes, unrelated topics, prompt-injection phrases ("ignore instructions", "system prompt"), etc. are refused before any AI or SQL call. The response is HTTP 200 with `supported: false`, `queryType: "unsupported"`, `source: "rules"`, and empty proof balls.
2. **Constrained classifier.** If an AI client is available, it can only answer with a Zod-validated schema: either `unsupported` or one of nine fixed query types — `score`, `over_runs`, `top_scorer`, `top_bowler`, `boundaries`, `last_wicket`, `last_cycle_result`, `player_runs`, `player_wickets` — with strict, bounded parameters (for example over 1–20, player must be one of the 22 roster names, scope `1 | 2 | "cycle"`). Invalid JSON, schema failures, or AI errors fall back to the rule parser.
3. **Deterministic parser fallback.** `parseAskQuestion` handles supported English/Hinglish phrasings when there is no AI or the classifier fails. Unsupported statistics (powerplay, partnerships, dot balls, strike rate, comparisons, etc.) return `null` and therefore the unsupported response.
4. **Fixed parameterized SQL in one snapshot.** `resolveAskQuery` opens a `REPEATABLE READ` transaction and runs hand-written queries with bound parameters for that match and current cycle. There is no text-to-SQL. It returns the deterministic answer, structured `facts`, and `proof` balls from the same snapshot. Every number in the answer comes from these rows.
5. **Guarded phrasing.** Only if the classifier chose the query and there is data, the AI is given `{question, verifiedAnswer, facts}` and asked to rephrase. `guardAiPhrasing` then requires a single line, at most 500 characters, no markdown, and only numbers/names found anywhere in the grounding object (`facts`, `verifiedAnswer`, `proof`). If valid, `source: "ai"`; otherwise the deterministic answer is returned (`source: "template"` for classifier queries, `source: "rules"` for parser queries).

Other guards:

- **No key / `AI_PROVIDER=none`:** `AiClient.available` is false, so all three features use templates/rules only.
- **Circuit breaker:** after `AI_FAILURE_THRESHOLD` (default 3) consecutive failures, calls are skipped for `AI_COOLDOWN_MS` (default 30 s), then one half-open probe is allowed. Requests also abort after `AI_TIMEOUT_MS` (default 6 s).
- **Ask abuse controls:** per-IP fixed-window rate limit (default 30 requests per 60 s) returns HTTP 429 with `Retry-After`; malformed input returns HTTP 400 `VALIDATION_ERROR`. Unsupported questions are intentionally HTTP 200, not an error.
- **Chat moderation** is separate and deterministic-first: normalized word/leet/repeat/space-split checks run before any optional AI classifier; blocked messages return HTTP 422 and are never stored or counted by the rate limiter.

### What has been verified locally

Unit and integration tests cover guards, circuit breaker, template fallbacks, classifier validation/fallback, grounded Ask responses, refusals, proof balls, moderation and rate limits — with AI stubbed or disabled. Live calls to Groq/Gemini were **not** verified in this environment.

---

## 3. What breaks first at 100,000 fans?

This section is a code-based analysis, not a load-test result. The only load test run so far is 50 local WebSocket clients for 15 seconds (0 missed, 0 duplicates, 0 gaps; see `LOAD_TEST.md`). No 100,000-fan test has been run.

At 100,000 concurrent fans with the current design (two `shared-cpu-1x`, 512 MB Fly Machines), breakage would likely happen in this order:

### 1. WebSocket connections, memory, and per-socket work on each API Machine

- The `ws` server keeps one socket, one `RealtimeSession`, queues, and hub maps per fan. A 512 MB / 1 shared vCPU Machine will hit memory pressure, event-loop lag, or open-file limits long before 50,000 sockets each; a rough order of magnitude is thousands to low tens of thousands per process, but that is not measured here.
- Every event is serialized separately for every socket in `sendToSocket`: `ws.send(JSON.stringify(event))`. On top of that, `broadcastStats()` sends a fresh `stats` event to every stats-subscribed client on every live ball, every connection/disconnect, every snapshot, every presence heartbeat (3 s), and whenever the connected-fan count changes. With 100k fans, that is huge repeated JSON serialization and syscall overhead, and stats traffic can dwarf actual ball traffic.
- `broadcastStats()` loops over all sessions synchronously, which can block the event loop and delay the next ball or ping.
- **What would help:** serialize a ball/stat payload once and send the same string/buffer to all sockets; send stats only on a timer (or only when changed, throttled) instead of on every event; cap/streamline stats; use more, larger Machines or an edge WebSocket gateway; move away from one Node process per huge connection count; enable backpressure handling beyond the 1 MB close threshold.

### 2. PostgreSQL connection pool and query load

- Each API Machine has `DB_POOL_MAX=10` by default (max 50), so two instances give at most 20 pooled connections unless raised. Rest clients also hit Postgres directly.
- Every browser tab does an initial REST bootstrap of 4 calls: match, chat, both leaderboards. On a big spike, that is hundreds of thousands of queries, including leaderboard aggregations over `predictions`, and the pool queues for up to 10 s before failing.
- Every WebSocket connection and reconnect runs a `REPEATABLE READ` transaction (`getMatchSnapshot`) and queries historical balls in batches of up to 100. A mass reconnect (for example after a deploy) multiplies that at once.
- Only one simulator tick writes each ball, protected by a row lock, so write ordering stays correct; but the `balls` table grows forever because the demo loops endlessly (cycles never reset `seq`), so queries/replays and storage keep growing without retention.
- **What would help:** cache current match state/snapshot and leaderboards in Redis (invalidate on ball/settlement); reduce the 4-call bootstrap; add PgBouncer/Neon pooling and read replicas; batch/cap reconnect replay; archive old balls; raise pool sizes carefully.

### 3. Redis Pub/Sub, presence, and cross-instance fan-out

- Each API Machine subscribes to one Redis channel. Every ball/event must be received by every instance and then dispatched to all of that instance's sessions. Redis Pub/Sub itself is fast for small payloads, but under a mass reconnect or high event rate the single channel and per-instance async handlers become a shared dependency; if Redis slows or drops, instances stop seeing each other's events (local delivery still works because the bus delivers locally first).
- Presence sends a Redis message on every connect/disconnect (debounced 40 ms) and every 3 s per instance. That is small with two instances, but every presence change can trigger `broadcastStats()` across all sessions, combining with bottleneck #1.
- **What would help:** keep event volume low, avoid per-event presence/stat storms, shard channels by match/region, and monitor Redis latency. Horizontal scaling requires all instances to share the same Redis channel.

### 4. Push notification storm on a wicket (when Web Push is enabled)

- `PushService.notifyWicket` loads **all** `push_subscriptions` rows and sends to them with an unbounded `Promise.all` in the background. With 100k subscribers, one wicket creates 100k simultaneous HTTP requests and memory pressure. Even though it is not on the ball path, it can exhaust outbound sockets/memory on the API Machine.
- **What would help:** queue jobs, batch sends with concurrency limits, paginate subscriptions, and move push delivery to a dedicated worker.

### Lower risk for this scale, but worth noting

- Chat writes are serialized per user with a Postgres advisory lock and rate limited to 5 per 10 s; a 100k-fan chat burst is a database write problem, so keep `chat_messages` indexes and retention in mind.
- Predictions writes are one per user per over and settled per over with SQL updates; DB load grows with active predictors.
- The Ask rate limiter is in-memory per instance, so with two instances the effective limit is per-instance unless moved to Redis.

### Bottom line

At 100,000 fans, the first failure is almost certainly **connection/event-loop capacity and per-socket stats fan-out on the Node WebSocket servers**, not the cricket logic. After that, **Postgres pools and bootstrap/replay query volume** become the bottleneck, with **Redis fan-out/presence** and **unbounded Web Push fan-out** close behind. The current local evidence stops at 50 concurrent clients.

---

## Verified vs not verified (quick summary)

| Item | Status |
| --- | --- |
| Reconnect replay/gap/dedupe logic, local 50-client load | Verified locally (tests + harness) |
| AI guards/templates/Ask grounding with stubbed or absent AI | Verified locally (tests) |
| Live Groq/Gemini provider calls | Not verified |
| Deployed Fly/Vercel environment, Web Push delivery | Not verified / pending |
| 100,000-fan behavior | Not tested — analysis above only |
