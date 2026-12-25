import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_MATCH_ID } from '@krikbuzz/shared';
import { env } from '../../src/config/env';
import { closePools, getPool } from '../../src/db/pool';
import { MemoryEventBus } from '../../src/realtime/bus';
import { Simulator } from '../../src/modules/simulator/scheduler';
import { resetAndSeed } from '../helpers/db';

interface Produced {
  seq: number;
  at: number;
  createdAt: number;
  source: 'A' | 'B' | 'C';
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('simulator leader election & cadence (Postgres advisory lock integration)', () => {
  const pools: pg.Pool[] = [];
  const simulators: Simulator[] = [];

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    await resetAndSeed();
  });

  afterEach(async () => {
    for (const simulator of simulators.splice(0)) {
      await simulator.stop().catch(() => undefined);
    }
    for (const pool of pools.splice(0)) {
      await pool.end().catch(() => undefined);
    }
  });

  afterAll(async () => {
    await closePools();
  });

  function makePool(): pg.Pool {
    const pool = new pg.Pool({
      connectionString: env.DATABASE_URL_DIRECT ?? env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 5_000,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return pool;
  }

  function makeSimulator(
    source: 'A' | 'B' | 'C',
    produced: Produced[],
    options: { intervalMs: number; leaderRetryMs?: number; errors?: string[] },
  ): Simulator {
    const simulator = new Simulator({
      bus: new MemoryEventBus(),
      matchId: DEMO_MATCH_ID,
      enabled: true,
      intervalMs: options.intervalMs,
      leaderRetryMs: options.leaderRetryMs ?? 30,
      directPool: makePool(),
      logger: {
        info: () => undefined,
        warn: (message) => {
          // Keep shutdown noise out of test output but surface unexpected errors through assertions.
          void message;
        },
        error: (message) => options.errors?.push(message),
      },
      onProduced: (result) => {
        const createdAt = Date.parse(result.ball.createdAt);
        produced.push({ seq: result.ball.seq, at: Date.now(), createdAt, source });
      },
    });
    simulators.push(simulator);
    return simulator;
  }

  it('elects exactly one leader among simultaneously starting instances and produces sequential balls', async () => {
    const produced: Produced[] = [];
    const errors: string[] = [];
    const simA = makeSimulator('A', produced, { intervalMs: 120, errors });
    const simB = makeSimulator('B', produced, { intervalMs: 120, errors });

    await Promise.all([simA.start(), simB.start()]);
    expect(Number(simA.isLeader) + Number(simB.isLeader)).toBe(1);

    await waitUntil(() => produced.length >= 4, '4 produced balls', 4000);

    const leader = simA.isLeader ? simA : simB;
    const standby = simA.isLeader ? simB : simA;
    expect(leader.isLeader).toBe(true);
    expect(standby.isLeader).toBe(false);
    expect(leader.leaderConnectionPid).toEqual(expect.any(Number));
    expect(standby.leaderConnectionPid).toBeNull();

    // Only the leader ever produced; seq is contiguous with no duplicates.
    const producedByA = produced.filter((p) => p.source === 'A').length;
    const producedByB = produced.filter((p) => p.source === 'B').length;
    expect(producedByA === 0 || producedByB === 0).toBe(true);
    expect(produced.map((p) => p.seq)).toEqual(Array.from({ length: produced.length }, (_, i) => i + 1));

    const db = getPool();
    const rows = await db.query(
      `SELECT COUNT(*)::int AS balls, COUNT(DISTINCT seq)::int AS distinct_seq, MIN(seq)::int AS min_seq, MAX(seq)::int AS max_seq
         FROM balls WHERE match_id = $1`,
      [DEMO_MATCH_ID],
    );
    expect(rows.rows[0]).toEqual({ balls: produced.length, distinct_seq: produced.length, min_seq: 1, max_seq: produced.length });
    const runtime = await db.query('SELECT last_seq FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]).toEqual({ last_seq: produced.length });

    // The standby never committed a ball: SQL count equals what the leader callback saw.
    expect(errors).toEqual([]);
    expect(produced.at(-1)!.at - produced[0]!.at).toBeLessThan(3000);
  });

  it('fails over to the standby when the leader stops, keeping seq contiguous and the 2.5 s cadence', async () => {
    const produced: Produced[] = [];
    const simA = makeSimulator('A', produced, { intervalMs: 2500, leaderRetryMs: 25 });
    const simB = makeSimulator('B', produced, { intervalMs: 2500, leaderRetryMs: 25 });

    await Promise.all([simA.start(), simB.start()]);
    const firstLeader = simA.isLeader ? simA : simB;
    const secondLeader = simA.isLeader ? simB : simA;
    expect(firstLeader.isLeader).toBe(true);
    expect(secondLeader.isLeader).toBe(false);

    await waitUntil(() => produced.length >= 1, 'first ball', 3000);
    const firstBall = produced[0]!;
    expect(firstBall.seq).toBe(1);
    expect(firstLeader.leaderConnectionPid).toEqual(expect.any(Number));

    // Kill the leader right after its first delivery: the standby must take over and
    // schedule the next ball at first-ball-created_at + interval, not a fresh+full interval.
    await firstLeader.stop();
    expect(firstLeader.isLeader).toBe(false);
    expect(firstLeader.leaderConnectionPid).toBeNull();
    await waitUntil(() => secondLeader.isLeader, 'standby promotion', 2000);
    expect(secondLeader.leaderConnectionPid).toEqual(expect.any(Number));

    await waitUntil(() => produced.length >= 2, 'second ball after failover', 4000);
    const secondBall = produced[1]!;
    expect(secondBall.seq).toBe(2);
    expect(secondBall.source).not.toBe(firstBall.source);
    const gap = secondBall.createdAt - firstBall.createdAt;
    // Cadence is aligned to the previous ball (2.5 s), so failover adds no new cycle.
    expect(gap).toBeGreaterThanOrEqual(2400);
    expect(gap).toBeLessThan(3000);

    // Third ball confirms the new leader keeps ticking on its own.
    await waitUntil(() => produced.length >= 3, 'third ball on new leader', 4000);
    expect(produced[2]!.seq).toBe(3);
    expect(produced[2]!.source).toBe(secondBall.source);
    expect(produced.map((p) => p.seq)).toEqual([1, 2, 3]);

    const db = getPool();
    const rows = await db.query(
      `SELECT COUNT(*)::int AS balls, COUNT(DISTINCT seq)::int AS distinct_seq, MIN(seq)::int AS min_seq, MAX(seq)::int AS max_seq
         FROM balls WHERE match_id = $1`,
      [DEMO_MATCH_ID],
    );
    expect(rows.rows[0]).toEqual({ balls: 3, distinct_seq: 3, min_seq: 1, max_seq: 3 });
    const runtime = await db.query('SELECT last_seq FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]).toEqual({ last_seq: 3 });

    // Stopping the new leader leaves nobody ticking; no duplicate or extra balls appear.
    await secondLeader.stop();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(produced).toHaveLength(3);
  });

  it('supports a three-instance race with a single leader and fast interval recovery', async () => {
    const produced: Produced[] = [];
    const errors: string[] = [];
    const simA = makeSimulator('A', produced, { intervalMs: 150, errors });
    const simB = makeSimulator('B', produced, { intervalMs: 150, errors });
    const simC = makeSimulator('C', produced, { intervalMs: 150, errors });
    await Promise.all([simA.start(), simB.start(), simC.start()]);
    expect([simA, simB, simC].filter((sim) => sim.isLeader)).toHaveLength(1);

    await waitUntil(() => produced.length >= 3, '3 balls from one leader', 4000);
    const leader = [simA, simB, simC].find((sim) => sim.isLeader)!;
    const others = [simA, simB, simC].filter((sim) => sim !== leader);
    const beforeCount = produced.length;
    await leader.stop();
    await waitUntil(() => others.some((sim) => sim.isLeader), 'one of two standbys promoted', 2000);
    await waitUntil(() => produced.length >= beforeCount + 2, 'new leader produces two balls', 4000);

    expect([simA, simB, simC].filter((sim) => sim.isLeader)).toHaveLength(1);
    expect(produced.map((p) => p.seq)).toEqual(Array.from({ length: produced.length }, (_, i) => i + 1));
    const postFailover = produced.slice(beforeCount);
    expect(new Set(postFailover.map((p) => p.source)).size).toBe(1);
    expect(postFailover[0]!.source).not.toBe(leader === simA ? 'A' : leader === simB ? 'B' : 'C');
    // Recovery is quick at small intervals (250 ms fallback when behind schedule).
    expect(postFailover[0]!.at - produced[beforeCount - 1]!.at).toBeLessThan(1500);
    expect(errors).toEqual([]);
  });
});
