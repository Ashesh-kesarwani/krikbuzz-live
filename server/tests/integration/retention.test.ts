import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { makePlan } from '../../src/modules/simulator/delivery';
import { produceNextBall } from '../../src/modules/simulator/engine';
import { cleanupOldCycles } from '../../src/modules/simulator/retention';
import { Simulator } from '../../src/modules/simulator/scheduler';
import { MemoryEventBus } from '../../src/realtime/bus';
import { resetAndSeed } from '../helpers/db';

const HOUR_MS = 3_600_000;

interface InsertedCycle {
  cycleId: number;
  inningsIds: number[];
  balls: number;
  innings: number;
  predictions: number;
  summaries: number;
}

/**
 * Insert a completed historical cycle with 2 innings, 1 ball per innings, 2 settled predictions
 * and 2 innings summaries so cascade deletion can be verified end to end.
 */
async function insertCompletedCycle(number: number, completedAt: Date, seeded: SeedResult): Promise<InsertedCycle> {
  const db = getPool();
  const startedAt = new Date(completedAt.getTime() - HOUR_MS);
  const cycle = await db.query<{ id: number }>(
    `INSERT INTO cycles (match_id, number, status, batting_first, winner_team, result_text, started_at, completed_at)
     VALUES ('demo', $1, 'completed', 'mum', 'mum', 'Old result', $2, $3)
     RETURNING id`,
    [number, startedAt, completedAt],
  );
  const cycleId = cycle.rows[0]!.id;
  const inningsIds: number[] = [];
  const seqBase = 9000 + number * 10;
  for (const inningsNo of [1, 2] as const) {
    const battingTeam = inningsNo === 1 ? 'mum' : 'che';
    const bowlingTeam = inningsNo === 1 ? 'che' : 'mum';
    const innings = await db.query<{ id: number }>(
      `INSERT INTO innings (
         match_id, cycle_id, innings, batting_team, bowling_team, runs, wickets, legal_balls, extras,
         fours, sixes, current_bowler, status, started_at, completed_at
       )
       VALUES ('demo', $1, $2, $3, $4, 10, 2, 12, 0, 1, 0, 'Praveen Selvam', 'completed', $5, $6)
       RETURNING id`,
      [cycleId, inningsNo, battingTeam, bowlingTeam, startedAt, completedAt],
    );
    const inningsId = innings.rows[0]!.id;
    inningsIds.push(inningsId);
    await db.query(
      `INSERT INTO balls (
         match_id, cycle_id, innings_id, seq, innings, over_no, ball_in_over, legal,
         batter, non_striker, bowler, runs_bat, extra_runs, wicket, commentary, commentary_source, created_at
       )
       VALUES ('demo', $1, $2, $3, $4, 1, 1, true, 'Arjun Rane', 'Rohan Iyer', 'Praveen Selvam', 0, 0, false,
               'Old dot ball.', 'template', $5)`,
      [cycleId, inningsId, seqBase + (inningsNo - 1), inningsNo, completedAt],
    );
    await db.query(
      `INSERT INTO predictions (user_id, match_id, cycle_id, innings, over_no, bucket, points, settled_at, created_at)
       VALUES ($1, 'demo', $2, $3, 1, '0-5', 10, $4, $4)`,
      [seeded.fan.id, cycleId, inningsNo, completedAt],
    );
    await db.query(
      `INSERT INTO innings_summaries (match_id, cycle_id, innings, summary, highlights, source, created_at, updated_at)
       VALUES ('demo', $1, $2, 'Old innings summary.', $3::jsonb, 'template', $4, $4)`,
      [cycleId, inningsNo, JSON.stringify(['Old highlight 1', 'Old highlight 2', 'Old highlight 3']), completedAt],
    );
  }
  return { cycleId, inningsIds, balls: 2, innings: 2, predictions: 2, summaries: 2 };
}

