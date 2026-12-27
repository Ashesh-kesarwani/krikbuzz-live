import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@krikbuzz/shared';
import { env } from '../../src/config/env';
import { closePools } from '../../src/db/pool';
import { makePlan } from '../../src/modules/simulator/delivery';
import { produceNextBall } from '../../src/modules/simulator/engine';
import { publishBallResult } from '../../src/modules/simulator/publisher';
import { RedisEventBus, type EventBus } from '../../src/realtime/bus';
import type { RealtimeEvent } from '../../src/realtime/events';
import { resetAndSeed } from '../helpers/db';
import { makeBall, makeBallEvent } from '../helpers/fixtures';
import {
  openWebSocket,
  startRealtimeServer,
  type TestRealtimeServer,
  type TestWsClient,
} from '../helpers/ws';

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function waitForEvent(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  await waitUntil(predicate, label, timeoutMs);
}

describe('Redis pub/sub multi-instance fan-out', () => {
  const buses: EventBus[] = [];
  const servers: TestRealtimeServer[] = [];
  const clients: TestWsClient[] = [];
  const channel = `krikbuzz:test:${randomUUID()}`;

  function newBus(): RedisEventBus {
    const bus = new RedisEventBus(env.REDIS_URL!, channel);
    buses.push(bus);
    return bus;
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
    for (const rt of servers.splice(0)) await rt.close().catch(() => undefined);
    for (const bus of buses.splice(0)) await bus.stop().catch(() => undefined);
  });

  it('delivers events published on one Redis bus to subscribers on another bus exactly once', async () => {
    const busA = newBus();
    const busB = newBus();
    await busA.start();
    await busB.start();

    const eventsA: RealtimeEvent[] = [];
    const eventsB: RealtimeEvent[] = [];
    busA.subscribe((event) => eventsA.push(event));
    busB.subscribe((event) => eventsB.push(event));

    const ball1 = makeBallEvent(makeBall(1));
    await busA.publish(ball1);
    // Local delivery is synchronous; the peer instance receives it via Redis.
    expect(eventsA).toEqual([ball1]);
    await waitForEvent(() => eventsB.length === 1, 'ball 1 on bus B');
    expect(eventsB[0]).toEqual(ball1);

    // Give Redis time to echo bus A's own message back: it must be ignored by origin id.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(eventsA).toHaveLength(1);

    const ball2 = makeBallEvent(makeBall(2));
    await busB.publish(ball2);
    expect(eventsB).toEqual([ball1, ball2]);
    await waitForEvent(() => eventsA.length === 2, 'ball 2 on bus A');
    expect(eventsA[1]).toEqual(ball2);

    // Presence is instance-local for the publisher and remote for peers.
    const presence: Extract<RealtimeEvent, { type: 'presence' }> = {
      type: 'presence',
      instanceId: busA.instanceId,
      connectedFans: 3,
      at: 1_700_000_000_000,
    };
    await busA.publish(presence);
    await waitForEvent(() => eventsB.some((event) => event.type === 'presence'), 'presence on bus B');
    expect(eventsA.some((event) => event.type === 'presence')).toBe(false);
    expect(eventsB.find((event) => event.type === 'presence')).toEqual(presence);

    // After B stops, publishing from A still works locally and B receives nothing more.
    const countBefore = eventsB.length;
    await busB.stop();
    const ball3 = makeBallEvent(makeBall(3));
    await busA.publish(ball3);
    expect(eventsA.at(-1)).toEqual(ball3);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(eventsB).toHaveLength(countBefore);
  });

  describe('hub on two instances behind Redis', () => {
    const localChannel = `krikbuzz:test:hubs:${randomUUID()}`;

    beforeAll(async () => {
      await resetAndSeed();
    });

    beforeEach(async () => {
      await resetAndSeed();
    });

    afterAll(async () => {
      await closePools();
    });

    function startInstance(bus: EventBus): Promise<TestRealtimeServer> {
      return startRealtimeServer(bus, {
        presenceHeartbeatMs: 100,
        presenceTtlMs: 1000,
        presenceDebounceMs: 10,
      });
    }

    it('fans a live ball out to sockets on both instances and aggregates connectedFans across them', async () => {
      const busA = new RedisEventBus(env.REDIS_URL!, localChannel);
      const busB = new RedisEventBus(env.REDIS_URL!, localChannel);
      buses.push(busA, busB);
      await busA.start();
      await busB.start();
      const rtA = await startInstance(busA);
      const rtB = await startInstance(busB);
      servers.push(rtA, rtB);

      const clientA = await openWebSocket(`${rtA.wsUrl}?matchId=demo&since=0`);
      clients.push(clientA);
      await clientA.waitFor((messages) => messages.some((m) => m.type === 'resumed'));

      const clientB = await openWebSocket(`${rtB.wsUrl}?matchId=demo&since=0`);
      clients.push(clientB);
      await clientB.waitFor((messages) => messages.some((m) => m.type === 'resumed'));

      // Presence heartbeats aggregate both instances: 1 local + 1 peer = 2 fans everywhere.
      clientA.send({ type: 'subscribe_stats' });
      clientB.send({ type: 'subscribe_stats' });
      const latestStats = (messages: WsServerEvent[]) => {
        const stats = messages.filter((m): m is Extract<WsServerEvent, { type: 'stats' }> => m.type === 'stats');
        return stats[stats.length - 1];
      };
      await clientA.waitFor((messages) => latestStats(messages)?.connectedFans === 2, 4000, 'stats=2 on A');
      await clientB.waitFor((messages) => latestStats(messages)?.connectedFans === 2, 4000, 'stats=2 on B');
      expect(rtA.hub.localClientCount).toBe(1);
      expect(rtB.hub.localClientCount).toBe(1);
      expect(rtA.hub.connectedFans).toBe(2);
      expect(rtB.hub.connectedFans).toBe(2);

      // Ball produced/published by instance A's bus reaches sockets on both instances.
      const first = await produceNextBall('demo', { planner: () => makePlan({ runsBat: 4 }) });
      await publishBallResult(busA, first);
      await waitUntil(() => clientA.messages.some((m) => m.type === 'ball' && m.seq === 1), 'ball 1 on client A');
      await waitUntil(() => clientB.messages.some((m) => m.type === 'ball' && m.seq === 1), 'ball 1 on client B');
      for (const [client, name] of [
        [clientA, 'A'],
        [clientB, 'B'],
      ] as const) {
        const balls = client.messages.filter((m): m is Extract<WsServerEvent, { type: 'ball' }> => m.type === 'ball');
        expect(balls.map((ball) => ball.seq), `client ${name} ball list`).toEqual([1]);
        expect(balls[0]).toMatchObject({ replay: false, runsBat: 4, totalRuns: 4, legal: true });
        expect(balls[0]!.state).toMatchObject({ runs: 4, legalBalls: 1, nextPrediction: { innings: 1, over: 2 } });
      }
      expect(rtA.hub.getLastKnownSeq('demo')).toBe(1);
      expect(rtB.hub.getLastKnownSeq('demo')).toBe(1);

      // Ball 2 is published from instance B's bus: symmetric fan-out, ordered seq on both sockets.
      const second = await produceNextBall('demo', { planner: () => makePlan({ runsBat: 0 }) });
      await publishBallResult(busB, second);
      await waitUntil(() => clientA.messages.some((m) => m.type === 'ball' && m.seq === 2), 'ball 2 on client A');
      await waitUntil(() => clientB.messages.some((m) => m.type === 'ball' && m.seq === 2), 'ball 2 on client B');
      for (const client of [clientA, clientB]) {
        const seqs = client.messages.filter((m) => m.type === 'ball').map((m) => (m.type === 'ball' ? m.seq : 0));
        expect(seqs).toEqual([1, 2]);
      }
      // No duplicate deliveries from the Redis echo of either instance's own publishes.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(clientA.messages.filter((m) => m.type === 'ball')).toHaveLength(2);
      expect(clientB.messages.filter((m) => m.type === 'ball')).toHaveLength(2);

      // When client B leaves, instance A learns via presence that only 1 fan remains.
      await clientB.close();
      await clientA.waitFor((messages) => latestStats(messages)?.connectedFans === 1, 4000, 'stats=1 on A');
      expect(rtA.hub.connectedFans).toBe(1);
      expect(rtB.hub.localClientCount).toBe(0);

      await clientA.close();
    });
  });

  describe('Redis-down startup and Postgres outbox fallback (G1)', () => {
    const OFFLINE_REDIS_URL = 'redis://127.0.0.1:6399';

    beforeAll(async () => {
      await resetAndSeed();
    });

    beforeEach(async () => {
      await resetAndSeed();
    });

    afterAll(async () => {
      await closePools();
    });

    it('starts without throwing when Redis is unreachable and still delivers locally', async () => {
      const bus = new RedisEventBus(OFFLINE_REDIS_URL, `krikbuzz:test:offline:${randomUUID()}`);
      buses.push(bus);

      await expect(bus.start()).resolves.toBeUndefined();
      expect(bus.redisReady).toBe(false);

      const seen: RealtimeEvent[] = [];
      bus.subscribe((event) => seen.push(event));
      const ball = makeBallEvent(makeBall(1));
      await expect(bus.publish(ball)).resolves.toBeUndefined();
      expect(seen).toEqual([ball]);
    });

    it('fans live balls out across two instances and aggregates presence through Postgres when Redis is down', async () => {
      const channel = `krikbuzz:test:outbox:${randomUUID()}`;
      const busA = new RedisEventBus(OFFLINE_REDIS_URL, channel);
      const busB = new RedisEventBus(OFFLINE_REDIS_URL, channel);
      buses.push(busA, busB);
      await Promise.all([busA.start(), busB.start()]);
      expect(busA.redisReady).toBe(false);
      expect(busB.redisReady).toBe(false);

      const hubOptions = { presenceHeartbeatMs: 100, presenceTtlMs: 1000, presenceDebounceMs: 10 };
      const rtA = await startRealtimeServer(busA, hubOptions);
      const rtB = await startRealtimeServer(busB, hubOptions);
      servers.push(rtA, rtB);

      const clientA = await openWebSocket(`${rtA.wsUrl}?matchId=demo&since=0`);
      clients.push(clientA);
      await clientA.waitFor((messages) => messages.some((m) => m.type === 'resumed'), 5000, 'resumed on A');

      const clientB = await openWebSocket(`${rtB.wsUrl}?matchId=demo&since=0`);
      clients.push(clientB);
      await clientB.waitFor((messages) => messages.some((m) => m.type === 'resumed'), 5000, 'resumed on B');

      const latestStats = (messages: WsServerEvent[]) => {
        const stats = messages.filter((m): m is Extract<WsServerEvent, { type: 'stats' }> => m.type === 'stats');
        return stats[stats.length - 1];
      };

      // Presence heartbeats travel through the realtime_events outbox when Redis is down.
      clientA.send({ type: 'subscribe_stats' });
      clientB.send({ type: 'subscribe_stats' });
      await clientA.waitFor((messages) => latestStats(messages)?.connectedFans === 2, 6000, 'stats=2 on A');
      await clientB.waitFor((messages) => latestStats(messages)?.connectedFans === 2, 6000, 'stats=2 on B');
      expect(rtA.hub.connectedFans).toBe(2);
      expect(rtB.hub.connectedFans).toBe(2);

      // Ball 1 published by instance A reaches both sockets (local sync + peer outbox poll).
      const first = await produceNextBall('demo', { planner: () => makePlan({ runsBat: 4 }) });
      await publishBallResult(busA, first);
      await clientA.waitFor((messages) => messages.some((m) => m.type === 'ball' && m.seq === 1), 5000, 'ball 1 on A');
      await clientB.waitFor((messages) => messages.some((m) => m.type === 'ball' && m.seq === 1), 6000, 'ball 1 on B');

      // Ball 2 published by instance B reaches both sockets in the opposite direction.
      const second = await produceNextBall('demo', { planner: () => makePlan({ runsBat: 0 }) });
      await publishBallResult(busB, second);
      await clientA.waitFor((messages) => messages.some((m) => m.type === 'ball' && m.seq === 2), 6000, 'ball 2 on A');
      await clientB.waitFor((messages) => messages.some((m) => m.type === 'ball' && m.seq === 2), 5000, 'ball 2 on B');

      for (const [client, name] of [
        [clientA, 'A'],
        [clientB, 'B'],
      ] as const) {
        const balls = client.messages.filter(
          (m): m is Extract<WsServerEvent, { type: 'ball' }> => m.type === 'ball',
        );
        expect(balls.map((ball) => ball.seq), `client ${name} ball list`).toEqual([1, 2]);
        expect(balls[0]).toMatchObject({ replay: false, runsBat: 4, totalRuns: 4, state: { runs: 4, legalBalls: 1 } });
        expect(balls[1]).toMatchObject({ replay: false, runsBat: 0, totalRuns: 0, state: { runs: 4, legalBalls: 2 } });
      }

      // Allow several outbox poll cycles: Redis is down, so no duplicate deliveries may appear.
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(clientA.messages.filter((m) => m.type === 'ball')).toHaveLength(2);
      expect(clientB.messages.filter((m) => m.type === 'ball')).toHaveLength(2);

      // When the fan on B leaves, B's zero-fan presence reaches A through the outbox too.
      await clientB.close();
      await clientA.waitFor((messages) => latestStats(messages)?.connectedFans === 1, 6000, 'stats=1 on A');
      expect(rtA.hub.connectedFans).toBe(1);
      expect(rtB.hub.localClientCount).toBe(0);

      await clientA.close();
    });
  });
});
