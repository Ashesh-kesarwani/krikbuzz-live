import { describe, expect, it } from 'vitest';
import type { Ball, WsServerEvent } from '@krikbuzz/shared';
import { AppError } from '../../src/http/errors';
import type { RealtimeEvent } from '../../src/realtime/events';
import type { MatchSnapshot } from '../../src/modules/matches/state';
import { RealtimeSession } from '../../src/realtime/session';
import { makeBall, makeBallEvent, makeState } from '../helpers/fixtures';

function seqOf(event: WsServerEvent): string {
  if (event.type === 'ball') return `ball:${event.seq}${event.replay ? ':r' : ':l'}`;
  if (event.type === 'resumed') return `resumed:${event.lastSeq}`;
  return event.type;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

interface HarnessOptions {
  balls: Ball[];
  lastSeq?: number;
  since: number;
  batchSize?: number;
  state?: ReturnType<typeof makeState>;
  snapshotGate?: Promise<void>;
  rangeGate?: Promise<void>;
  onFetchRange?: (call: { after: number; upTo: number; limit: number }) => void;
}

function createHarness(options: HarnessOptions) {
  const balls = new Map<number, Ball>(options.balls.map((ball) => [ball.seq, ball]));
  let lastSeq = options.lastSeq ?? Math.max(0, ...options.balls.map((b) => b.seq));
  const state = options.state ?? makeState();
  const sent: WsServerEvent[] = [];
  const rangeCalls: Array<{ after: number; upTo: number; limit: number }> = [];
  let closedTransport: { code: number; reason: string } | null = null;
  let closedHookCalls = 0;
  let snapshotCalls = 0;
  let snapshotLastSeq = 0;

  const session = new RealtimeSession({
    matchId: 'demo',
    since: options.since,
    batchSize: options.batchSize,
    send: (event) => sent.push(event),
    closeTransport: (code, reason) => {
      closedTransport = { code, reason };
    },
    onClosed: () => {
      closedHookCalls += 1;
    },
    fetchSnapshot: async (): Promise<MatchSnapshot> => {
      snapshotCalls += 1;
      if (options.snapshotGate) await options.snapshotGate;
      snapshotLastSeq = lastSeq;
      return { state, lastSeq };
    },
    fetchRange: async (after, upTo, limit) => {
      const call = { after, upTo, limit };
      rangeCalls.push(call);
      options.onFetchRange?.(call);
      if (options.rangeGate) await options.rangeGate;
      return [...balls.values()]
        .filter((ball) => ball.seq > after && ball.seq <= upTo)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit);
    },
  });

  return {
    session,
    sent,
    seqs: () => sent.map(seqOf),
    rangeCalls,
    get closedTransport() {
      return closedTransport;
    },
    get closedHookCalls() {
      return closedHookCalls;
    },
    get snapshotCalls() {
      return snapshotCalls;
    },
    get snapshotLastSeq() {
      return snapshotLastSeq;
    },
    addBall(seq: number): RealtimeEvent {
      const ball = makeBall(seq, { over: Math.floor((seq - 1) / 6) + 1, ballInOver: ((seq - 1) % 6) + 1 });
      balls.set(seq, ball);
      lastSeq = Math.max(lastSeq, seq);
      return makeBallEvent(ball, { state });
    },
  };
}

