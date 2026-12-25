import { z } from 'zod';
import {
  bucketForRuns,
  type Bucket,
  type LeaderboardEntry,
  type Prediction,
} from '@krikbuzz/shared';
import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../db/pool';
import { conflict, notFound } from '../../http/errors';
import { getMatchState } from '../matches/state';

interface LeaderboardRow {
  user_id: string;
  name: string;
  points: number;
  exact_hits: number;
  predictions: number;
}

export type LeaderboardScope = 'all' | 'cycle';

/**
 * Ranked leaderboard from settled predictions only.
 * Ties break by exact hits, then fewer predictions (better accuracy), then name.
 */
export async function getLeaderboard(
  matchId: string,
  scope: LeaderboardScope,
  cycleId?: number,
  db: Queryable = getPool(),
): Promise<LeaderboardEntry[]> {
  const match = await db.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
  if (!match.rowCount) throw notFound('Match not found');

  let resolvedCycleId: number | null = null;
  if (scope === 'cycle') {
    if (cycleId !== undefined) {
      resolvedCycleId = cycleId;
    } else {
      const runtime = await db.query<{ current_cycle_id: number }>(
        'SELECT current_cycle_id FROM match_runtime WHERE match_id = $1',
        [matchId],
      );
      const row = runtime.rows[0];
      if (!row) throw notFound('Match not found');
      resolvedCycleId = row.current_cycle_id;
    }
  }

  const result = await db.query<LeaderboardRow>(
    `WITH scoped AS (
       SELECT p.user_id,
              SUM(p.points)::int AS points,
              COUNT(*) FILTER (WHERE p.points = 10)::int AS exact_hits,
              COUNT(*)::int AS predictions
         FROM predictions p
        WHERE p.match_id = $1
          AND p.points IS NOT NULL
          AND ($2::bigint IS NULL OR p.cycle_id = $2::bigint)
        GROUP BY p.user_id
     )
     SELECT sc.user_id, u.name, sc.points, sc.exact_hits, sc.predictions
       FROM scoped sc
       JOIN users u ON u.id = sc.user_id
      ORDER BY sc.points DESC, sc.exact_hits DESC, sc.predictions ASC, u.name ASC, u.id ASC`,
    [matchId, resolvedCycleId],
  );

  return result.rows.map((row, index) => ({
    rank: index + 1,
    userId: row.user_id,
    name: row.name,
    points: row.points,
    exactHits: row.exact_hits,
    predictions: row.predictions,
  }));
}

export type CycleSelector = 'current' | number;

export interface LeaderboardResponse {
  scope: 'all' | 'cycle';
  cycleId: number;
  leaderboard: LeaderboardEntry[];
}

async function currentCycleId(matchId: string, db: Queryable): Promise<number> {
  const result = await db.query<{ current_cycle_id: number }>(
    'SELECT current_cycle_id FROM match_runtime WHERE match_id = $1',
    [matchId],
  );
  const row = result.rows[0];
  if (!row) throw notFound('Match not found');
  return row.current_cycle_id;
}

/** Resolve 'current' or a numeric cycle id, verifying the cycle belongs to this match. */
export async function resolveCycle(
  matchId: string,
  selector: CycleSelector,
  db: Queryable = getPool(),
): Promise<number> {
  const current = await currentCycleId(matchId, db);
  if (selector === 'current') return current;
  if (selector === current) return current;
  const exists = await db.query('SELECT 1 FROM cycles WHERE id = $1 AND match_id = $2', [selector, matchId]);
  if (!exists.rowCount) throw notFound('Cycle not found');
  return selector;
}

/**
 * Leaderboard response. No cycle selector -> cumulative across all cycles.
 * `current` or a cycle id -> settled predictions for that cycle.
 */
export async function leaderboardFor(
  matchId: string,
  cycleSelector?: CycleSelector,
  db: Queryable = getPool(),
): Promise<LeaderboardResponse> {
  const current = await currentCycleId(matchId, db);
  if (cycleSelector === undefined) {
    return {
      scope: 'all',
      cycleId: current,
      leaderboard: await getLeaderboard(matchId, 'all', undefined, db),
    };
  }
  const cycleId = await resolveCycle(matchId, cycleSelector, db);
  return {
    scope: 'cycle',
    cycleId,
    leaderboard: await getLeaderboard(matchId, 'cycle', cycleId, db),
  };
}

export const createPredictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

export type CreatePredictionInput = z.infer<typeof createPredictionSchema>;

interface PredictionRow {
  id: number;
  match_id: string;
  cycle_id: number;
  innings: 1 | 2;
  over_no: number;
  bucket: Bucket;
  points: number | null;
  created_at: Date;
}

