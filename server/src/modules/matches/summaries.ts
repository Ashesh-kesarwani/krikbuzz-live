import type { InningsSummary } from '@krikbuzz/shared';
import { getPool, type Queryable } from '../../db/pool';

interface SummaryRow {
  cycle_id: number;
  cycle_number: number;
  innings: 1 | 2;
  summary: string;
  highlights: string[];
  source: 'ai' | 'template';
  created_at: Date;
  updated_at: Date;
}

export function mapSummaryRow(row: SummaryRow): InningsSummary {
  return {
    cycleId: row.cycle_id,
    cycleNumber: row.cycle_number,
    innings: row.innings,
    summary: row.summary,
    highlights: row.highlights,
    source: row.source,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listSummariesForMatch(matchId: string, db: Queryable = getPool()): Promise<InningsSummary[]> {
  const result = await db.query<SummaryRow>(
    `SELECT s.cycle_id, c.number AS cycle_number, s.innings, s.summary, s.highlights, s.source,
            s.created_at, s.updated_at
       FROM innings_summaries s
       JOIN cycles c ON c.id = s.cycle_id
      WHERE s.match_id = $1
      ORDER BY s.cycle_id ASC, s.innings ASC`,
    [matchId],
  );
  return result.rows.map(mapSummaryRow);
}

export async function getSummary(
  cycleId: number,
  innings: number,
  db: Queryable = getPool(),
): Promise<InningsSummary | null> {
  const result = await db.query<SummaryRow>(
    `SELECT s.cycle_id, c.number AS cycle_number, s.innings, s.summary, s.highlights, s.source,
            s.created_at, s.updated_at
       FROM innings_summaries s
       JOIN cycles c ON c.id = s.cycle_id
      WHERE s.cycle_id = $1 AND s.innings = $2
      LIMIT 1`,
    [cycleId, innings],
  );
  const row = result.rows[0];
  return row ? mapSummaryRow(row) : null;
}
