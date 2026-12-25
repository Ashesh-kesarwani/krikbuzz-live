import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WsBallEvent, WsServerEvent } from '@krikbuzz/shared';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { makePlan, type DeliveryPlanner } from '../../src/modules/simulator/delivery';
import { produceNextBall } from '../../src/modules/simulator/engine';
import { publishBallResult } from '../../src/modules/simulator/publisher';
import { MemoryEventBus } from '../../src/realtime/bus';
import { resetAndSeed } from '../helpers/db';
import {
  expectUpgradeStatus,
  openWebSocket,
  startRealtimeServer,
  type TestRealtimeServer,
  type TestWsClient,
} from '../helpers/ws';

const dots: DeliveryPlanner = () => makePlan({ runsBat: 0 });

function isBall(event: WsServerEvent): event is WsBallEvent {
  return event.type === 'ball';
}

function ballSeqs(messages: WsServerEvent[]): number[] {
  return messages.filter(isBall).map((ball) => ball.seq);
}

function waitForBall(client: TestWsClient, seq: number): Promise<void> {
  return client.waitFor((messages) => messages.some((m) => isBall(m) && m.seq === seq), 5000, `ball ${seq}`);
}

async function produceDot(planner: DeliveryPlanner = dots) {
  return produceNextBall('demo', { planner });
}