function mapPredictionRow(row: PredictionRow): Prediction {
  return {
    id: row.id,
    matchId: row.match_id,
    cycleId: row.cycle_id,
    innings: row.innings,
    over: row.over_no,
    bucket: row.bucket,
    points: row.points,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Place the single prediction for the next (not yet started) over.
 *
 * Safety against the ticker: the transaction locks the same match_runtime row that
 * produceNextBall locks FOR UPDATE. If a delivery starts the over first, this waits,
 * then sees the updated state and rejects with OVER_LOCKED. Two identical requests
 * are serialized too; the unique (user_id, cycle_id, innings, over_no) constraint is
 * the final backstop.
 */
export async function createPrediction(
  matchId: string,
  userId: string,
  input: CreatePredictionInput,
): Promise<Prediction> {
  return withTransaction(async (client) => {
    const runtime = await client.query<{ current_cycle_id: number }>(
      'SELECT current_cycle_id FROM match_runtime WHERE match_id = $1 FOR UPDATE',
      [matchId],
    );
    const runtimeRow = runtime.rows[0];
    if (!runtimeRow) throw notFound('Match not found');

    const state = await getMatchState(matchId, client);
    const next = state.nextPrediction;
    if (!next) throw conflict('PREDICTIONS_CLOSED', 'No over is currently open for predictions');

    if (input.innings < state.innings) {
      throw conflict('OVER_LOCKED', 'Predictions for this innings are locked because it has already ended');
    }
    if (input.innings > state.innings) {
      throw conflict(
        'PREDICTION_NOT_OPEN',
        `Predictions are only open for the next over (innings ${next.innings}, over ${next.over})`,
      );
    }
    if (input.over < next.over) {
      throw conflict('OVER_LOCKED', 'Predictions for this over are locked because it has already started');
    }
    if (input.over > next.over) {
      throw conflict(
        'PREDICTION_NOT_OPEN',
        `Predictions are only open for the next over (innings ${next.innings}, over ${next.over})`,
      );
    }

    let inserted: PredictionRow;
    try {
      const result = await client.query<PredictionRow>(
        `INSERT INTO predictions (user_id, match_id, cycle_id, innings, over_no, bucket)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, match_id, cycle_id, innings, over_no, bucket, points, created_at`,
        [userId, matchId, runtimeRow.current_cycle_id, input.innings, input.over, input.bucket],
      );
      inserted = result.rows[0]!;
    } catch (error) {
      // 23505 = unique_violation on (user_id, cycle_id, innings, over_no)
      if ((error as { code?: string }).code === '23505') {
        throw conflict('PREDICTION_EXISTS', 'You have already predicted this over');
      }
      throw error;
    }

    return mapPredictionRow(inserted);
  });
}

/** The authenticated user's predictions for one cycle (default: the live cycle). */
export async function listMyPredictions(
  matchId: string,
  userId: string,
  selector: CycleSelector = 'current',
  db: Queryable = getPool(),
): Promise<{ cycleId: number; predictions: Prediction[] }> {
  const cycleId = await resolveCycle(matchId, selector, db);
  const result = await db.query<PredictionRow>(
    `SELECT id, match_id, cycle_id, innings, over_no, bucket, points, created_at
       FROM predictions
      WHERE user_id = $1 AND match_id = $2 AND cycle_id = $3
      ORDER BY innings ASC, over_no ASC, id ASC`,
    [userId, matchId, cycleId],
  );
  return { cycleId, predictions: result.rows.map(mapPredictionRow) };
}

export interface OverSettlement {
  runs: number;
  bucket: Bucket;
  settled: number;
}

/**
 * Settle every pending prediction for one completed (or innings-ending) over.
 * Uses the sum of all deliveries in that over, including wides and no-balls.
 */
export async function settlePredictionsForOver(
  client: pg.PoolClient,
  input: { cycleId: number; innings: 1 | 2; overNo: number; runs: number },
): Promise<OverSettlement> {
  const bucket = bucketForRuns(input.runs);
  const result = await client.query(
    `UPDATE predictions
        SET points = CASE
              WHEN bucket = $4::text THEN 10
              WHEN abs(
                array_position(ARRAY['0-5', '6-10', '11+'], bucket) -
                array_position(ARRAY['0-5', '6-10', '11+'], $4::text)
              ) = 1 THEN 3
              ELSE 0
            END,
            settled_at = now()
      WHERE cycle_id = $1
        AND innings = $2
        AND over_no = $3
        AND points IS NULL
      RETURNING id`,
    [input.cycleId, input.innings, input.overNo, bucket],
  );
  return { runs: input.runs, bucket, settled: result.rowCount ?? 0 };
}
