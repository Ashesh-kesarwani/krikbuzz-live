import {
  TEAMS,
  formatOvers,
  requiredRunRateOf,
  runRateOf,
  teamSide,
  type InningsSummary,
  type MatchListItem,
  type MatchState,
  type PredictionTarget,
  type TeamId,
  type TeamSide,
} from '@krikbuzz/shared';
import { getPool, type Queryable } from '../../db/pool';
import { notFound } from '../../http/errors';
import { getBallsForOver, getLatestBallInCycle, getLatestBallInInnings } from './balls';
import { listSummariesForMatch } from './summaries';

interface RuntimeStateRow {
  current_cycle_id: number;
  last_seq: number;
  cycle_number: number;
  overs_per_innings: number;
}

interface InningsRow {
  id: number;
  match_id: string;
  cycle_id: number;
  innings: 1 | 2;
  batting_team: TeamId;
  bowling_team: TeamId;
  runs: number;
  wickets: number;
  legal_balls: number;
  extras: number;
  fours: number;
  sixes: number;
  striker_index: number;
  non_striker_index: number;
  next_batter_index: number;
  current_bowler: string;
  target: number | null;
  status: 'live' | 'completed';
}

interface MatchRow {
  id: string;
  title: string;
  venue: string;
  overs_per_innings: number;
}

function toSide(teamId: TeamId): TeamSide {
  return teamSide(teamId);
}

/**
 * Compute the next over that can still be predicted: the first over that has not
 * started yet. Illegal balls (wide/no-ball) can start an over without advancing
 * legal_balls, so we also look at the latest ball's over number.
 */
export function nextPredictionFor(
  innings: 1 | 2,
  legalBalls: number,
  latestBallOverNo: number | null,
  oversPerInnings: number,
): PredictionTarget | null {
  const completedOvers = Math.floor(legalBalls / 6);
  const currentOrLastOver = latestBallOverNo ?? 0;
  const nextOver = currentOrLastOver > completedOvers ? completedOvers + 2 : completedOvers + 1;
  if (nextOver > oversPerInnings || nextOver < 1) return null;
  return { innings, over: nextOver };
}

/** Build the complete public snapshot of a match from its live innings. */
export async function getMatchState(matchId: string, db: Queryable = getPool()): Promise<MatchState> {
  const runtimeResult = await db.query<RuntimeStateRow>(
    `SELECT mr.current_cycle_id, mr.last_seq, c.number AS cycle_number, m.overs_per_innings
       FROM match_runtime mr
       JOIN cycles c ON c.id = mr.current_cycle_id
       JOIN matches m ON m.id = mr.match_id
      WHERE mr.match_id = $1`,
    [matchId],
  );
  const runtime = runtimeResult.rows[0];
  if (!runtime) throw notFound('Match not found');

  const inningsResult = await db.query<InningsRow>(
    `SELECT * FROM innings WHERE cycle_id = $1 AND status = 'live' ORDER BY innings ASC LIMIT 1`,
    [runtime.current_cycle_id],
  );
  const innings = inningsResult.rows[0];
  if (!innings) {
    throw new Error(`Match ${matchId} has no live innings in cycle ${runtime.current_cycle_id}`);
  }
  if (!TEAMS[innings.batting_team] || !TEAMS[innings.bowling_team]) {
    throw new Error(`Unknown team in innings ${innings.id}`);
  }

  const latestInningsBall = await getLatestBallInInnings(innings.id, db);
  const displayOver = latestInningsBall?.over ?? 1;
  const [thisOver, lastBall] = await Promise.all([
    getBallsForOver(runtime.current_cycle_id, innings.innings, displayOver, db),
    getLatestBallInCycle(runtime.current_cycle_id, db),
  ]);

  const batting = TEAMS[innings.batting_team];
  const oversPerInnings = runtime.overs_per_innings;
  const target = innings.innings === 2 ? innings.target : null;
  const requiredRuns = target !== null ? Math.max(0, target - innings.runs) : null;
  const requiredBalls = target !== null ? Math.max(0, oversPerInnings * 6 - innings.legal_balls) : null;
  const requiredRunRate =
    requiredRuns !== null && requiredBalls !== null ? requiredRunRateOf(requiredRuns, requiredBalls) : null;

  const nextPrediction = nextPredictionFor(
    innings.innings,
    innings.legal_balls,
    latestInningsBall?.over ?? null,
    oversPerInnings,
  );

  return {
    matchId,
    cycleId: runtime.current_cycle_id,
    cycleNumber: runtime.cycle_number,
    status: 'live',
    innings: innings.innings,
    battingTeam: toSide(innings.batting_team),
    bowlingTeam: toSide(innings.bowling_team),
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legal_balls,
    overs: formatOvers(innings.legal_balls),
    runRate: runRateOf(innings.runs, innings.legal_balls),
    extras: innings.extras,
    target,
    requiredRuns,
    requiredBalls,
    requiredRunRate,
    striker: batting.players[innings.striker_index] ?? 'Unknown',
    nonStriker: batting.players[innings.non_striker_index] ?? 'Unknown',
    bowler: innings.current_bowler,
    oversPerInnings,
    thisOver,
    lastBall,
    nextPrediction,
    updatedAt: new Date().toISOString(),
  };
}

export interface MatchSnapshot {
  state: MatchState;
  lastSeq: number;
}

/** State + runtime last_seq read together (pass a repeatable-read client for a consistent snapshot). */
export async function getMatchSnapshot(matchId: string, db: Queryable = getPool()): Promise<MatchSnapshot> {
  const state = await getMatchState(matchId, db);
  const runtime = await db.query<{ last_seq: number }>('SELECT last_seq FROM match_runtime WHERE match_id = $1', [
    matchId,
  ]);
  const row = runtime.rows[0];
  if (!row) throw notFound('Match not found');
  return { state, lastSeq: row.last_seq };
}

export async function getLastSeq(matchId: string, db: Queryable = getPool()): Promise<number> {
  const result = await db.query<{ last_seq: number }>('SELECT last_seq FROM match_runtime WHERE match_id = $1', [matchId]);
  const row = result.rows[0];
  if (!row) throw notFound('Match not found');
  return row.last_seq;
}

export async function ensureMatchExists(matchId: string, db: Queryable = getPool()): Promise<void> {
  const result = await db.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
  if (!result.rowCount) throw notFound('Match not found');
}

interface MatchMetaRow extends MatchRow {
  created_at: Date;
}

export async function getMatchListItem(matchId: string, db: Queryable = getPool()): Promise<MatchListItem> {
  const metaResult = await db.query<MatchMetaRow>(
    'SELECT id, title, venue, overs_per_innings, created_at FROM matches WHERE id = $1',
    [matchId],
  );
  const meta = metaResult.rows[0];
  if (!meta) throw notFound('Match not found');
  const [state, summaries] = await Promise.all([getMatchState(matchId, db), listSummariesForMatch(matchId, db)]);
  return {
    id: meta.id,
    title: meta.title,
    venue: meta.venue,
    teams: { a: toSide('mum'), b: toSide('che') },
    oversPerInnings: meta.overs_per_innings,
    state,
    summaries,
  };
}

export async function listMatches(db: Queryable = getPool()): Promise<MatchListItem[]> {
  const ids = await db.query<{ id: string }>('SELECT id FROM matches ORDER BY created_at ASC, id ASC');
  const items: MatchListItem[] = [];
  for (const row of ids.rows) {
    items.push(await getMatchListItem(row.id, db));
  }
  return items;
}

export type { InningsSummary };