async function countForCycles(table: string, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const column = table === 'cycles' ? 'id' : 'cycle_id';
  const result = await getPool().query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM ${table} WHERE ${column} = ANY($1::bigint[])`,
    [ids],
  );
  return result.rows[0]?.count ?? 0;
}

async function cycleExists(id: number): Promise<boolean> {
  const result = await getPool().query('SELECT 1 FROM cycles WHERE id = $1', [id]);
  return (result.rowCount ?? 0) > 0;
}

async function waitUntilGone(id: number, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (await cycleExists(id)) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('old-cycle retention cleanup (Postgres integration)', () => {
  let seeded: SeedResult;
  const now = new Date('2026-12-26T12:00:00.000Z');
  const ago = (hours: number) => new Date(now.getTime() - hours * HOUR_MS);

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
  });

  afterAll(async () => {
    await closePools();
  });

  it('deletes only old completed cycles and their children, keeping live/recent cycles and the loop running', async () => {
    const recent = await insertCompletedCycle(10, ago(1), seeded);
    const oldButKept = await insertCompletedCycle(11, ago(30), seeded);
    const oldDelete1 = await insertCompletedCycle(12, ago(40), seeded);
    const oldDelete2 = await insertCompletedCycle(13, ago(72), seeded);

    // Even if the live cycle's timestamps look ancient, status/runtime protection must keep it.
    await getPool().query(`UPDATE cycles SET started_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [seeded.cycleId]);

    const runtimeBefore = await getPool().query(
      'SELECT current_cycle_id, last_seq FROM match_runtime WHERE match_id = $1',
      ['demo'],
    );

    const result = await cleanupOldCycles({ now, retentionHours: 24, keepCompleted: 2 });

    expect(result.deletedCycleIds).toEqual([oldDelete1.cycleId, oldDelete2.cycleId]);
    expect(result.deletedBalls).toBe(oldDelete1.balls + oldDelete2.balls);
    expect(result.deletedInnings).toBe(oldDelete1.innings + oldDelete2.innings);

    const deletedIds = [oldDelete1.cycleId, oldDelete2.cycleId];
    expect(await countForCycles('cycles', deletedIds)).toBe(0);
    for (const table of ['innings', 'balls', 'predictions', 'innings_summaries']) {
      expect(await countForCycles(table, deletedIds), `deleted ${table}`).toBe(0);
    }

    // Live cycle, its innings and the runtime pointer survived untouched.
    expect(await cycleExists(seeded.cycleId)).toBe(true);
    const liveInnings = await getPool().query('SELECT COUNT(*)::int AS count FROM innings WHERE cycle_id = $1', [
      seeded.cycleId,
    ]);
    expect(liveInnings.rows[0]).toEqual({ count: 1 });
    const runtimeAfter = await getPool().query(
      'SELECT current_cycle_id, last_seq FROM match_runtime WHERE match_id = $1',
      ['demo'],
    );
    expect(runtimeAfter.rows[0]).toEqual(runtimeBefore.rows[0]);

    // Recent completed cycle and the newest-K completed cycle kept all children.
    for (const kept of [recent, oldButKept]) {
      expect(await cycleExists(kept.cycleId)).toBe(true);
      expect(await countForCycles('innings', [kept.cycleId])).toBe(kept.innings);
      expect(await countForCycles('balls', [kept.cycleId])).toBe(kept.balls);
      expect(await countForCycles('predictions', [kept.cycleId])).toBe(kept.predictions);
      expect(await countForCycles('innings_summaries', [kept.cycleId])).toBe(kept.summaries);
    }

    // Running cleanup again is a no-op (idempotent) and the live loop keeps producing next seq.
    const again = await cleanupOldCycles({ now, retentionHours: 24, keepCompleted: 2 });
    expect(again.deletedCycleIds).toEqual([]);
    const next = await produceNextBall('demo', { planner: () => makePlan({ runsBat: 0 }) });
    expect(next.ball.seq).toBe(1);
    expect(next.ball.cycleId).toBe(seeded.cycleId);
    expect((await cycleExists(seeded.cycleId))).toBe(true);
  });

  it('never deletes a completed cycle still referenced by match_runtime.current_cycle_id', async () => {
    const referencedByRuntime = await insertCompletedCycle(20, ago(100), seeded);
    const newestCompleted = await insertCompletedCycle(21, ago(50), seeded);
    const oldest = await insertCompletedCycle(22, ago(200), seeded);
    await getPool().query('UPDATE match_runtime SET current_cycle_id = $2 WHERE match_id = $1', [
      'demo',
      referencedByRuntime.cycleId,
    ]);

    try {
      const result = await cleanupOldCycles({ now, retentionHours: 24, keepCompleted: 1 });
      // newestCompleted is kept by the newest-1 rule; referencedByRuntime is excluded by FK protection.
      expect(result.deletedCycleIds).toEqual([oldest.cycleId]);
      expect(await cycleExists(newestCompleted.cycleId)).toBe(true);
      expect(await cycleExists(referencedByRuntime.cycleId)).toBe(true);
      expect(await cycleExists(oldest.cycleId)).toBe(false);

      const joined = await getPool().query(
        `SELECT c.id FROM match_runtime r JOIN cycles c ON c.id = r.current_cycle_id WHERE r.match_id = $1`,
        ['demo'],
      );
      expect(joined.rows[0]).toEqual({ id: referencedByRuntime.cycleId });
    } finally {
      await getPool().query('UPDATE match_runtime SET current_cycle_id = $2 WHERE match_id = $1', [
        'demo',
        seeded.cycleId,
      ]);
    }
  });

  it('lets the simulator leader prune old cycles on leadership and on its cleanup interval', async () => {
    // Default retention keeps the newest 3 completed cycles, so the 4th-oldest is pruned.
    const oldOnLeadership = await insertCompletedCycle(30, ago(900), seeded);
    await insertCompletedCycle(31, ago(800), seeded);
    await insertCompletedCycle(32, ago(700), seeded);
    await insertCompletedCycle(33, ago(600), seeded);

    const directPool = new pg.Pool({
      connectionString: env.DATABASE_URL_DIRECT ?? env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 5_000,
    });
    directPool.on('error', () => undefined);
    const bus = new MemoryEventBus();
    await bus.start();

    const simulator = new Simulator({
      bus,
      matchId: 'demo',
      enabled: true,
      intervalMs: 5000,
      leaderRetryMs: 25,
      cleanupIntervalMs: 60,
      directPool,
      onProduced: () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    try {
      await simulator.start();
      expect(simulator.isLeader).toBe(true);
      await waitUntilGone(oldOnLeadership.cycleId, 'old cycle pruned on leadership');
      expect(await cycleExists(seeded.cycleId)).toBe(true);

      const oldOnInterval = await insertCompletedCycle(34, ago(1000), seeded);
      await waitUntilGone(oldOnInterval.cycleId, 'old cycle pruned by periodic cleanup');
      expect(await cycleExists(seeded.cycleId)).toBe(true);
    } finally {
      await simulator.stop().catch(() => undefined);
      await directPool.end().catch(() => undefined);
    }
  });
});
