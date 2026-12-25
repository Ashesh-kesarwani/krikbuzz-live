import type {
  Ball,
  CommentarySource,
  ExtraType,
  WicketType,
} from '@krikbuzz/shared';
import { getPool, type Queryable } from '../../db/pool';

export interface BallRow {
  id: number;
  match_id: string;
  cycle_id: number;
  cycle_number: number;
  innings_id: number;
  seq: number;
  innings: 1 | 2;
  over_no: number;
  ball_in_over: number;
  legal: boolean;
  batter: string;
  non_striker: string;
  bowler: string;
  runs_bat: number;
  extra_runs: number;
  total_runs: number;
  extra_type: ExtraType | null;
  wicket: boolean;
  wicket_type: WicketType | null;
  dismissed_batter: string | null;
  commentary: string | null;
  commentary_source: CommentarySource | null;
  created_at: Date;
}

/** Columns for a full Ball row, joined with cycle number. Expects tables aliased `b` and `c`. */
export const BALL_SELECT = `
  SELECT b.id, b.match_id, b.cycle_id, c.number AS cycle_number, b.innings_id, b.seq,
         b.innings, b.over_no, b.ball_in_over, b.legal, b.batter, b.non_striker, b.bowler,
         b.runs_bat, b.extra_runs, b.total_runs, b.extra_type, b.wicket, b.wicket_type,
         b.dismissed_batter, b.commentary, b.commentary_source, b.created_at
    FROM balls b
    JOIN cycles c ON c.id = b.cycle_id
`;

export function mapBallRow(row: BallRow): Ball {
  return {
    seq: row.seq,
    matchId: row.match_id,
    cycleId: row.cycle_id,
    cycleNumber: row.cycle_number,
    innings: row.innings,
    over: row.over_no,
    ballInOver: row.ball_in_over,
    legal: row.legal,
    batter: row.batter,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    runsBat: row.runs_bat,
    extraRuns: row.extra_runs,
    totalRuns: row.total_runs,
    extraType: row.extra_type,
    wicket: row.wicket,
    wicketType: row.wicket_type,
    dismissedBatter: row.dismissed_batter,
    commentary: row.commentary,
    commentarySource: row.commentary_source,
    createdAt: row.created_at.toISOString(),
  };
}

export interface QueryBallsOptions {
  matchId: string;
  since: number;
  upToSeq?: number;
  limit?: number;
}

/** Fetch balls with seq > since in ascending seq order (optionally bounded / batched). */
export async function queryBalls(options: QueryBallsOptions, db: Queryable = getPool()): Promise<Ball[]> {
  const params: unknown[] = [options.matchId, options.since];
  let sql = `${BALL_SELECT} WHERE b.match_id = $1 AND b.seq > $2`;
  if (options.upToSeq !== undefined) {
    params.push(options.upToSeq);
    sql += ` AND b.seq <= $${params.length}`;
  }
  sql += ' ORDER BY b.seq ASC';
  if (options.limit !== undefined) {
    params.push(options.limit);
    sql += ` LIMIT $${params.length}`;
  }
  const result = await db.query<BallRow>(sql, params);
  return result.rows.map(mapBallRow);
}

export async function listBallsSince(matchId: string, since: number, limit?: number): Promise<Ball[]> {
  return queryBalls({ matchId, since, limit });
}

export async function listBallsInRange(
  matchId: string,
  afterSeq: number,
  upToSeq: number,
  limit: number,
  db: Queryable = getPool(),
): Promise<Ball[]> {
  if (upToSeq <= afterSeq) return [];
  return queryBalls({ matchId, since: afterSeq, upToSeq, limit }, db);
}

export async function getBallBySeq(matchId: string, seq: number, db: Queryable = getPool()): Promise<Ball | null> {
  const result = await db.query<BallRow>(
    `${BALL_SELECT} WHERE b.match_id = $1 AND b.seq = $2 LIMIT 1`,
    [matchId, seq],
  );
  const row = result.rows[0];
  return row ? mapBallRow(row) : null;
}

export async function getBallsForOver(
  cycleId: number,
  innings: number,
  overNo: number,
  db: Queryable = getPool(),
): Promise<Ball[]> {
  const result = await db.query<BallRow>(
    `${BALL_SELECT} WHERE b.cycle_id = $1 AND b.innings = $2 AND b.over_no = $3 ORDER BY b.seq ASC`,
    [cycleId, innings, overNo],
  );
  return result.rows.map(mapBallRow);
}

export async function getLatestBallInInnings(inningsId: number, db: Queryable = getPool()): Promise<Ball | null> {
  const result = await db.query<BallRow>(
    `${BALL_SELECT} WHERE b.innings_id = $1 ORDER BY b.seq DESC LIMIT 1`,
    [inningsId],
  );
  const row = result.rows[0];
  return row ? mapBallRow(row) : null;
}

export async function getLatestBallInCycle(cycleId: number, db: Queryable = getPool()): Promise<Ball | null> {
  const result = await db.query<BallRow>(
    `${BALL_SELECT} WHERE b.cycle_id = $1 ORDER BY b.seq DESC LIMIT 1`,
    [cycleId],
  );
  const row = result.rows[0];
  return row ? mapBallRow(row) : null;
}