describe('realtime WebSocket hub (Postgres + ws integration)', () => {
  let seeded: SeedResult;
  let bus: MemoryEventBus;
  let rt: TestRealtimeServer;
  const clients: TestWsClient[] = [];

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
    bus = new MemoryEventBus();
    await bus.start();
    rt = await startRealtimeServer(bus, { batchSize: 2 });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await rt.close();
  });

  afterAll(async () => {
    await closePools();
  });

  it('replays stored balls, sends resumed + state, then streams live ball and settlement events in order', async () => {
    // Fan predicts over 1 will be 0-5; five dots are stored before the client connects.
    await getPool().query(
      `INSERT INTO predictions (user_id, match_id, cycle_id, innings, over_no, bucket)
       VALUES ($1, 'demo', $2, 1, 1, '0-5')`,
      [seeded.fan.id, seeded.cycleId],
    );
    for (let i = 0; i < 5; i += 1) await produceDot();

    const client = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
    clients.push(client);
    await client.waitFor((messages) => messages.some((m) => m.type === 'resumed'), 5000, 'resumed');

    const replay = client.messages.slice(0, 5).filter(isBall);
    expect(replay.map((ball) => ball.seq)).toEqual([1, 2, 3, 4, 5]);
    for (const ball of replay) {
      expect(ball.replay).toBe(true);
      expect(ball.state).toBeUndefined();
      expect('state' in ball).toBe(false);
      expect(ball.type).toBe('ball');
      expect(ball.legal).toBe(true);
      expect(typeof ball.commentary).toBe('string');
    }
    const resumed = client.messages[5]!;
    expect(resumed.type).toBe('resumed');
    if (resumed.type === 'resumed') {
      expect(resumed.missed).toBe(5);
      expect(resumed.lastSeq).toBe(5);
      expect(resumed.state).toMatchObject({
        cycleId: seeded.cycleId,
        innings: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 5,
        overs: '0.5',
        nextPrediction: { innings: 1, over: 2 },
      });
      expect(resumed.state.thisOver.map((ball) => ball.seq)).toEqual([1, 2, 3, 4, 5]);
    }

    // Application-level ping/pong and live stats subscription.
    client.send({ type: 'ping', t: 123456 });
    await client.waitFor((messages) => messages.some((m) => m.type === 'pong' && m.t === 123456));
    client.send({ type: 'subscribe_stats' });
    await client.waitFor((messages) =>
      messages.some(
        (m) => m.type === 'stats' && m.connectedFans === 1 && m.lastSeq === 5 && m.intervalMs === 2500,
      ),
    );

    // Unsubscribe before the live ball so stats broadcasts cannot interleave with settlement events.
    client.send({ type: 'unsubscribe_stats' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const boundary = client.messages.length;

    // Sixth dot completes over 1: settle the pending prediction, then publish settlement + leaderboards.
    const sixth = await produceDot();
    expect(sixth.settlement).toMatchObject({ innings: 1, over: 1, runs: 0, bucket: '0-5', settled: 1 });
    await publishBallResult(bus, sixth);

    await client.waitFor(
      (messages) => messages.slice(boundary).some((m) => m.type === 'leaderboard' && m.scope === 'cycle'),
      5000,
      'settlement + leaderboards',
    );
    const live = client.messages.slice(boundary);
    expect(
      live.map((m) => {
        if (m.type === 'ball') return `ball:${m.seq}`;
        if (m.type === 'leaderboard') return `leaderboard:${m.scope}`;
        return m.type;
      }),
    ).toEqual(['ball:6', 'predictions_settled', 'leaderboard:all', 'leaderboard:cycle']);

    const liveBall = live[0]!;
    if (liveBall.type !== 'ball' || liveBall.replay === true) throw new Error('expected live ball');
    expect(liveBall).toMatchObject({
      seq: 6,
      type: 'ball',
      replay: false,
      matchId: 'demo',
      over: 1,
      ballInOver: 6,
      legal: true,
      totalRuns: 0,
    });
    expect(liveBall.state).toMatchObject({
      runs: 0,
      legalBalls: 6,
      overs: '1.0',
      nextPrediction: { innings: 1, over: 2 },
      // End of over: batters crossed for the next over with the new bowler.
      striker: 'Kabir Mehta',
      nonStriker: 'Arjun Rane',
    });
    expect(liveBall.state.thisOver).toHaveLength(6);
    expect(liveBall.state.lastBall?.seq).toBe(6);
    expect(typeof liveBall.publishedAt).toBe('number');

    const settled = live[1]!;
    expect(settled).toEqual({
      type: 'predictions_settled',
      cycleId: seeded.cycleId,
      innings: 1,
      over: 1,
      runs: 0,
      bucket: '0-5',
      settled: 1,
    });
    const allBoard = live[2]!;
    const cycleBoard = live[3]!;
    for (const board of [allBoard, cycleBoard]) {
      if (board.type !== 'leaderboard') throw new Error('expected leaderboard');
      expect(board.cycleId).toBe(seeded.cycleId);
      expect(board.reason).toEqual({ innings: 1, over: 1, runs: 0, bucket: '0-5', settled: 1 });
      expect(board.leaderboard).toEqual([
        { rank: 1, userId: seeded.fan.id, name: 'Test Fan', points: 10, exactHits: 1, predictions: 1 },
      ]);
    }

    const prediction = await getPool().query(
      'SELECT points, settled_at FROM predictions WHERE user_id = $1 AND over_no = 1',
      [seeded.fan.id],
    );
    expect(prediction.rows[0].points).toBe(10);
    expect(prediction.rows[0].settled_at).not.toBeNull();

    await client.close();
  });

  it('honours since cursors, clamps future cursors and pushes the next live ball to every client exactly once', async () => {
    for (let i = 0; i < 3; i += 1) await produceDot();

    const fromTwo = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=2`);
    const fromFuture = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=999`);
    const fromNow = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=3`);
    clients.push(fromTwo, fromFuture, fromNow);
    await Promise.all([
      fromTwo.waitFor((m) => m.some((e) => e.type === 'resumed')),
      fromFuture.waitFor((m) => m.some((e) => e.type === 'resumed')),
      fromNow.waitFor((m) => m.some((e) => e.type === 'resumed')),
    ]);

    expect(fromTwo.messages.map((m) => (m.type === 'ball' ? `ball:${m.seq}:${m.replay}` : m.type))).toEqual([
      'ball:3:true',
      'resumed',
    ]);
    const resumedTwo = fromTwo.messages[1]!;
    if (resumedTwo.type !== 'resumed') throw new Error('expected resumed');
    expect(resumedTwo).toMatchObject({ missed: 1, lastSeq: 3 });
    expect(resumedTwo.state.legalBalls).toBe(3);

    // Future cursor is clamped to available history; nothing is replayed.
    expect(fromFuture.messages.map((m) => m.type)).toEqual(['resumed']);
    const resumedFuture = fromFuture.messages[0]!;
    if (resumedFuture.type !== 'resumed') throw new Error('expected resumed');
    expect(resumedFuture).toMatchObject({ missed: 0, lastSeq: 3 });

    // Up-to-date cursor gets only resumed.
    expect(fromNow.messages.map((m) => m.type)).toEqual(['resumed']);
    const resumedNow = fromNow.messages[0]!;
    if (resumedNow.type !== 'resumed') throw new Error('expected resumed');
    expect(resumedNow).toMatchObject({ missed: 0, lastSeq: 3 });

    // The fourth delivery is published live: all three receive it once with state, in order.
    const fourth = await produceDot();
    await publishBallResult(bus, fourth);
    await Promise.all([waitForBall(fromTwo, 4), waitForBall(fromFuture, 4), waitForBall(fromNow, 4)]);
    await new Promise((resolve) => setTimeout(resolve, 30));

    for (const client of [fromTwo, fromFuture, fromNow]) {
      expect(ballSeqs(client.messages)).toEqual(client === fromTwo ? [3, 4] : [4]);
      const liveBall = client.messages.find((m) => isBall(m) && m.seq === 4);
      expect(liveBall).toMatchObject({ replay: false, legal: true, seq: 4 });
      if (liveBall && liveBall.type === 'ball') {
        expect(liveBall.state).toMatchObject({ legalBalls: 4, nextPrediction: { innings: 1, over: 2 } });
      }
    }

    // A client reconnecting after ball 4 was stored and published catches up from its cursor.
    const late = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=1`);
    clients.push(late);
    await late.waitFor((m) => m.some((e) => e.type === 'resumed'));
    expect(late.messages.map((m) => (m.type === 'ball' ? `ball:${m.seq}:${m.replay}` : m.type))).toEqual([
      'ball:2:true',
      'ball:3:true',
      'ball:4:true',
      'resumed',
    ]);
    const lateResumed = late.messages[3]!;
    if (lateResumed.type !== 'resumed') throw new Error('expected resumed');
    expect(lateResumed).toMatchObject({ missed: 3, lastSeq: 4 });

    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  it('aggregates connected fan counts and broadcasts stats to subscribed clients', async () => {
    const first = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
    clients.push(first);
    await first.waitFor((m) => m.some((e) => e.type === 'resumed'));
    first.send({ type: 'subscribe_stats' });
    await first.waitFor((m) => m.some((e) => e.type === 'stats' && e.connectedFans === 1));

    const second = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
    clients.push(second);
    await second.waitFor((m) => m.some((e) => e.type === 'resumed'));
    await first.waitFor((m) => m.some((e) => e.type === 'stats' && e.connectedFans === 2));
    second.send({ type: 'subscribe_stats' });
    await second.waitFor((m) => m.some((e) => e.type === 'stats' && e.connectedFans === 2));

    await second.close();
    const latestStats = (messages: WsServerEvent[]) => {
      const stats = messages.filter((m): m is Extract<WsServerEvent, { type: 'stats' }> => m.type === 'stats');
      return stats[stats.length - 1];
    };
    await first.waitFor((messages) => latestStats(messages)?.connectedFans === 1);
    expect(rt.hub.localClientCount).toBe(1);
    expect(rt.hub.connectedFans).toBe(1);

    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(rt.hub.localClientCount).toBe(0);
    clients.length = 0;
  });

  it('rejects invalid query params, unknown matches and disallowed origins with 1008/403', async () => {
    const badSince = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=abc`);
    await badSince.waitForClose();
    expect(badSince.closeInfo).toEqual({ code: 1008, reason: 'since must be a non-negative integer' });
    expect(badSince.messages).toEqual([
      { type: 'error', code: 'INVALID_QUERY', message: 'since must be a non-negative integer' },
    ]);

    const hugeSince = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=99999999999999999999999999`);
    await hugeSince.waitForClose();
    expect(hugeSince.messages[0]).toMatchObject({ type: 'error', code: 'INVALID_QUERY' });

    const badMatchId = await openWebSocket(`${rt.wsUrl}?matchId=Bad_ID&since=0`);
    await badMatchId.waitForClose();
    expect(badMatchId.closeInfo?.code).toBe(1008);
    expect(badMatchId.messages[0]).toMatchObject({ type: 'error', code: 'INVALID_QUERY' });

    const missing = await openWebSocket(`${rt.wsUrl}?matchId=missing&since=0`);
    await missing.waitForClose();
    expect(missing.closeInfo).toEqual({ code: 1008, reason: 'Match not found' });
    expect(missing.messages).toEqual([{ type: 'error', code: 'MATCH_NOT_FOUND', message: 'Match not found' }]);

    const httpOriginRejection = await expectUpgradeStatus(`${rt.wsUrl}?matchId=demo&since=0`, {
      headers: { Origin: 'http://evil.example' },
    });
    expect(httpOriginRejection).toBe(403);

    const pathRejection = await expectUpgradeStatus(rt.wsUrl.replace('/ws', '/not-ws'));
    expect(pathRejection).toBe(404);

    // An explicitly allowed origin is accepted.
    const allowed = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    clients.push(allowed);
    await allowed.waitFor((m) => m.some((e) => e.type === 'resumed'));
    await allowed.close();
  });

  it('answers malformed client messages with errors without dropping a healthy socket', async () => {
    const client = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
    clients.push(client);
    await client.waitFor((m) => m.some((e) => e.type === 'resumed'));

    client.send('not json');
    client.send({ hello: 'world' });
    client.send({ type: 'unknown_command' });
    client.sendBinary(Buffer.from([1, 2, 3]));
    await client.waitForCount((m) => m.type === 'error', 4);

    const errors = client.messages.filter((m) => m.type === 'error');
    expect(errors.map((e) => e.code)).toEqual(['BAD_MESSAGE', 'BAD_MESSAGE', 'UNKNOWN_MESSAGE', 'BAD_MESSAGE']);

    // Still healthy: ping gets a pong with the same token.
    client.send({ type: 'ping', t: 7 });
    await client.waitFor((m) => m.some((e) => e.type === 'pong' && e.t === 7));
    expect(client.closeInfo).toBeNull();
    await client.close();

    // Default matchId (omitted) resolves to the demo match for manual probes.
    const defaulted = await openWebSocket(`${rt.wsUrl}?since=0`);
    clients.push(defaulted);
    await defaulted.waitFor((m) => m.some((e) => e.type === 'resumed'));
    await defaulted.close();
  });
});
