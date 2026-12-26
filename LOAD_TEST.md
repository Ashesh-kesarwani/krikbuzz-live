# Krikbuzz Live — Load Test Results

## What is verified

### 50-client local WebSocket load + reconnect harness

Harness: `server/tests/load/wsLoad.ts` (`npm run loadtest -w server`).

It runs against a live server and measures:

- 50 concurrent WebSocket clients connected to `/ws?matchId=demo&since=<lastSeq>`
- every received ball: latency from server `publishedAt` to client receive time (p50/p95/p99/max)
- missed balls, duplicate sequence numbers, and sequence gaps per client
- reconnect flow: one client is dropped, waits for 3 missed balls, reconnects with `since=<lastSeq>`, verifies replay and continuation with no duplicates or gaps

Command used:

```bash
npm run loadtest -w server -- --base-url=http://127.0.0.1:4000 --clients=50 --duration=15
```

Environment: local API on `http://127.0.0.1:4000`, local PostgreSQL on port 5433, local Redis on port 6380, simulator producing one ball every 2500 ms. Run on 26 Dec 2026.

Result:

```text
[load] target=http://127.0.0.1:4000 clients=50 duration=15s baselineSeq=16186
[load] 50 clients connected and resumed from seq 16186
[load] reconnect client dropped at seq 16187; waiting for 3 missed balls…
[load] done: balls=12 latency(p50/p95/p99/max)=2/4/5/6 ms
[load] missed=0 (max/client 0) duplicates=0 gaps=0
[load] reconnect: ok=true replayed=3 liveAfterResume=8 dup=0 gaps=0
```

Structured result:

```json
{
  "baseUrl": "http://127.0.0.1:4000",
  "clients": 50,
  "durationSec": 15,
  "startSeq": 16186,
  "endSeq": 16198,
  "ballsDeliveredLive": 12,
  "latencyMs": {
    "samples": 601,
    "min": 0,
    "avg": 2.16,
    "p50": 2,
    "p95": 4,
    "p99": 5,
    "max": 6
  },
  "missedBalls": { "total": 0, "maxPerClient": 0, "clientsWithMisses": 0 },
  "duplicates": 0,
  "gaps": 0,
  "reconnect": {
    "ok": true,
    "missedWhileAway": 3,
    "replayedBalls": 3,
    "duplicates": 0,
    "gaps": 0,
    "resumedLastSeq": 16190,
    "liveAfterResume": 8
  }
}
```

Every client received all 12 live balls, with 0 misses/duplicates/gaps. The reconnect client replayed the 3 missed balls and then received 8 live balls after resume.

### Automated concurrency/consistency tests (local)

- `server/tests/integration/realtime.test.ts` (5 tests): WebSocket session lifecycle, replay, gap catch-up, invalid query handling, origin checks.
- `server/tests/integration/realtime-redis.test.ts` (2 tests): Redis Pub/Sub fan-out across two bus/hub instances delivers each event exactly once and aggregates connected fans across instances.
- `server/tests/integration/scheduler.test.ts` (3 tests, real PostgreSQL advisory locks): one simulator leader among competing instances, failover to standby with contiguous `seq` and preserved cadence, three-instance race.
- `server/tests/integration/simulator.test.ts` (7 tests): a full seeded T20 cycle completes with 244 deliveries, consistent scores, contiguous `seq`, and stored history (observed locally in under 1 second in the test environment).
- Chat/Ask abuse protection is covered by integration and unit tests: chat 5 accepted messages per rolling 10 s per user then 429 with `Retry-After`, moderation 422; Ask invalid input 400, public per-IP rate limit 429, unsupported question returns 200 `supported: false`.

### 50-client harness against a deployed URL

**Not verified.** No live deployment exists yet. Once deployed, the harness can be pointed at it with:

```bash
npm run loadtest -w server -- --base-url=https://<api-host> --clients=50 --duration=15
```

Do not treat local numbers as live/production numbers.

### 100,000 fans

**Not tested.** `WALKTHROUGH.md` explains what is expected to break first from reading the code (WebSocket memory/event-loop and stats fan-out, then Postgres pool/query load, then Redis/presence and unbounded Web Push fan-out). That is analysis, not measured data.
