import { bucketForRuns, type Bucket, type LeaderboardEntry } from '@krikbuzz/shared';
import type pg from 'pg';
import { getPool, type Queryable } from '../../db/pool';
import { notFound } from '../../http/errors';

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
