# Krikbuzz Live — Load and Resilience Test Results

All results below are **local runs on 26–27 Dec 2026**. Nothing here has been run against a deployed URL yet; see the live-URL section at the bottom.

## Harness

`server/tests/load/wsLoad.ts` (`npm run loadtest -w server`). Run it against any live server with Node 22:

```bash
npm run loadtest -w server -- --base-url=http://127.0.0.1:4000 --clients=50 --duration=15
```

It:

- opens 50 concurrent WebSocket clients on `/ws?matchId=demo&since=<lastSeq>`;
- measures every received live ball: latency from server `publishedAt` to client receive time (p50/p95/p99/max);
- counts missed balls, duplicate sequence numbers, and sequence gaps **per client**;
- drops one client, waits for 3 missed balls, reconnects it with `since=<lastSeq>`, and verifies the replay plus continued live balls with no duplicates or gaps;
- prints a `RESULT_JSON` line and exits non-zero if any client misses a ball or sees a duplicate/gap, or if the reconnect check fails.

---

## 1. Local 50-client run on one instance (Redis available)

Environment: local API on `http://127.0.0.1:4000`, local PostgreSQL on port 5433, local Redis on port 6380, simulator producing one ball every 2500 ms. Run on 26 Dec 2026.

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
  "latencyMs": { "samples": 601, "min": 0, "avg": 2.16, "p50": 2, "p95": 4, "p99": 5, "max": 6 },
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

Every client received all 12 live balls with 0 misses, 0 duplicates and 0 gaps. The reconnecting client replayed the 3 missed balls and then received 8 live balls.

---

## 2. Real two-instance run with Redis deliberately unreachable (G1 + Redis-down fallback)

Setup: built production server (`node dist/index.js`) started twice from the repository with:

- instance A on `:4101`, instance B on `:4102`;
- `REDIS_URL=redis://127.0.0.1:6399` (nothing listening) on both, so both used the same default channel (`krikbuzz:events`);
- local PostgreSQL on port 5433; `AI_PROVIDER=none` (no AI calls, template commentary);
- the earlier local `:4000` dev server was stopped so only one simulator leader ran.

### 2.1 Startup, presence, and event delivery

Done with a small WebSocket probe (one client on each instance, both `subscribe_stats`, then watching at least two fresh live balls):

- **Both instances started without errors** and logged the Postgres outbox fallback instead of failing on Redis.
- Both clients reported `connectedFans=2` via `stats` (presence aggregated across the two instances through the `realtime_events` outbox).
- Two consecutive live balls (seq `24856`, `24857`) were delivered **once each** to both clients, in order, with 0 duplicates and 0 gaps; commentary was template (`commentarySource: "template"`).
- `/api/health` returned `{"status":"ok"}` on both, and `/` returned the built SPA HTML with HTTP 200.

### 2.2 50-client harness against the simulator leader (`:4101`, Redis still down)

```text
[load] target=http://127.0.0.1:4101 clients=50 duration=15s baselineSeq=24859
[load] 50 clients connected and resumed from seq 24859
[load] reconnect client dropped at seq 24861; waiting for 3 missed balls…
[load] done: balls=13 latency(p50/p95/p99/max)=1/3/4/5 ms
[load] missed=0 (max/client 0) duplicates=0 gaps=0
[load] reconnect: ok=true replayed=3 liveAfterResume=8 dup=0 gaps=0
RESULT_JSON {"baseUrl":"http://127.0.0.1:4101","clients":50,"durationSec":15,"startSeq":24859,"endSeq":24872,"ballsDeliveredLive":13,"latencyMs":{"samples":651,"min":0,"avg":1.53,"p50":1,"p95":3,"p99":4,"max":5},"missedBalls":{"total":0,"maxPerClient":0,"clientsWithMisses":0},"duplicates":0,"gaps":0,"reconnect":{"ok":true,"missedWhileAway":3,"replayedBalls":3,"duplicates":0,"gaps":0,"resumedLastSeq":24864,"liveAfterResume":8}}
```

