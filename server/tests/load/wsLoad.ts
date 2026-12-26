/**
 * Real 50-client WebSocket load + reconnect harness for Krikbuzz Live.
 *
 * Usage:
 *   npm run loadtest -w server
 *   npm run loadtest -w server -- --base-url=https://your-api.fly.dev --clients=50 --duration=15
 *
 * What it measures against a running server (local or deployed):
 *  - 50 concurrent WebSocket clients on /ws?matchId=demo&since=<seq>
 *  - per-ball delivery latency (server publishedAt -> client receive time): p50/p95/p99/max
 *  - missed balls, duplicate seqs and sequence gaps for every client
 *  - disconnect -> reconnect with since=<lastSeq>: replay of missed balls, no gaps/dupes
 *
 * Exits non-zero if any client misses a ball, sees a duplicate/gap, or reconnect fails.
 */
import { WebSocket } from 'ws';
import type { MatchListItem, WsServerEvent } from '@krikbuzz/shared';

export interface LoadTestOptions {
  baseUrl: string;
  clients: number;
  durationSec: number;
  matchId: string;
  /** Extra settle time after the last ball is observed before closing sockets. */
  settleMs?: number;
  quiet?: boolean;
}

interface BallMessage {
  seq: number;
  publishedAt: number;
  replay?: boolean;
}

interface ClientRecord {
  id: number;
  ws: WebSocket;
  seen: Set<number>;
  seamStart: number | null;
  liveSeqs: number[];
  duplicates: number;
  gaps: number;
  replayEvents: number;
  lastSeq: number;
  closed: boolean;
}

interface ReconnectRecord {
  seen: Set<number>;
  duplicates: number;
  gaps: number;
  replayCount: number;
  missedWhileAway: number;
  lastSeqBeforeDrop: number;
  resumedLastSeq: number | null;
  liveAfterResume: number;
}

