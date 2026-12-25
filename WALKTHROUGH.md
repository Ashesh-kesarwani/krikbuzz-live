# Krikbuzz Live — Technical Walkthrough & Architecture Guide

---

## 1. Reconnect Replay & "What You Missed" Logic

In live sports apps, WebSocket disconnections due to flaky mobile networks are inevitable. Krikbuzz Live handles disconnections and reconnections without gaps, duplicates, or race conditions using a robust client-server state machine (`RealtimeSession` on server and `liveReducer` on web):

1. **Client Disconnect & Reconnect:**
   - When the WebSocket connection drops, the client enters `reconnecting` status while displaying the latest cached scorecard (saved in `localStorage` offline snapshot).
   - Upon reconnecting, the client sends `since=<lastSeq>` in the WebSocket URL parameters (`/ws?matchId=demo&since=14`).
2. **Server Replay Stream:**
   - The server queries PostgreSQL for all balls where `seq > lastSeq` and streams them immediately as historical balls (`replay: true`).
   - If a live ball is delivered while historical balls are replaying, the server queues or interleaves them strictly by `seq`.
3. **Resumed Handshake & Recap Banner:**
   - Once historical replay finishes, the server emits a `resumed` event containing `{ missed, lastSeq, state }`.
   - The client calculates `missed` balls and displays a dismissible **"What you missed"** banner showing a preview of the missed deliveries.
   - Concurrently, an auxiliary REST fetch refreshes chat, leaderboards, and summaries to ensure 100% state synchronization.

---

## 2. Anti-Hallucination Guardrails for AI Commentary & Ask

Large Language Models (LLMs) are notorious for hallucinating numbers, player names, and scores. Krikbuzz Live enforces strict deterministic guardrails:

- **AI Commentary Upgrades:**
  - Every ball is immediately shipped to clients using a deterministic template commentary (`commentary_source='template'`).
  - An asynchronous background worker calls the AI provider with only that specific ball's JSON data.
  - `guardAiCommentary` verifies that the AI output contains no forbidden words, stays within length bounds, and doesn't invent stats. If validation fails, the template commentary remains untouched.
- **AI Innings Summary Upgrades:**
  - Innings summaries are stored instantly with 3 key highlights when an innings ends.
  - AI-phrased summaries are strictly guarded: `guardAiSummary` parses the JSON output and verifies that all highlighted statistics (runs, wickets, top scorer, economy) match the exact database facts. Mismatches are rejected.
- **Ask the Match (Grounded Q&A):**
  - The public Ask endpoint (`POST /api/matches/:id/ask`) executes a deterministic pre-check.
  - An LLM classifier (or rule-based parser fallback) selects a Zod-validated query type and constrained parameters.
  - **Fixed SQL Switch:** The actual data is computed exclusively via parameterized SQL queries against the database (e.g. `getMatchScore`, `getTopScorer`, `getBoundariesCount`).
  - **Proof & Phrasing:** The LLM is only allowed to phrase the retrieved SQL facts into natural language. A numeric allowlist guard verifies that any number or player name mentioned in the AI phrasing exists in the SQL fact result. If the guard fails or the AI hallucinates, the system falls back to a deterministic template answer.

---

## 3. Scaling Analysis: What Breaks First at 100k Fans?

If Krikbuzz Live experiences a sudden surge to 100,000 concurrent live fans, components will fail in a predictable sequence:

1. **First Bottleneck: WebSocket Connection Limit on Single Node (Approx. 15k–25k connections)**
   - *What happens:* A single Node.js process running `ws` will hit file descriptor limits (EMFILE) and memory pressure (each WS connection holds socket buffers and presence heartbeat intervals).
   - *Mitigation:* Horizontal scaling behind an AWS ALB or Fly.io load balancer with sticky sessions, backed by Upstash Redis pub/sub for cross-instance message broadcast.
2. **Second Bottleneck: PostgreSQL Connection Pool Exhaustion (Approx. 50k requests / REST traffic spike)**
   - *What happens:* REST endpoints (`/api/matches`, `/api/leaderboard`, `/api/chat`) querying Postgres directly will exhaust the default connection pool (`max: 20`), causing request queuing and 504 Gateway Timeouts.
   - *Mitigation:* Read replicas, aggressive Redis caching for leaderboards and static match details, and connection pooling via PgBouncer.
3. **Third Bottleneck: Redis Pub/Sub Broadcast Fan-out (Approx. 80k+ active ball deliveries)**
   - *What happens:* Publishing every ball event across Redis to 100k connected clients creates high CPU utilization in Node event loops during JSON serialization.
   - *Mitigation:* Offload client fan-out to edge WebSocket gateways or Cloudflare Workers / Durable Objects, caching the serialized JSON buffer once per ball instead of serializing 100k times.