### 2.3 50-client harness against the non-leader (`:4102`, Redis still unreachable — events arrive through the Postgres outbox poll)

```text
[load] target=http://127.0.0.1:4102 clients=50 duration=15s baselineSeq=24875
[load] 50 clients connected and resumed from seq 24875
[load] reconnect client dropped at seq 24876; waiting for 3 missed balls…
[load] done: balls=12 latency(p50/p95/p99/max)=118/289/290/290 ms
[load] missed=0 (max/client 0) duplicates=0 gaps=0
[load] reconnect: ok=true replayed=3 liveAfterResume=8 dup=0 gaps=0
RESULT_JSON {"baseUrl":"http://127.0.0.1:4102","clients":50,"durationSec":15,"startSeq":24875,"endSeq":24887,"ballsDeliveredLive":12,"latencyMs":{"samples":601,"min":25,"avg":147.49,"p50":118,"p95":289,"p99":290,"max":290},"missedBalls":{"total":0,"maxPerClient":0,"clientsWithMisses":0},"duplicates":0,"gaps":0,"reconnect":{"ok":true,"missedWhileAway":3,"replayedBalls":3,"duplicates":0,"gaps":0,"resumedLastSeq":24879,"liveAfterResume":8}}
```

**What this shows:** with Redis down, the non-leader still delivered every ball and presence update to its clients through the 300 ms Postgres outbox poll — no misses, duplicates or gaps, and reconnect replay (which always reads PostgreSQL) worked. The cost is latency: about 118 ms p50 / 290 ms max for a ball on that instance, versus single-digit milliseconds on the leader. This is a local two-process result, not a cloud result.

---

## Automated concurrency/consistency tests (local)

- `server/tests/integration/realtime.test.ts`: WebSocket session lifecycle, replay, gap catch-up, invalid query handling, origin checks.
- `server/tests/integration/realtime-redis.test.ts`: Redis Pub/Sub fan-out across two buses delivers exactly once; sockets on both instances receive live balls and `connectedFans` aggregates across them; **Redis unreachable at startup does not throw and still delivers locally**; **two instances with Redis down fan out balls and aggregate presence through the Postgres outbox** (each delivered once, no duplicates).
- `server/tests/integration/scheduler.test.ts` (real PostgreSQL advisory locks): one simulator leader among competing instances, failover to standby with contiguous `seq` and preserved cadence, three-instance race.
- `server/tests/integration/simulator.test.ts`: a full seeded T20 cycle completes with 244 deliveries, consistent scores, contiguous `seq`, and stored history (under 1 s in the test environment).
- `server/tests/integration/retention.test.ts`: only old completed cycles beyond the newest kept ones are deleted; children cascade; live/current and referenced cycles are kept; `seq` continues; leader runs cleanup on leadership and on its interval.
- `server/tests/integration/ai-upgrades.test.ts`: viewer-aware ball commentary (AI attached before broadcast with ≥1 fan, zero calls with 0 fans, template fallback per ball on failure/rejection, guarded summaries, WebSocket ordering).
- Chat/Ask abuse protection: chat 5 accepted messages per rolling 10 s per user then 429 with `Retry-After`, moderation 422; Ask invalid input 400, public per-IP rate limit 429, unsupported question returns 200 `supported: false`.

See `README.md` for the latest full test counts.

---

## 50-client harness against a deployed URL

**Not verified.** No live deployment exists yet. Once deployed, run:

```bash
npm run loadtest -w server -- --base-url=https://<your-service>.onrender.com --clients=50 --duration=15
```

Record the real output here only after it passes on the live URL. Do not treat local numbers as live/production numbers. Note that on Render Free, a 50-client harness uses only one instance, so it exercises the leader path, not cross-instance fan-out.

## 100,000 fans

**Not tested.** `WALKTHROUGH.md` explains what is expected to break first from reading the code (WebSocket memory/event-loop and stats fan-out on a 0.1 CPU / 512 MB free instance, then Postgres pool/outbox/query load, then Redis/presence and unbounded Web Push fan-out). That is analysis, not measured data.