describe('RealtimeSession reconnect replay', () => {
  it('replays missed balls in order then resumes live delivery', async () => {
    const balls = [1, 2, 3, 4, 5].map((seq) => makeBall(seq));
    const h = createHarness({ balls, since: 2 });
    await h.session.start();
    expect(h.seqs()).toEqual(['ball:3:r', 'ball:4:r', 'ball:5:r', 'resumed:5']);

    const resumed = h.sent[3]!;
    expect(resumed).toMatchObject({ type: 'resumed', missed: 3, lastSeq: 5 });
    if (resumed.type === 'resumed') expect(resumed.state).toEqual(makeState());

    h.session.handleEvent(h.addBall(6));
    await flush();
    expect(h.seqs()).toEqual(['ball:3:r', 'ball:4:r', 'ball:5:r', 'resumed:5', 'ball:6:l']);
    const live = h.sent[4]!;
    expect(live.type === 'ball' && live.replay).toBe(false);
    expect(live.type === 'ball' && live.state).toBeDefined();
    expect(h.closedHookCalls).toBe(0);
  });

  it('buffers a ball produced during replay and delivers it after resumed, without gaps or duplicates', async () => {
    const balls = [1, 2, 3, 4, 5].map((seq) => makeBall(seq));
    const rangeGate = deferred<void>();
    let firstCall = true;
    const h = createHarness({
      balls,
      since: 2,
      rangeGate: rangeGate.promise,
      onFetchRange: () => {
        if (firstCall) firstCall = false;
      },
    });
    const starting = h.session.start();
    // let fetchSnapshot resolve and fetchRange block
    await flush();
    expect(h.snapshotCalls).toBe(1);
    expect(h.rangeCalls.length).toBe(1);
    expect(h.rangeCalls[0]).toEqual({ after: 2, upTo: 5, limit: 100 });

    // Ball 6 is produced and published while the DB replay is still blocked.
    const event6 = h.addBall(6);
    h.session.handleEvent(event6);
    expect(h.sent).toHaveLength(0);

    rangeGate.resolve();
    await starting;
    await flush();

    // Replay 3..5, resumed at 5, then live 6. Nothing was lost and 6 was not replayed.
    expect(h.seqs()).toEqual(['ball:3:r', 'ball:4:r', 'ball:5:r', 'resumed:5', 'ball:6:l']);

    h.session.handleEvent(h.addBall(7));
    await flush();
    expect(h.seqs()).toEqual(['ball:3:r', 'ball:4:r', 'ball:5:r', 'resumed:5', 'ball:6:l', 'ball:7:l']);
    const seqs = h.sent.filter((e) => e.type === 'ball').map((e) => (e.type === 'ball' ? e.seq : 0));
    expect(seqs).toEqual([3, 4, 5, 6, 7]);
  });

  it('drops buffered events that are already covered by the replay boundary', async () => {
    const balls = [1, 2, 3, 4, 5].map((seq) => makeBall(seq));
    const rangeGate = deferred<void>();
    const h = createHarness({ balls, since: 2, rangeGate: rangeGate.promise });
    const starting = h.session.start();
    await flush();
    // A delayed bus event for seq 5 arrives during replay; it is already in the replay snapshot.
    h.session.handleEvent(makeBallEvent(balls[4]!));
    // And a new ball 6 arrives too.
    h.session.handleEvent(h.addBall(6));
    rangeGate.resolve();
    await starting;
    await flush();
    expect(h.seqs()).toEqual(['ball:3:r', 'ball:4:r', 'ball:5:r', 'resumed:5', 'ball:6:l']);
    const ballSeqs = h.sent.filter((e) => e.type === 'ball').map((e) => (e.type === 'ball' ? e.seq : 0));
    expect(ballSeqs).toEqual([3, 4, 5, 6]);
  });

  it('deduplicates repeated live deliveries', async () => {
    const balls = [1, 2, 3].map((seq) => makeBall(seq));
    const h = createHarness({ balls, since: 3 });
    await h.session.start();
    expect(h.seqs()).toEqual(['resumed:3']);

    const event4 = h.addBall(4);
    h.session.handleEvent(event4);
    h.session.handleEvent(event4);
    await flush();
    h.session.handleEvent(h.addBall(5));
    h.session.handleEvent(event4); // late duplicate/retry
    await flush();
    expect(h.seqs()).toEqual(['resumed:3', 'ball:4:l', 'ball:5:l']);
  });

  it('catches up from the database when a live seq gap is detected before delivering', async () => {
    const balls = [1, 2, 3].map((seq) => makeBall(3 - seq + 1)); // 3,2,1
    balls.sort((a, b) => a.seq - b.seq);
    const h = createHarness({ balls, since: 3 });
    await h.session.start();
    expect(h.seqs()).toEqual(['resumed:3']);

    // Ball 4 is produced in the DB but its bus event is lost; ball 5 arrives. Seq 4 must be fetched from the DB first.
    h.addBall(4);
    h.session.handleEvent(h.addBall(5));
    await flush();
    expect(h.seqs()).toEqual(['resumed:3', 'ball:4:r', 'ball:5:l']);
    expect(h.rangeCalls).toContainEqual({ after: 3, upTo: 4, limit: 100 });
    expect(h.session.lastSeqSent).toBe(5);

    // Delivery continues normally afterwards.
    h.session.handleEvent(h.addBall(6));
    await flush();
    expect(h.seqs().slice(-2)).toEqual(['ball:5:l', 'ball:6:l']);
  });

  it('streams long replays in batches', async () => {
    const balls = Array.from({ length: 7 }, (_, i) => makeBall(i + 1));
    const h = createHarness({ balls, since: 0, batchSize: 2 });
    await h.session.start();
    expect(h.seqs()).toEqual([
      'ball:1:r',
      'ball:2:r',
      'ball:3:r',
      'ball:4:r',
      'ball:5:r',
      'ball:6:r',
      'ball:7:r',
      'resumed:7',
    ]);
    expect(h.rangeCalls.map((call) => [call.after, call.upTo])).toEqual([
      [0, 7],
      [2, 7],
      [4, 7],
      [6, 7],
    ]);
  });

  it('resumes from real history when the client sends a future cursor', async () => {
    const balls = [1, 2, 3].map((seq) => makeBall(seq));
    const h = createHarness({ balls, since: 99 });
    await h.session.start();
    expect(h.seqs()).toEqual(['resumed:3']);
    expect(h.sent[0]).toMatchObject({ type: 'resumed', missed: 0, lastSeq: 3 });
    h.session.handleEvent(h.addBall(4));
    await flush();
    expect(h.seqs()).toEqual(['resumed:3', 'ball:4:l']);
  });

  it('delivers non-ball events that arrive during replay after resumed', async () => {
    const balls = [1, 2].map((seq) => makeBall(seq));
    const rangeGate = deferred<void>();
    const h = createHarness({ balls, since: 0, rangeGate: rangeGate.promise });
    const starting = h.session.start();
    await flush();
    h.session.handleEvent({
      type: 'commentary',
      matchId: 'demo',
      seq: 2,
      text: 'AI upgrade',
      source: 'ai',
    });
    rangeGate.resolve();
    await starting;
    await flush();
    expect(h.seqs()).toEqual(['ball:1:r', 'ball:2:r', 'resumed:2', 'commentary']);
  });

  it('reports a missing match and closes the transport once', async () => {
    const sent: WsServerEvent[] = [];
    let closed: { code: number; reason: string } | null = null;
    let closedHookCalls = 0;
    const session = new RealtimeSession({
      matchId: 'nope',
      since: 0,
      send: (event) => sent.push(event),
      closeTransport: (code, reason) => {
        closed = { code, reason };
      },
      onClosed: () => {
        closedHookCalls += 1;
      },
      fetchSnapshot: async () => {
        throw new AppError(404, 'NOT_FOUND', 'Match not found');
      },
      fetchRange: async () => [],
    });
    await session.start();
    expect(sent).toEqual([{ type: 'error', code: 'MATCH_NOT_FOUND', message: 'Match not found' }]);
    expect(closed).toEqual({ code: 1008, reason: 'Match not found' });
    expect(closedHookCalls).toBe(1);
    expect(session.currentState).toBe('closed');
    session.close();
    expect(closedHookCalls).toBe(1);
  });

  it('stops sending and unsubscribes when the socket closes mid-replay', async () => {
    const balls = [1, 2, 3, 4].map((seq) => makeBall(seq));
    const rangeGate = deferred<void>();
    const h = createHarness({ balls, since: 0, rangeGate: rangeGate.promise });
    const starting = h.session.start();
    await flush();
    h.session.close();
    rangeGate.resolve();
    await starting;
    await flush();
    expect(h.sent).toEqual([]);
    expect(h.closedHookCalls).toBe(1);
    h.session.handleEvent(h.addBall(5));
    await flush();
    expect(h.sent).toEqual([]);
  });
});
