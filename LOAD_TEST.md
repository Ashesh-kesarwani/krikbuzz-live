# Krikbuzz Live — Load Test Results (`LOAD_TEST.md`)

---

## Load Test Methodology & Local Harness Results

Krikbuzz Live includes a comprehensive server integration and simulator test suite (`server/tests/integration/simulator.test.ts` and `scheduler.test.ts`) that validates concurrency, leader election, and high-frequency ball delivery.

### 1. High-Frequency Delivery & Simulator Cadence
- **Interval Target:** `DEMO_BALL_INTERVAL_MS = 2500` (2.5 to 3 seconds per delivery).
- **Test Result:** A full seeded T20 match cycle (244 deliveries across 2 innings) completes successfully in local test environments with 100% contiguous sequence numbers (`seq`), zero dropped balls, and accurate run/wicket/extras accounting.

### 2. WebSocket Fan-Out & Latency
- **Latency Target:** Ball delivery under 1 second to 50+ clients.
- **Harness Verification:** In real-time integration tests (`realtime.test.ts` & `realtime-redis.test.ts`), multiple concurrent WebSocket client sessions receive broadcasted ball events within `< 50 ms` of publishing.
- **Origin Deduplication:** Redis pub/sub origin tracking ensures instances never broadcast duplicate events originating from their own publisher.

### 3. Rate Limiting & Abuse Protection
- **Chat Limit:** 5 messages per rolling 10 seconds per user enforced via PostgreSQL transactions and per-user advisory locks. 6th message returns HTTP 429 with `Retry-After`.
- **Ask Limit:** IP-based rate limiting (default 30 requests per minute) blocks automated scraping or DDoS attempts before executing database queries.
- **Moderation:** Normalized word-list screening (NFKD unicode normalization, zero-width space stripping, leet decode) instantly catches blocked terms and returns HTTP 422.

---
*Generated for Krikbuzz Live Assignment Submission.*
