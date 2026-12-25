import {
  TEAM_IDS,
  TEAMS,
  formatOvers,
  requiredRunRateOf,
  runRateOf,
  teamSide,
  type AskProof,
  type ProofBall,
  type TeamId,
  type WicketType,
} from '@krikbuzz/shared';
import type pg from 'pg';
import { withTransaction } from '../../db/pool';
import { notFound } from '../../http/errors';
import type { AskQuery, AskQueryType } from './queries';

/**
 * Ask fact resolver.
 *
 * Every number in an Ask answer is computed here by hand-written parameterized SQL (or read
 * from the live innings row), never by the LLM. The LLM at most picks the query type + params
 * and rephrases the deterministic answer under the numeric/name guard.
 *
 * All reads for one question happen in a single REPEATABLE READ transaction, so facts and
 * proof balls come from one consistent snapshot of the match.
 */

type QueryOf<T extends AskQueryType> = Extract<AskQuery, { queryType: T }>;

export interface AskResolution {
  queryType: AskQueryType;
  /** Deterministic, always-correct answer built only from SQL facts. */
  answer: string;
  proof: AskProof;
  /** Structured facts fed to the AI phrasing prompt and numeric/name allowlist. */
  facts: Record<string, unknown>;
  /** False for "not started yet" / "no records yet" answers (kept deterministic, no AI phrasing). */
  hasData: boolean;
}

interface RuntimeRow {
  current_cycle_id: number;
  cycle_number: number;
  overs_per_innings: number;
  result_text: string | null;
}

interface InningsRow {
  innings: 1 | 2;
  batting_team: TeamId;
  bowling_team: TeamId;
  runs: number;
  wickets: number;
  legal_balls: number;
  extras: number;
  fours: number;
  sixes: number;
  target: number | null;
  status: 'live' | 'completed';
}

interface AskContext {
  matchId: string;
  cycleId: number;
  cycleNumber: number;
  oversPerInnings: number;
  resultText: string | null;
  inningsByNumber: Map<1 | 2, InningsRow>;
  /** Innings currently in progress (1 or 2). */
  liveInnings: 1 | 2;
}

interface ProofRow {
  seq: number;
  cycle_id: number;
  innings: 1 | 2;
  over_no: number;
  ball_in_over: number;
  legal: boolean;
  total_runs: number;
  batter: string;
  bowler: string;
  wicket: boolean;
  commentary: string | null;
}

const PROOF_COLUMNS =
  'b.seq, b.cycle_id, b.innings, b.over_no, b.ball_in_over, b.legal, b.total_runs, b.batter, b.bowler, b.wicket, b.commentary';

const round2 = (value: number): number => Math.round(value * 100) / 100;
const plural = (n: number, singular: string, pluralForm = `${singular}s`): string =>
  `${n} ${n === 1 ? singular : pluralForm}`;
const fixed2 = (n: number): string => n.toFixed(2);
const ordinal = (n: 1 | 2): string => (n === 1 ? 'first' : 'second');

function mapProofBall(row: ProofRow): ProofBall {
  return {
    seq: row.seq,
    cycleId: row.cycle_id,
    innings: row.innings,
    over: row.over_no,
    ballInOver: row.ball_in_over,
    label: `Over ${row.over_no}.${row.ball_in_over}`,
    legal: row.legal,
    totalRuns: row.total_runs,
    batter: row.batter,
    bowler: row.bowler,
    wicket: row.wicket,
    text: row.commentary ?? `${row.batter} vs ${row.bowler}: ${plural(row.total_runs, 'run')}`,
  };
}

/** Latest `limit` balls matching `where`, returned in chronological order for proof. */
async function lastBalls(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number,
): Promise<ProofBall[]> {
  const result = await client.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS} FROM balls b WHERE ${where} ORDER BY b.seq DESC LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  return result.rows.reverse().map(mapProofBall);
}

/** Oldest `limit` balls matching `where`, chronological (used for a single over). */
async function firstBalls(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number,
): Promise<ProofBall[]> {
  const result = await client.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS} FROM balls b WHERE ${where} ORDER BY b.seq ASC LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  return result.rows.map(mapProofBall);
}

function playerTeamName(player: string): string {
  for (const id of TEAM_IDS) {
    if (TEAMS[id].players.includes(player)) return TEAMS[id].name;
  }
  return 'Unknown';
}

/** Static SQL fragment for scope: a specific innings of the current cycle, or the whole cycle. */
function inningFilter(scope: 1 | 2 | 'cycle'): string {
  return scope === 'cycle' ? '' : ' AND b.innings = $2';
}

function scopeInningsParam(scope: 1 | 2 | 'cycle'): number[] {
  return scope === 'cycle' ? [] : [scope];
}

