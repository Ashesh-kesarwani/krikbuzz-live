import type pg from 'pg';
import { env } from '../../config/env';
import { getPool, withTransaction } from '../../db/pool';

export interface RetentionOptions {
  /** Completed cycles older than this many hours become deletion candidates. */
  retentionHours?: number;
  /** Newest N completed cycles per match are always kept, even if older than the cutoff. */
  keepCompleted?: number;
  /** Clock override for tests. */
  now?: Date;
  /** Limit cleanup to one match (defaults to all matches). */
  matchId?: string;
  pool?: pg.Pool;
}

export interface RetentionResult {
  cutoff: string;
  deletedCycleIds: number[];
  deletedBalls: number;
  deletedInnings: number;
}

/**
 * Delete only very old, completed simulator cycles. Never resets or rewrites live state:
 *
 * - Live cycles (`status = 'live'`) and the cycle referenced by `match_runtime.current_cycle_id`
 *   are never touched, even if their timestamps look old.
 * - The newest `keepCompleted` completed cycles per match stay for recent history/leaderboards.
 * - Only completed cycles older than `retentionHours` beyond that window are removed.
 * - Foreign keys cascade to innings, balls, predictions and innings summaries; chat/users/matches
 *   and `match_runtime.last_seq` are untouched, so the simulator continues with strictly higher seq.
 *
 * The transaction-level advisory lock serializes cleanup if multiple instances call it at once.
 */
export async function cleanupOldCycles(options: RetentionOptions = {}): Promise<RetentionResult> {
  const retentionHours = options.retentionHours ?? env.CYCLE_RETENTION_HOURS;
  const keepCompleted = options.keepCompleted ?? env.CYCLE_RETENTION_KEEP;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionHours * 3_600_000);
  const pool = options.pool ?? getPool();

  return withTransaction(
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['krikbuzz:cycles:retention']);

      const candidates = await client.query<{ id: number }>(
        `WITH ranked AS (
           SELECT c.id,
                  c.match_id,
                  c.completed_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY c.match_id
                    ORDER BY c.completed_at DESC NULLS LAST, c.id DESC
                  ) AS rn
             FROM cycles c
            WHERE c.status = 'completed'
              AND NOT EXISTS (
                SELECT 1 FROM match_runtime r WHERE r.current_cycle_id = c.id
              )
         )
         SELECT id
           FROM ranked
          WHERE rn > $3::bigint
            AND completed_at < $1
            AND ($2::text IS NULL OR match_id = $2)
          ORDER BY id`,
        [cutoff, options.matchId ?? null, keepCompleted],
      );

      const candidateIds = candidates.rows.map((row) => Number(row.id));
      if (candidateIds.length === 0) {
        return { cutoff: cutoff.toISOString(), deletedCycleIds: [], deletedBalls: 0, deletedInnings: 0 };
      }

      const [ballCount, inningsCount] = await Promise.all([
        client.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM balls WHERE cycle_id = ANY($1::bigint[])',
          [candidateIds],
        ),
        client.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM innings WHERE cycle_id = ANY($1::bigint[])',
          [candidateIds],
        ),
      ]);

      const deleted = await client.query<{ id: number }>(
        `DELETE FROM cycles c
          WHERE c.id = ANY($1::bigint[])
            AND c.status = 'completed'
            AND NOT EXISTS (
              SELECT 1 FROM match_runtime r WHERE r.current_cycle_id = c.id
            )
          RETURNING c.id`,
        [candidateIds],
      );

      return {
        cutoff: cutoff.toISOString(),
        deletedCycleIds: deleted.rows.map((row) => Number(row.id)),
        deletedBalls: ballCount.rows[0]?.count ?? 0,
        deletedInnings: inningsCount.rows[0]?.count ?? 0,
      };
    },
    { pool },
  );
}