function parseArgs(argv: string[]): LoadTestOptions {
  const get = (name: string): string | undefined => {
    const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
  };
  const clients = Number(get('clients') ?? process.env.LOAD_CLIENTS ?? 50);
  const durationSec = Number(get('duration') ?? process.env.LOAD_DURATION_SEC ?? 15);
  const baseUrl = (get('base-url') ?? process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
  return {
    baseUrl,
    clients: Number.isFinite(clients) && clients > 0 ? Math.floor(clients) : 50,
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 15,
    matchId: get('match-id') ?? process.env.LOAD_MATCH_ID ?? 'demo',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wsUrl(baseUrl: string, matchId: string, since: number): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.search = '';
  url.searchParams.set('matchId', matchId);
  url.searchParams.set('since', String(Math.max(0, Math.floor(since))));
  return url.toString();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} failed with HTTP ${response.status}`);
  return (await response.json()) as T;
}

interface LoadResult {
  baseUrl: string;
  clients: number;
  durationSec: number;
  startSeq: number;
  endSeq: number;
  ballsDeliveredLive: number;
  latencyMs: { samples: number; min: number; avg: number; p50: number; p95: number; p99: number; max: number };
  missedBalls: { total: number; maxPerClient: number; clientsWithMisses: number };
  duplicates: number;
  gaps: number;
  reconnect: {
    ok: boolean;
    missedWhileAway: number;
    replayedBalls: number;
    duplicates: number;
    gaps: number;
    resumedLastSeq: number | null;
    liveAfterResume: number;
  };
}

export async function runLoadTest(options: LoadTestOptions): Promise<LoadResult> {
  const { baseUrl, clients, durationSec, matchId } = options;
  const quiet = options.quiet ?? false;
  const log = (...args: unknown[]): void => {
    if (!quiet) console.log(...args);
  };

  const health = await fetchJson<{ status: string }>(`${baseUrl}/api/health`);
  if (health.status !== 'ok') throw new Error(`Unexpected health response: ${JSON.stringify(health)}`);

  const before = await fetchJson<{ match: MatchListItem }>(`${baseUrl}/api/matches/${encodeURIComponent(matchId)}`);
  const baselineSeq = before.match.state.lastBall?.seq ?? 0;
  log(`[load] target=${baseUrl} clients=${clients} duration=${durationSec}s baselineSeq=${baselineSeq}`);

  const latencies: number[] = [];
  let globalMaxSeq = baselineSeq;
  let finished = false;
  let lastBallSeenAt = Date.now();
  const records: ClientRecord[] = [];
  const waiters: Array<() => void> = [];

  const notifyBall = (): void => {
    lastBallSeenAt = Date.now();
    const pending = waiters.splice(0, waiters.length);
    for (const resolve of pending) resolve();
  };

  const waitForNextBall = (timeoutMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          const index = waiters.indexOf(onBall);
          if (index >= 0) waiters.splice(index, 1);
          resolve(false);
        }
      }, timeoutMs);
      const onBall = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      };
      waiters.push(onBall);
      if (Date.now() - lastBallSeenAt > 30 && globalMaxSeq > baselineSeq) {
        // A ball arrived between reads; consume the waiter immediately on the next tick.
      }
    });

  function handleBall(seq: number, publishedAt: number, replay: boolean, record: ClientRecord): void {
    if (replay) {
      record.replayEvents += 1;
      return;
    }
    const receivedAt = Date.now();
    if (Number.isFinite(publishedAt) && publishedAt > 0) {
      latencies.push(Math.max(0, receivedAt - publishedAt));
    }
    if (record.seen.has(seq)) {
      record.duplicates += 1;
      return;
    }
    if (record.seamStart === null) {
      record.seamStart = seq;
      record.lastSeq = seq - 1;
    }
    if (seq !== record.lastSeq + 1) record.gaps += 1;
    record.lastSeq = seq;
    record.seen.add(seq);
    record.liveSeqs.push(seq);
    if (seq > globalMaxSeq) globalMaxSeq = seq;
    notifyBall();
  }

  const connectClient = (id: number, since: number, existing?: Partial<ClientRecord>): Promise<ClientRecord> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl(baseUrl, matchId, since));
      const record: ClientRecord = {
        id,
        ws,
        seen: existing?.seen ?? new Set<number>(),
        seamStart: existing?.seamStart ?? null,
        liveSeqs: existing?.liveSeqs ?? [],
        duplicates: existing?.duplicates ?? 0,
        gaps: existing?.gaps ?? 0,
        replayEvents: existing?.replayEvents ?? 0,
        lastSeq: existing?.lastSeq ?? since,
        closed: false,
      };
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`client ${id} timed out waiting for resumed`)), 10_000);
      ws.on('open', () => {
        try {
          ws.send(JSON.stringify({ type: 'subscribe_stats' }));
        } catch {
          // stats are optional for the load run
        }
      });
      ws.on('message', (raw) => {
        let event: WsServerEvent;
        try {
          event = JSON.parse(raw.toString()) as WsServerEvent;
        } catch {
          return;
        }
        if (event.type === 'resumed') {
          record.lastSeq = Math.max(record.lastSeq, event.lastSeq);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(record);
          }
          return;
        }
        if (event.type === 'ball') {
          handleBall(event.seq, (event as unknown as BallMessage).publishedAt, event.replay === true, record);
          return;
        }
        if (event.type === 'error') {
          if (!settled) fail(new Error(`client ${id} server error: ${event.message}`));
        }
      });
      ws.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
      ws.on('close', () => {
        record.closed = true;
      });
    });

  // ---------------------------------------------------------------- 50 live clients
  const primary = await Promise.all(
    Array.from({ length: clients }, async (_, index) => {
      const record = await connectClient(index, baselineSeq);
      records.push(record);
      return record;
    }),
  );
  log(`[load] ${primary.length} clients connected and resumed from seq ${baselineSeq}`);

  // ---------------------------------------------------------------- reconnect replay client
  const replayer = await connectClient(9001, baselineSeq);
  const replayerSeen = replayer.seen;
  let replayerDuplicates = 0;
  let replayerGaps = 0;
  let replayerReplay = 0;
  let replayerLive = 0;
  let resumedLastSeq: number | null = null;

  // First ball after connect, then drop the socket.
  const firstBall = await waitForNextBall(15_000);
  if (!firstBall) throw new Error('No live ball arrived within 15s — is SIMULATOR_ENABLED=true on the server?');
  await sleep(250);
  const lastSeqBeforeDrop = replayer.lastSeq;
  replayer.ws.removeAllListeners();
  replayer.ws.close(1000, 'loadtest drop');
  let awaySeen = 0;
  replayer.ws.on('message', (raw) => {
    try {
      const event = JSON.parse(raw.toString()) as WsServerEvent;
      if (event.type === 'ball') awaySeen += 1;
    } catch {
      // ignore
    }
  });
  // Some servers flush one more ball in-flight; account for it as away if not already held.
  log(`[load] reconnect client dropped at seq ${lastSeqBeforeDrop}; waiting for 3 missed balls…`);
  const dropMaxBefore = globalMaxSeq;
  let missedTarget = dropMaxBefore + 3;
  const waitStarted = Date.now();
  while (globalMaxSeq < missedTarget && Date.now() - waitStarted < 20_000) {
    await waitForNextBall(5_000).catch(() => false);
    missedTarget = dropMaxBefore + 3;
  }

  // Reconnect with since=lastSeq; replay must fill every gap and the live stream must continue.
  let reorig: ReconnectRecord = {
    seen: replayerSeen,
    duplicates: replayerDuplicates,
    gaps: replayerGaps,
    replayCount: replayerReplay,
    missedWhileAway: 0,
    lastSeqBeforeDrop,
    resumedLastSeq: null,
    liveAfterResume: 0,
  };
  await new Promise<void>((resolve, reject) => {
    const ws = replayer.ws;
    const awayAt = globalMaxSeq;
    const previous = new WebSocket(wsUrl(baseUrl, matchId, lastSeqBeforeDrop));
    let gotResumed = false;
    let expectedNext = lastSeqBeforeDrop + 1;
    const timer = setTimeout(() => {
      previous.terminate();
      reject(new Error('reconnect client did not resume within 10s'));
    }, 10_000);
    previous.on('open', () => {
      try {
        previous.send(JSON.stringify({ type: 'subscribe_stats' }));
      } catch {
        // ignore
      }
    });
    previous.on('message', (raw) => {
      let event: WsServerEvent;
      try {
        event = JSON.parse(raw.toString()) as WsServerEvent;
      } catch {
        return;
      }
      if (event.type === 'resumed') {
        gotResumed = true;
        resumedLastSeq = event.lastSeq;
        resolve();
        return;
      }
      if (event.type !== 'ball') return;
      const seq = event.seq;
      if (event.replay === true) {
        replayerReplay += 1;
        if (seq < lastSeqBeforeDrop) return;
      } else {
        replayerLive += 1;
      }
      if (replayerSeen.has(seq)) {
        replayerDuplicates += 1;
        return;
      }
      if (seq !== expectedNext) replayerGaps += 1;
      replayerSeen.add(seq);
      expectedNext = Math.max(expectedNext, seq + 1);
      if (seq >= awayAt) {
        clearTimeout(timer);
        resolve();
      }
    });
    previous.on('error', (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    previous.on('close', () => {
      if (!gotResumed) {
        clearTimeout(timer);
        reject(new Error('reconnect socket closed before resumed'));
      }
    });
    replayer.ws = previous;
  });
  // Let one more live ball flow through the reconnected socket.
  const waitLiveStart = Date.now();
  const liveBefore = replayerLive;
  while (replayerLive <= liveBefore && Date.now() - waitLiveStart < 12_000) {
    await sleep(200);
  }
  reorig = {
    seen: replayerSeen,
    duplicates: replayerDuplicates,
    gaps: replayerGaps,
    replayCount: replayerReplay,
    missedWhileAway: 0,
    lastSeqBeforeDrop,
    resumedLastSeq,
    liveAfterResume: replayerLive,
  };
  // Keep the 50 primary clients and the reconnected client listening for the rest of the duration.
  const deadline = Date.now() + durationSec * 1000;
  while (Date.now() < deadline) {
    await sleep(Math.min(1000, Math.max(100, deadline - Date.now())));
  }
  // Wait for one more ball so every client's gap/miss calculation has a common end seq.
  const finalWaited = await waitForNextBall(8_000);
  finished = true;
  await sleep(options.settleMs ?? 400);

  const endSeq = globalMaxSeq;
  for (const record of primary) {
    record.ws.removeAllListeners();
    record.ws.close(1000, 'loadtest done');
  }
  replayer.ws.removeAllListeners();
  replayer.ws.close(1000, 'loadtest done');

  let missedTotal = 0;
  let missedMax = 0;
  let clientsWithMisses = 0;
  let duplicates = 0;
  let gaps = 0;
  for (const record of primary) {
    duplicates += record.duplicates;
    gaps += record.gaps;
    const start = record.seamStart;
    let missed = 0;
    if (start === null) {
      missed = Math.max(0, endSeq - baselineSeq);
    } else {
      for (let seq = start; seq <= endSeq; seq += 1) {
        if (!record.seen.has(seq)) missed += 1;
      }
    }
    if (missed > 0) {
      missedTotal += missed;
      missedMax = Math.max(missedMax, missed);
      clientsWithMisses += 1;
    }
  }

  // Replayer must hold every seq after lastSeqBeforeDrop through endSeq without gaps/dupes.
  const replayStart = lastSeqBeforeDrop + 1;
  let reconnectMissed = 0;
  for (let seq = replayStart; seq <= endSeq; seq += 1) {
    if (!replayerSeen.has(seq)) reconnectMissed += 1;
  }
  const reconnectOk = replayerSeen.size > 0 && reconnectMissed === 0 && replayerGaps === 0 && replayerDuplicates === 0;

  latencies.sort((a, b) => a - b);
  const latencyAvg = latencies.length > 0 ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length : 0;
  const result: LoadResult = {
    baseUrl,
    clients,
    durationSec,
    startSeq: baselineSeq,
    endSeq,
    ballsDeliveredLive: Math.max(0, endSeq - baselineSeq),
    latencyMs: {
      samples: latencies.length,
      min: latencies.length ? round(latencies[0]!) : 0,
      avg: round(latencyAvg),
      p50: round(percentile(latencies, 50)),
      p95: round(percentile(latencies, 95)),
      p99: round(percentile(latencies, 99)),
      max: latencies.length ? round(latencies[latencies.length - 1]!) : 0,
    },
    missedBalls: { total: missedTotal, maxPerClient: missedMax, clientsWithMisses },
    duplicates,
    gaps,
    reconnect: {
      ok: reconnectOk,
      missedWhileAway: resumedLastSeq === null ? 0 : Math.max(0, resumedLastSeq - lastSeqBeforeDrop),
      replayedBalls: replayerReplay,
      duplicates: replayerDuplicates,
      gaps: replayerGaps,
      resumedLastSeq,
      liveAfterResume: replayerLive,
    },
  };

  log(`[load] done: balls=${result.ballsDeliveredLive} latency(p50/p95/p99/max)=${result.latencyMs.p50}/${result.latencyMs.p95}/${result.latencyMs.p99}/${result.latencyMs.max} ms`);
  log(`[load] missed=${missedTotal} (max/client ${missedMax}) duplicates=${duplicates} gaps=${gaps}`);
  log(`[load] reconnect: ok=${reconnectOk} replayed=${replayerReplay} liveAfterResume=${replayerLive} dup=${replayerDuplicates} gaps=${replayerGaps}`);
  log(`RESULT_JSON ${JSON.stringify(result)}`);

  const failed = !finished || !finalWaited || missedTotal > 0 || duplicates > 0 || gaps > 0 || !reconnectOk;
  if (failed) {
    throw new LoadTestFailure(result);
  }
  return result;
}

function eventsMissedAway(
  _globalMaxSeq: number,
  lastSeqBeforeDrop: number,
  resumedLastSeq: number | null,
  seen: Set<number>,
): number {
  // Balls with seq in (lastSeqBeforeDrop, resumedLastSeq] were delivered by replay.
  if (resumedLastSeq === null) return 0;
  let missed = 0;
  for (let seq = lastSeqBeforeDrop + 1; seq <= resumedLastSeq; seq += 1) {
    if (!seen.has(seq)) missed += 1;
  }
  return missed;
}

export class LoadTestFailure extends Error {
  readonly result: LoadResult;

  constructor(result: LoadResult) {
    super(
      `Load test failed: missed=${result.missedBalls.total} dup=${result.duplicates} gaps=${result.gaps} reconnectOk=${result.reconnect.ok}`,
    );
    this.name = 'LoadTestFailure';
    this.result = result;
  }
}

const isDirectRun = process.argv[1] !== undefined && /wsLoad\.(ts|js)$/.test(process.argv[1]);
if (isDirectRun) {
  const options = parseArgs(process.argv.slice(2));
  runLoadTest(options)
    .then(() => {
      process.exitCode = 0;
    })
    .catch((error: unknown) => {
      if (error instanceof LoadTestFailure) {
        console.error(`[load] FAILED: ${error.message}`);
      } else {
        console.error('[load] ERROR:', error instanceof Error ? error.message : error);
      }
      process.exitCode = 1;
    });
}