function scopeLabel(scope: 1 | 2 | 'cycle', ctx: AskContext, teamName?: string): string {
  if (scope === 'cycle') return 'this cycle';
  if (teamName) return `the ${teamName} innings`;
  return `the ${ordinal(scope)} innings`;
}

async function loadContext(client: pg.PoolClient, matchId: string): Promise<AskContext> {
  const runtimeResult = await client.query<RuntimeRow>(
    `SELECT mr.current_cycle_id, c.number AS cycle_number, m.overs_per_innings, c.result_text
       FROM matches m
       JOIN match_runtime mr ON mr.match_id = m.id
       JOIN cycles c ON c.id = mr.current_cycle_id
      WHERE m.id = $1`,
    [matchId],
  );
  const runtime = runtimeResult.rows[0];
  if (!runtime) throw notFound('Match not found');

  const inningsResult = await client.query<InningsRow>(
    `SELECT innings, batting_team, bowling_team, runs, wickets, legal_balls, extras, fours, sixes, target, status
       FROM innings
      WHERE cycle_id = $1
      ORDER BY innings ASC`,
    [runtime.current_cycle_id],
  );
  const inningsByNumber = new Map<1 | 2, InningsRow>();
  for (const row of inningsResult.rows) inningsByNumber.set(row.innings, row);
  const live =
    inningsResult.rows.find((row) => row.status === 'live') ?? inningsResult.rows[inningsResult.rows.length - 1];

  return {
    matchId,
    cycleId: runtime.current_cycle_id,
    cycleNumber: runtime.cycle_number,
    oversPerInnings: runtime.overs_per_innings,
    resultText: runtime.result_text,
    inningsByNumber,
    liveInnings: live?.innings ?? 1,
  };
}

// ---------------------------------------------------------------------------
// score
// ---------------------------------------------------------------------------

async function resolveScore(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'score'>): Promise<AskResolution> {
  const requested = query.params.innings === 'current' ? ctx.liveInnings : query.params.innings;
  const innings = ctx.inningsByNumber.get(requested);
  if (!innings) {
    return {
      queryType: 'score',
      answer: `The ${ordinal(requested)} innings has not started yet.`,
      proof: {
        summary: `No ${ordinal(requested)}-innings score in cycle ${ctx.cycleNumber} yet.`,
        balls: [],
      },
      facts: { cycleNumber: ctx.cycleNumber, innings: requested },
      hasData: false,
    };
  }

  const batting = teamSide(innings.batting_team);
  const bowling = teamSide(innings.bowling_team);
  const overs = formatOvers(innings.legal_balls);
  const runRate = runRateOf(innings.runs, innings.legal_balls);
  const ballsRemaining = Math.max(0, ctx.oversPerInnings * 6 - innings.legal_balls);

  let requiredRuns: number | null = null;
  let requiredBalls: number | null = null;
  let requiredRunRate: number | null = null;
  if (innings.innings === 2 && innings.target !== null) {
    requiredRuns = Math.max(0, innings.target - innings.runs);
    requiredBalls = ballsRemaining;
    requiredRunRate = requiredRuns > 0 ? requiredRunRateOf(requiredRuns, requiredBalls) : 0;
  }

  // Outcome of a finished chase, preferring the engine's stored result text.
  let outcome: string | null = ctx.resultText;
  let margin: number | null = null;
  if (innings.status === 'completed' && innings.innings === 2 && innings.target !== null) {
    if (!outcome) {
      if (innings.runs >= innings.target) {
        margin = 10 - innings.wickets;
        outcome = `${batting.name} won by ${plural(margin, 'wicket')}`;
      } else if (innings.runs === innings.target - 1) {
        outcome = 'The match was tied';
      } else {
        margin = innings.target - 1 - innings.runs;
        outcome = `${bowling.name} won by ${plural(margin, 'run')}`;
      }
    }
  }
  const chaseTarget = innings.innings === 2 ? (innings.target ?? innings.runs + 1) : innings.runs + 1;
  const live = innings.status === 'live';

  let answer: string;
  if (innings.innings === 1) {
    answer = live
      ? `${batting.name} are ${innings.runs}/${innings.wickets} in ${overs} overs against ${bowling.name}, scoring at ${fixed2(runRate)} an over with ${plural(ballsRemaining, 'ball')} left in the innings.`
      : `${batting.name} finished their first innings on ${innings.runs}/${innings.wickets} in ${overs} overs against ${bowling.name} (run rate ${fixed2(runRate)}), setting a target of ${innings.runs + 1}.`;
  } else if (live && innings.target !== null && requiredRuns !== null && requiredBalls !== null) {
    const rateText = requiredRunRate !== null ? ` (required run rate ${fixed2(requiredRunRate)})` : '';
    answer = `${batting.name} are ${innings.runs}/${innings.wickets} in ${overs} overs chasing ${innings.target} against ${bowling.name}. They need ${plural(requiredRuns, 'run')} from ${plural(requiredBalls, 'ball')}${rateText}.`;
  } else {
    answer = `${batting.name} finished on ${innings.runs}/${innings.wickets} in ${overs} overs chasing ${chaseTarget} against ${bowling.name} (run rate ${fixed2(runRate)}).`;
    if (outcome) answer += ` ${outcome}.`;
  }

  const balls = await firstBalls(
    client,
    `b.cycle_id = $1 AND b.innings = $2 AND b.over_no = (SELECT MAX(over_no) FROM balls WHERE cycle_id = $1 AND innings = $2)`,
    [ctx.cycleId, requested],
    12,
  );

  return {
    queryType: 'score',
    answer,
    proof: {
      summary: `Scorecard: ${batting.name} ${innings.runs}/${innings.wickets} in ${overs} overs (run rate ${fixed2(runRate)}). Proof shows the latest over${balls.length ? '' : ' — no balls bowled yet'}.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      innings: requested,
      status: innings.status,
      battingTeam: batting.name,
      bowlingTeam: bowling.name,
      runs: innings.runs,
      wickets: innings.wickets,
      overs,
      legalBalls: innings.legal_balls,
      runRate,
      extras: innings.extras,
      ballsRemaining,
      chaseTarget,
      target: innings.target,
      requiredRuns,
      requiredBalls,
      requiredRunRate,
      outcome,
      margin,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// over_runs
// ---------------------------------------------------------------------------

async function resolveOverRuns(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'over_runs'>): Promise<AskResolution> {
  const requested = query.params.innings === 'current' ? ctx.liveInnings : query.params.innings;
  const over = query.params.over;
  const innings = ctx.inningsByNumber.get(requested);
  if (!innings) {
    return {
      queryType: 'over_runs',
      answer: `The ${ordinal(requested)} innings has not started yet, so over ${over} has not been bowled.`,
      proof: { summary: `No ${ordinal(requested)}-innings data for over ${over} yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, innings: requested, over },
      hasData: false,
    };
  }

  const batting = teamSide(innings.batting_team);
  const totalsResult = await client.query<{
    runs: number;
    wickets: number;
    legal_balls: number;
    deliveries: number;
    fours: number;
    sixes: number;
  }>(
    `SELECT COALESCE(SUM(total_runs), 0)::int AS runs,
            COUNT(*) FILTER (WHERE wicket)::int AS wickets,
            COUNT(*) FILTER (WHERE legal)::int AS legal_balls,
            COUNT(*)::int AS deliveries,
            COUNT(*) FILTER (WHERE runs_bat = 4)::int AS fours,
            COUNT(*) FILTER (WHERE runs_bat = 6)::int AS sixes
       FROM balls
      WHERE cycle_id = $1 AND innings = $2 AND over_no = $3`,
    [ctx.cycleId, requested, over],
  );
  const totals = totalsResult.rows[0]!;
  if (totals.deliveries === 0) {
    return {
      queryType: 'over_runs',
      answer: `Over ${over} of the ${batting.name} innings has not been bowled yet.`,
      proof: { summary: `No deliveries recorded in over ${over} of the ${batting.name} innings yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, innings: requested, over, battingTeam: batting.name },
      hasData: false,
    };
  }

  const balls = await firstBalls(
    client,
    'b.cycle_id = $1 AND b.innings = $2 AND b.over_no = $3',
    [ctx.cycleId, requested, over],
    12,
  );
  const boundaryNote =
    totals.fours + totals.sixes > 0
      ? `, including ${plural(totals.fours, 'four')} and ${plural(totals.sixes, 'six', 'sixes')}`
      : '';

  return {
    queryType: 'over_runs',
    answer: `Over ${over} of the ${batting.name} innings: ${plural(totals.runs, 'run')}, ${plural(totals.wickets, 'wicket')}${boundaryNote}.`,
    proof: {
      summary: `Over ${over} (${batting.name} innings): ${plural(totals.runs, 'run')} from ${plural(totals.deliveries, 'delivery', 'deliveries')} (${totals.legal_balls} legal).`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      innings: requested,
      over,
      battingTeam: batting.name,
      runs: totals.runs,
      wickets: totals.wickets,
      legalBalls: totals.legal_balls,
      deliveries: totals.deliveries,
      fours: totals.fours,
      sixes: totals.sixes,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// top_scorer
// ---------------------------------------------------------------------------

interface ScorerRow {
  player: string;
  batting_team: TeamId;
  runs: number;
  balls_faced: number;
  fours: number;
  sixes: number;
}

async function resolveTopScorer(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'top_scorer'>): Promise<AskResolution> {
  const scope = query.params.scope;
  const scopeInnings = scope === 'cycle' ? null : ctx.inningsByNumber.get(scope);
  if (scope !== 'cycle' && !scopeInnings) {
    return {
      queryType: 'top_scorer',
      answer: `The ${ordinal(scope)} innings has not started yet.`,
      proof: { summary: `No ${ordinal(scope)}-innings batting data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope },
      hasData: false,
    };
  }

  const scopeTeamName = scopeInnings ? teamSide(scopeInnings.batting_team).name : undefined;
  const label = scopeLabel(scope, ctx, scopeTeamName);
  const result = await client.query<ScorerRow>(
    `SELECT b.batter AS player,
            i.batting_team,
            SUM(b.runs_bat)::int AS runs,
            COUNT(*) FILTER (WHERE b.extra_type IS DISTINCT FROM 'wide')::int AS balls_faced,
            COUNT(*) FILTER (WHERE b.runs_bat = 4)::int AS fours,
            COUNT(*) FILTER (WHERE b.runs_bat = 6)::int AS sixes
       FROM balls b
       JOIN innings i ON i.id = b.innings_id
      WHERE b.cycle_id = $1${inningFilter(scope)}
      GROUP BY b.batter, i.batting_team
     HAVING SUM(b.runs_bat) > 0
      ORDER BY runs DESC, balls_faced ASC, b.batter ASC
      LIMIT 1`,
    [ctx.cycleId, ...scopeInningsParam(scope)],
  );
  const row = result.rows[0];
  if (!row) {
    return {
      queryType: 'top_scorer',
      answer: `No runs have been scored in ${label} yet.`,
      proof: { summary: `No batting data in ${label} yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, scopeLabel: label },
      hasData: false,
    };
  }

  const teamName = teamSide(row.batting_team).name;
  const playerBalls =
    scope === 'cycle'
      ? await lastBalls(client, 'b.cycle_id = $1 AND b.batter = $2', [ctx.cycleId, row.player], 8)
      : await lastBalls(
          client,
          'b.cycle_id = $1 AND b.innings = $2 AND b.batter = $3',
          [ctx.cycleId, scope, row.player],
          8,
        );
  const balls = playerBalls;
  const answer = `${row.player} (${teamName}) is the leading run scorer in ${label} with ${plural(row.runs, 'run')} off ${plural(row.balls_faced, 'ball')}, including ${plural(row.fours, 'four')} and ${plural(row.sixes, 'six', 'sixes')}.`;

  return {
    queryType: 'top_scorer',
    answer,
    proof: {
      summary: `Leading scorer in ${label}: ${row.player} (${teamName}) with ${plural(row.runs, 'run')} from ${plural(row.balls_faced, 'ball')}. Proof shows up to the last ${balls.length} balls faced.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      scope,
      player: row.player,
      team: teamName,
      runs: row.runs,
      ballsFaced: row.balls_faced,
      fours: row.fours,
      sixes: row.sixes,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// top_bowler
// ---------------------------------------------------------------------------

interface BowlerRow {
  player: string;
  bowling_team: TeamId;
  wickets: number;
  runs_conceded: number;
  legal_balls: number;
}

async function resolveTopBowler(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'top_bowler'>): Promise<AskResolution> {
  const scope = query.params.scope;
  const scopeInnings = scope === 'cycle' ? null : ctx.inningsByNumber.get(scope);
  if (scope !== 'cycle' && !scopeInnings) {
    return {
      queryType: 'top_bowler',
      answer: `The ${ordinal(scope)} innings has not started yet.`,
      proof: { summary: `No ${ordinal(scope)}-innings bowling data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope },
      hasData: false,
    };
  }

  const scopeTeamName = scopeInnings ? teamSide(scopeInnings.bowling_team).name : undefined;
  const label = scopeLabel(scope, ctx, scopeTeamName);
  const result = await client.query<BowlerRow>(
    `SELECT b.bowler AS player,
            i.bowling_team,
            COUNT(*) FILTER (WHERE b.wicket)::int AS wickets,
            COALESCE(SUM(CASE WHEN b.extra_type IN ('bye', 'legbye') THEN b.runs_bat ELSE b.runs_bat + b.extra_runs END), 0)::int AS runs_conceded,
            COUNT(*) FILTER (WHERE b.legal)::int AS legal_balls
       FROM balls b
       JOIN innings i ON i.id = b.innings_id
      WHERE b.cycle_id = $1${inningFilter(scope)}
      GROUP BY b.bowler, i.bowling_team
     HAVING COUNT(*) FILTER (WHERE b.wicket) > 0
      ORDER BY wickets DESC, runs_conceded ASC, legal_balls DESC, b.bowler ASC
      LIMIT 1`,
    [ctx.cycleId, ...scopeInningsParam(scope)],
  );
  const row = result.rows[0];
  if (!row) {
    return {
      queryType: 'top_bowler',
      answer: `No wickets have been taken in ${label} yet.`,
      proof: { summary: `No wickets in ${label} yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, scopeLabel: label },
      hasData: false,
    };
  }

  const teamName = teamSide(row.bowling_team).name;
  const economy = row.legal_balls > 0 ? round2((row.runs_conceded * 6) / row.legal_balls) : 0;
  const economyText = row.legal_balls > 0 ? ` (economy ${fixed2(economy)})` : '';
  const balls = await lastBalls(
    client,
    `b.cycle_id = $1 AND b.bowler = $2${scope === 'cycle' ? '' : ' AND b.innings = $3'}`,
    [ctx.cycleId, row.player, ...(scope === 'cycle' ? [] : [scope])],
    8,
  );

  return {
    queryType: 'top_bowler',
    answer: `${row.player} (${teamName}) leads the bowling in ${label} with ${plural(row.wickets, 'wicket')} for ${plural(row.runs_conceded, 'run')} from ${plural(row.legal_balls, 'legal ball')}${economyText}.`,
    proof: {
      summary: `Leading bowler in ${label}: ${row.player} (${teamName}) with ${plural(row.wickets, 'wicket')} for ${plural(row.runs_conceded, 'run')} from ${plural(row.legal_balls, 'legal ball')}. Proof shows up to the last ${balls.length} deliveries bowled.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      scope,
      player: row.player,
      team: teamName,
      wickets: row.wickets,
      runsConceded: row.runs_conceded,
      legalBalls: row.legal_balls,
      economy,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// boundaries
// ---------------------------------------------------------------------------

async function resolveBoundaries(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'boundaries'>): Promise<AskResolution> {
  const { kind, scope } = query.params;
  const scopeInnings = scope === 'cycle' ? null : ctx.inningsByNumber.get(scope);
  if (scope !== 'cycle' && !scopeInnings) {
    return {
      queryType: 'boundaries',
      answer: `The ${ordinal(scope)} innings has not started yet, so there are no boundaries to report.`,
      proof: { summary: `No ${ordinal(scope)}-innings data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, kind },
      hasData: false,
    };
  }

  const teamName = scopeInnings ? teamSide(scopeInnings.batting_team).name : undefined;
  const label = scopeLabel(scope, ctx, teamName);
  const prefix = scope === 'cycle' ? 'In this cycle' : `In the ${teamName} innings`;
  const counted = await client.query<{ fours: number; sixes: number }>(
    `SELECT COUNT(*) FILTER (WHERE b.runs_bat = 4)::int AS fours,
            COUNT(*) FILTER (WHERE b.runs_bat = 6)::int AS sixes
       FROM balls b
      WHERE b.cycle_id = $1${inningFilter(scope)}`,
    [ctx.cycleId, ...scopeInningsParam(scope)],
  );
  const fours = counted.rows[0]?.fours ?? 0;
  const sixes = counted.rows[0]?.sixes ?? 0;
  const total = kind === 'fours' ? fours : kind === 'sixes' ? sixes : fours + sixes;
  const answer =
    kind === 'fours'
      ? `${prefix} there have been ${plural(fours, 'four')}.`
      : kind === 'sixes'
        ? `${prefix} there have been ${plural(sixes, 'six', 'sixes')}.`
        : `${prefix} there have been ${plural(fours, 'four')} and ${plural(sixes, 'six', 'sixes')} (${plural(total, 'boundary', 'boundaries')} in total).`;

  const kindFilter = kind === 'fours' ? ' AND b.runs_bat = 4' : kind === 'sixes' ? ' AND b.runs_bat = 6' : ' AND b.runs_bat IN (4, 6)';
  const balls = await lastBalls(
    client,
    `b.cycle_id = $1${inningFilter(scope)}${kindFilter}`,
    [ctx.cycleId, ...scopeInningsParam(scope)],
    10,
  );

  return {
    queryType: 'boundaries',
    answer,
    proof: {
      summary: `Boundaries in ${label}: ${plural(fours, 'four')} and ${plural(sixes, 'six', 'sixes')}. Proof shows the most recent ${balls.length} boundary deliveries.`,
      balls,
    },
    facts: { cycleNumber: ctx.cycleNumber, scope, kind, fours, sixes, total },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// last_wicket
// ---------------------------------------------------------------------------

interface WicketRow extends ProofRow {
  innings_id: number;
  runs_bat: number;
  extra_runs: number;
  extra_type: string | null;
  wicket_type: WicketType | null;
  dismissed_batter: string | null;
  score_at: number;
  wicket_at: number;
}

function dismissalPhrase(wicketType: WicketType | null, bowler: string): string {
  switch (wicketType) {
    case 'bowled':
      return `bowled by ${bowler}`;
    case 'caught':
      return `caught off ${bowler}`;
    case 'lbw':
      return `lbw off ${bowler}`;
    case 'stumped':
      return `stumped off ${bowler}`;
    default:
      return `dismissed by ${bowler}`;
  }
}

async function resolveLastWicket(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'last_wicket'>): Promise<AskResolution> {
  const requested = query.params.innings === 'current' ? ctx.liveInnings : query.params.innings;
  const innings = ctx.inningsByNumber.get(requested);
  if (!innings) {
    return {
      queryType: 'last_wicket',
      answer: `The ${ordinal(requested)} innings has not started yet, so no wickets have fallen.`,
      proof: { summary: `No ${ordinal(requested)}-innings data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, innings: requested },
      hasData: false,
    };
  }

  const batting = teamSide(innings.batting_team);
  const result = await client.query<WicketRow>(
    `SELECT ${PROOF_COLUMNS}, b.innings_id, b.runs_bat, b.extra_runs, b.extra_type, b.wicket_type, b.dismissed_batter,
            (SELECT COALESCE(SUM(x.total_runs), 0)::int FROM balls x
              WHERE x.cycle_id = b.cycle_id AND x.innings = b.innings AND x.seq <= b.seq) AS score_at,
            (SELECT COUNT(*)::int FROM balls x
              WHERE x.cycle_id = b.cycle_id AND x.innings = b.innings AND x.seq <= b.seq AND x.wicket) AS wicket_at
       FROM balls b
      WHERE b.cycle_id = $1 AND b.innings = $2 AND b.wicket
      ORDER BY b.seq DESC
      LIMIT 1`,
    [ctx.cycleId, requested],
  );
  const wicket = result.rows[0];
  if (!wicket) {
    return {
      queryType: 'last_wicket',
      answer: `No wickets have fallen in the ${batting.name} innings yet.`,
      proof: { summary: `No wickets in the ${batting.name} innings so far.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, innings: requested, battingTeam: batting.name },
      hasData: false,
    };
  }

  const dismissed = wicket.dismissed_batter ?? wicket.batter;
  const phrase = dismissalPhrase(wicket.wicket_type, wicket.bowler);
  const balls = await lastBalls(
    client,
    'b.cycle_id = $1 AND b.innings = $2 AND b.seq <= $3',
    [ctx.cycleId, requested, wicket.seq],
    6,
  );
  const overText = `${wicket.over_no}.${wicket.ball_in_over}`;

  return {
    queryType: 'last_wicket',
    answer: `Last wicket in the ${batting.name} innings: ${dismissed} was ${phrase}, falling at ${wicket.score_at}/${wicket.wicket_at} in over ${overText}.`,
    proof: {
      summary: `Last wicket: ${dismissed} (${wicket.wicket_type ?? 'wicket'}) at ${wicket.score_at}/${wicket.wicket_at} in over ${overText}. Proof shows the deliveries leading up to the wicket.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      innings: requested,
      battingTeam: batting.name,
      dismissedBatter: dismissed,
      wicketType: wicket.wicket_type,
      bowler: wicket.bowler,
      over: wicket.over_no,
      ballInOver: wicket.ball_in_over,
      scoreAtWicket: wicket.score_at,
      wicketsAtWicket: wicket.wicket_at,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// last_cycle_result
// ---------------------------------------------------------------------------

interface CompletedCycleRow {
  id: number;
  number: number;
  batting_first: TeamId;
  winner_team: TeamId | null;
  result_text: string | null;
}

async function resolveLastCycleResult(client: pg.PoolClient, ctx: AskContext): Promise<AskResolution> {
  const result = await client.query<CompletedCycleRow>(
    `SELECT id, number, batting_first, winner_team, result_text
       FROM cycles
      WHERE match_id = $1 AND status = 'completed'
      ORDER BY number DESC
      LIMIT 1`,
    [ctx.matchId],
  );
  const cycle = result.rows[0];
  if (!cycle) {
    return {
      queryType: 'last_cycle_result',
      answer: 'No cycle has been completed yet; the current cycle is still in progress.',
      proof: { summary: 'No completed cycle in this match yet.', balls: [] },
      facts: { currentCycleNumber: ctx.cycleNumber },
      hasData: false,
    };
  }

  const battingFirst = teamSide(cycle.batting_first).name;
  const winnerTeam = cycle.winner_team ? teamSide(cycle.winner_team).name : null;
  let resultText = cycle.result_text;
  if (!resultText) {
    if (winnerTeam) resultText = `${winnerTeam} won`;
    else {
      const inningsResult = await client.query<{ runs: number }>(
        'SELECT runs FROM innings WHERE cycle_id = $1 ORDER BY innings ASC',
        [cycle.id],
      );
      const [first, second] = inningsResult.rows;
      resultText =
        first && second && first.runs === second.runs ? 'The match was tied' : 'The match ended without a result';
    }
  }
  const balls = await lastBalls(client, 'b.cycle_id = $1', [cycle.id], 6);

  return {
    queryType: 'last_cycle_result',
    answer: `Cycle ${cycle.number} finished: ${resultText}.`,
    proof: {
      summary: `Completed cycle ${cycle.number} (${battingFirst} batted first): ${resultText}. Proof shows the last ${balls.length} deliveries of the cycle.`,
      balls,
    },
    facts: {
      completedCycleNumber: cycle.number,
      battingFirstTeam: battingFirst,
      winnerTeam,
      resultText,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// player_runs
// ---------------------------------------------------------------------------

async function resolvePlayerRuns(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'player_runs'>): Promise<AskResolution> {
  const { player, scope } = query.params;
  const teamName = playerTeamName(player);
  const scopeInnings = scope === 'cycle' ? null : ctx.inningsByNumber.get(scope);
  if (scope !== 'cycle' && !scopeInnings) {
    return {
      queryType: 'player_runs',
      answer: `${player} (${teamName}) has no batting record in the ${ordinal(scope)} innings yet.`,
      proof: { summary: `No ${ordinal(scope)}-innings data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, player, team: teamName },
      hasData: false,
    };
  }

  const battingTeamName = scopeInnings ? teamSide(scopeInnings.batting_team).name : undefined;
  const label = scopeLabel(scope, ctx, battingTeamName);
  const result = await client.query<{
    runs: number;
    balls_faced: number;
    fours: number;
    sixes: number;
    deliveries: number;
  }>(
    `SELECT COALESCE(SUM(b.runs_bat), 0)::int AS runs,
            COUNT(*) FILTER (WHERE b.extra_type IS DISTINCT FROM 'wide')::int AS balls_faced,
            COUNT(*) FILTER (WHERE b.runs_bat = 4)::int AS fours,
            COUNT(*) FILTER (WHERE b.runs_bat = 6)::int AS sixes,
            COUNT(*)::int AS deliveries
       FROM balls b
      WHERE b.cycle_id = $1 AND b.batter = $2${scope === 'cycle' ? '' : ' AND b.innings = $3'}`,
    [ctx.cycleId, player, ...(scope === 'cycle' ? [] : [scope])],
  );
  const row = result.rows[0];
  if (!row || row.deliveries === 0) {
    return {
      queryType: 'player_runs',
      answer: `${player} (${teamName}) has no batting record in ${label} yet.`,
      proof: { summary: `No batting data for ${player} in ${label} yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, player, team: teamName, scopeLabel: label },
      hasData: false,
    };
  }

  const strikeRate = row.balls_faced > 0 ? round2((row.runs / row.balls_faced) * 100) : 0;
  const balls = await lastBalls(
    client,
    `b.cycle_id = $1 AND b.batter = $2${scope === 'cycle' ? '' : ' AND b.innings = $3'}`,
    [ctx.cycleId, player, ...(scope === 'cycle' ? [] : [scope])],
    8,
  );

  return {
    queryType: 'player_runs',
    answer: `${player} (${teamName}) has scored ${plural(row.runs, 'run')} off ${plural(row.balls_faced, 'ball')} in ${label}, with ${plural(row.fours, 'four')} and ${plural(row.sixes, 'six', 'sixes')} (strike rate ${fixed2(strikeRate)}).`,
    proof: {
      summary: `Batting record for ${player} (${teamName}) in ${label}: ${plural(row.runs, 'run')} off ${plural(row.balls_faced, 'ball')}. Proof shows up to the last ${balls.length} balls faced.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      scope,
      player,
      team: teamName,
      runs: row.runs,
      ballsFaced: row.balls_faced,
      fours: row.fours,
      sixes: row.sixes,
      strikeRate,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// player_wickets
// ---------------------------------------------------------------------------

async function resolvePlayerWickets(client: pg.PoolClient, ctx: AskContext, query: QueryOf<'player_wickets'>): Promise<AskResolution> {
  const { player, scope } = query.params;
  const teamName = playerTeamName(player);
  const scopeInnings = scope === 'cycle' ? null : ctx.inningsByNumber.get(scope);
  if (scope !== 'cycle' && !scopeInnings) {
    return {
      queryType: 'player_wickets',
      answer: `${player} (${teamName}) has no bowling record in the ${ordinal(scope)} innings yet.`,
      proof: { summary: `No ${ordinal(scope)}-innings data yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, player, team: teamName },
      hasData: false,
    };
  }

  const bowlingTeamName = scopeInnings ? teamSide(scopeInnings.bowling_team).name : undefined;
  const label = scopeLabel(scope, ctx, bowlingTeamName);
  const result = await client.query<{
    wickets: number;
    runs_conceded: number;
    legal_balls: number;
    deliveries: number;
  }>(
    `SELECT COUNT(*) FILTER (WHERE b.wicket)::int AS wickets,
            COALESCE(SUM(CASE WHEN b.extra_type IN ('bye', 'legbye') THEN b.runs_bat ELSE b.runs_bat + b.extra_runs END), 0)::int AS runs_conceded,
            COUNT(*) FILTER (WHERE b.legal)::int AS legal_balls,
            COUNT(*)::int AS deliveries
       FROM balls b
      WHERE b.cycle_id = $1 AND b.bowler = $2${scope === 'cycle' ? '' : ' AND b.innings = $3'}`,
    [ctx.cycleId, player, ...(scope === 'cycle' ? [] : [scope])],
  );
  const row = result.rows[0];
  if (!row || row.deliveries === 0) {
    return {
      queryType: 'player_wickets',
      answer: `${player} (${teamName}) has no bowling record in ${label} yet.`,
      proof: { summary: `No bowling data for ${player} in ${label} yet.`, balls: [] },
      facts: { cycleNumber: ctx.cycleNumber, scope, player, team: teamName, scopeLabel: label },
      hasData: false,
    };
  }

  const economy = row.legal_balls > 0 ? round2((row.runs_conceded * 6) / row.legal_balls) : 0;
  const economyText = row.legal_balls > 0 ? ` (economy ${fixed2(economy)})` : '';
  const balls = await lastBalls(
    client,
    `b.cycle_id = $1 AND b.bowler = $2${scope === 'cycle' ? '' : ' AND b.innings = $3'}`,
    [ctx.cycleId, player, ...(scope === 'cycle' ? [] : [scope])],
    8,
  );

  return {
    queryType: 'player_wickets',
    answer: `${player} (${teamName}) has taken ${plural(row.wickets, 'wicket')} for ${plural(row.runs_conceded, 'run')} from ${plural(row.legal_balls, 'legal ball')} in ${label}${economyText}.`,
    proof: {
      summary: `Bowling record for ${player} (${teamName}) in ${label}: ${plural(row.wickets, 'wicket')} for ${plural(row.runs_conceded, 'run')} from ${plural(row.legal_balls, 'legal ball')}. Proof shows up to the last ${balls.length} deliveries bowled.`,
      balls,
    },
    facts: {
      cycleNumber: ctx.cycleNumber,
      scope,
      player,
      team: teamName,
      wickets: row.wickets,
      runsConceded: row.runs_conceded,
      legalBalls: row.legal_balls,
      deliveries: row.deliveries,
      economy,
    },
    hasData: true,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function computeResolution(
  client: pg.PoolClient,
  ctx: AskContext,
  query: AskQuery,
): Promise<AskResolution> {
  switch (query.queryType) {
    case 'score':
      return resolveScore(client, ctx, query);
    case 'over_runs':
      return resolveOverRuns(client, ctx, query);
    case 'top_scorer':
      return resolveTopScorer(client, ctx, query);
    case 'top_bowler':
      return resolveTopBowler(client, ctx, query);
    case 'boundaries':
      return resolveBoundaries(client, ctx, query);
    case 'last_wicket':
      return resolveLastWicket(client, ctx, query);
    case 'last_cycle_result':
      return resolveLastCycleResult(client, ctx);
    case 'player_runs':
      return resolvePlayerRuns(client, ctx, query);
    case 'player_wickets':
      return resolvePlayerWickets(client, ctx, query);
  }
}

/**
 * Resolve one validated Ask query against a single consistent DB snapshot.
 * Throws 404 when the match does not exist.
 */
export async function resolveAskQuery(matchId: string, query: AskQuery): Promise<AskResolution> {
  return withTransaction(
    async (client) => {
      const ctx = await loadContext(client, matchId);
      return computeResolution(client, ctx, query);
    },
    { isolation: 'repeatable read' },
  );
}
