import {
  BALLS_PER_OVER,
  DEMO_MATCH_ID,
  MAX_BALLS_PER_BOWLER,
  T20_OVERS,
  TEAMS,
  bucketForRuns,
  type Ball,
  type Bucket,
  type ExtraType,
  type MatchState,
  type TeamId,
  type TeamInfo,
  type WicketType,
} from '@krikbuzz/shared';
import type pg from 'pg';
import { withTransaction } from '../../db/pool';
import { notFound } from '../../http/errors';
import { templateBallCommentary } from '../commentary/templates';
import { BALL_SELECT, mapBallRow, type BallRow } from '../matches/balls';
import { getMatchState } from '../matches/state';
import { settlePredictionsForOver } from '../predictions/service';
import { createCycleWithFirstInnings } from './cycles';
import {
  legalFromPlan,
  makePlan,
  planDelivery,
  type DeliveryContext,
  type DeliveryPlan,
  type DeliveryPlanner,
  type Rng,
} from './delivery';
import { MAX_LEGAL_BALLS_PER_BOWLER } from './cycles';

interface RuntimeRow {
  current_cycle_id: number;
  last_seq: number;
  cycle_number: number;
  cycle_status: 'live' | 'completed';
  overs_per_innings: number;
}

interface SimInningsRow {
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

export interface ProduceBallOptions {
  planner?: DeliveryPlanner;
  rng?: Rng;
}

export interface SettlementInfo {
  cycleId: number;
  innings: 1 | 2;
  over: number;
  runs: number;
  bucket: Bucket;
  settled: number;
}

export interface InningsEndInfo {
  cycleId: number;
  cycleNumber: number;
  innings: 1 | 2;
  battingTeam: TeamId;
  bowlingTeam: TeamId;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: number;
  fours: number;
  sixes: number;
  target: number | null;
  resultText: string | null;
}

export interface CycleEndInfo {
  cycleId: number;
  cycleNumber: number;
  winnerTeam: TeamId | null;
  resultText: string;
  nextCycleId: number;
  nextCycleNumber: number;
}

export interface ProduceBallResult {
  ball: Ball;
  state: MatchState;
  settlement?: SettlementInfo;
  inningsEnded?: InningsEndInfo;
  cycleEnded?: CycleEndInfo;
}

/**
 * Pick the next bowler by rotating through the five bowling options, skipping the bowler
 * who just finished and anyone who has already bowled their four-over quota.
 */
export async function pickNextBowler(
  client: pg.PoolClient,
  inningsId: number,
  bowlingTeam: TeamInfo,
  justBowled: string,
): Promise<string> {
  const result = await client.query<{ bowler: string; balls: number }>(
    `SELECT bowler, COUNT(*)::int AS balls
       FROM balls
      WHERE innings_id = $1 AND legal = true
      GROUP BY bowler`,
    [inningsId],
  );
  const bowled = new Map(result.rows.map((row) => [row.bowler, row.balls]));
  const limit = MAX_BALLS_PER_BOWLER * BALLS_PER_OVER;
  const order = bowlingTeam.bowlers;
  const start = Math.max(0, order.indexOf(justBowled));
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length]!;
    if (candidate !== justBowled && (bowled.get(candidate) ?? 0) < limit) {
      return candidate;
    }
  }
  const fallback = order
    .filter((name) => name !== justBowled)
    .sort((a, b) => (bowled.get(a) ?? 0) - (bowled.get(b) ?? 0))[0];
  return fallback ?? justBowled;
}

function describeResult(
  battingTeam: TeamId,
  bowlingTeam: TeamId,
  runs: number,
  wickets: number,
  target: number,
): { winnerTeam: TeamId | null; resultText: string } {
  if (runs >= target) {
    const wicketsLeft = 10 - wickets;
    return {
      winnerTeam: battingTeam,
      resultText: `${TEAMS[battingTeam].name} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`,
    };
  }
  if (runs === target - 1) {
    return { winnerTeam: null, resultText: 'Match tied' };
  }
  const margin = target - 1 - runs;
  return {
    winnerTeam: bowlingTeam,
    resultText: `${TEAMS[bowlingTeam].name} won by ${margin} run${margin === 1 ? '' : 's'}`,
  };
}

/**
 * Produce exactly one delivery for a match inside a single transaction.
 *
 * Concurrency: the match_runtime row is locked FOR UPDATE, so the ticker (leader instance)
 * and admin /simulate calls are strictly serialized, even across instances.
 * Atomicity: seq increment, ball insert, score update, over settlement, innings/cycle
 * transition and next-cycle creation all commit together or roll back together.
 */
export async function produceNextBall(
  matchId: string = DEMO_MATCH_ID,
  options: ProduceBallOptions = {},
): Promise<ProduceBallResult> {
  return withTransaction(async (client) => {
    const runtimeResult = await client.query<RuntimeRow>(
      `SELECT mr.current_cycle_id, mr.last_seq, c.number AS cycle_number, c.status AS cycle_status,
              m.overs_per_innings
         FROM match_runtime mr
         JOIN cycles c ON c.id = mr.current_cycle_id
         JOIN matches m ON m.id = mr.match_id
        WHERE mr.match_id = $1
        FOR UPDATE OF mr`,
      [matchId],
    );
    const runtime = runtimeResult.rows[0];
    if (!runtime) throw notFound('Match not found');
    if (runtime.cycle_status !== 'live') {
      throw new Error(`Runtime for ${matchId} points at a non-live cycle ${runtime.current_cycle_id}`);
    }

    const inningsResult = await client.query<SimInningsRow>(
      `SELECT * FROM innings WHERE cycle_id = $1 AND status = 'live' ORDER BY innings ASC LIMIT 1 FOR UPDATE`,
      [runtime.current_cycle_id],
    );
    const inn = inningsResult.rows[0];
    if (!inn) throw new Error(`No live innings for cycle ${runtime.current_cycle_id}`);

    const battingTeam = TEAMS[inn.batting_team];
    const bowlingTeam = TEAMS[inn.bowling_team];
    if (!battingTeam || !bowlingTeam) throw new Error(`Unknown team in innings ${inn.id}`);
    if (runtime.overs_per_innings > T20_OVERS) throw new Error('Overs per innings cannot exceed 20');
    if (inn.innings === 2 && inn.target === null) throw new Error('Second innings has no target');

    const overNo = Math.floor(inn.legal_balls / BALLS_PER_OVER) + 1;
    const ballInOver = (inn.legal_balls % BALLS_PER_OVER) + 1;
    if (overNo > runtime.overs_per_innings) {
      throw new Error(`Innings ${inn.id} should already be complete (legal_balls=${inn.legal_balls})`);
    }

    const striker = battingTeam.players[inn.striker_index];
    const nonStriker = battingTeam.players[inn.non_striker_index];
    if (!striker || !nonStriker) throw new Error(`Invalid batter index in innings ${inn.id}`);

    const seq = runtime.last_seq + 1;
    const context: DeliveryContext = {
      seq,
      innings: inn.innings,
      overNo,
      ballInOver,
      legalBalls: inn.legal_balls,
      runs: inn.runs,
      wickets: inn.wickets,
      striker,
      nonStriker,
      bowler: inn.current_bowler,
      target: inn.target,
      oversPerInnings: runtime.overs_per_innings,
    };

    const planner = options.planner ?? ((ctx: DeliveryContext) => planDelivery(options.rng ?? Math.random));
    const plan: DeliveryPlan = makePlan(planner(context));
    const legal = legalFromPlan(plan);
    const totalRuns = plan.runsBat + plan.extraRuns;
    const wicketType: WicketType | null = plan.wicket ? (plan.wicketType ?? 'caught') : null;
    const extraType: ExtraType | null = plan.extraType;

    let strikerIndex = inn.striker_index;
    let nonStrikerIndex = inn.non_striker_index;
    let nextBatterIndex = inn.next_batter_index;
    const dismissedBatter = plan.wicket ? striker : null;
    const wickets = inn.wickets + (plan.wicket ? 1 : 0);
    const runs = inn.runs + totalRuns;
    const extras = inn.extras + plan.extraRuns;
    const legalBalls = inn.legal_balls + (legal ? 1 : 0);
    const fours = inn.fours + (plan.runsBat === 4 ? 1 : 0);
    const sixes = inn.sixes + (plan.runsBat === 6 ? 1 : 0);

    // New batter replaces the dismissed striker at the striker's end.
    if (plan.wicket && wickets < 10) {
      const incoming = battingTeam.players[nextBatterIndex];
      if (!incoming) throw new Error(`No batter available at index ${nextBatterIndex} in innings ${inn.id}`);
      strikerIndex = nextBatterIndex;
      nextBatterIndex += 1;
    }

    // Strike rotation from runs actually run (off the bat, or byes/leg-byes). Wides never rotate here.
    if (!plan.wicket) {
      const ranOdd = plan.runsBat % 2 === 1;
      const extrasOdd = (extraType === 'bye' || extraType === 'legbye') && plan.extraRuns % 2 === 1;
      if (ranOdd || extrasOdd) {
        [strikerIndex, nonStrikerIndex] = [nonStrikerIndex, strikerIndex];
      }
    }

    const maxLegalBalls = runtime.overs_per_innings * BALLS_PER_OVER;
    const chaseWon = inn.innings === 2 && inn.target !== null && runs >= inn.target;
    const allOut = wickets >= MAX_WICKETS_FOR_INNINGS;
    const oversDone = legalBalls >= maxLegalBalls;
    const inningsEnded = chaseWon || allOut || oversDone;
    const overEnded = legal && legalBalls % BALLS_PER_OVER === 0;

    // End of over: batters swap ends and a new bowler is chosen for the next over.
    let nextBowler = inn.current_bowler;
    if (!inningsEnded && overEnded) {
      [strikerIndex, nonStrikerIndex] = [nonStrikerIndex, strikerIndex];
      nextBowler = await pickNextBowler(client, inn.id, bowlingTeam, inn.current_bowler);
    }

    const commentary = templateBallCommentary({
      seq,
      batter: striker,
      bowler: inn.current_bowler,
      runsBat: plan.runsBat,
      extraRuns: plan.extraRuns,
      totalRuns,
      extraType,
      wicket: plan.wicket,
      wicketType,
    });

    // seq and ball insert are atomic with the runtime row lock: no gaps are possible.
    await client.query('UPDATE match_runtime SET last_seq = $2, updated_at = now() WHERE match_id = $1', [
      matchId,
      seq,
    ]);

    const inserted = await client.query<Omit<BallRow, 'cycle_number'>>(
      `INSERT INTO balls (
         match_id, cycle_id, innings_id, seq, innings, over_no, ball_in_over, legal,
         batter, non_striker, bowler, runs_bat, extra_runs, extra_type, wicket, wicket_type,
         dismissed_batter, commentary, commentary_source
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'template')
       RETURNING id, match_id, cycle_id, innings_id, seq, innings, over_no, ball_in_over, legal,
                 batter, non_striker, bowler, runs_bat, extra_runs, total_runs, extra_type, wicket,
                 wicket_type, dismissed_batter, commentary, commentary_source, created_at`,
      [
        matchId,
        inn.cycle_id,
        inn.id,
        seq,
        inn.innings,
        overNo,
        ballInOver,
        legal,
        striker,
        nonStriker,
        inn.current_bowler,
        plan.runsBat,
        plan.extraRuns,
        extraType,
        plan.wicket,
        wicketType,
        dismissedBatter,
        commentary.text,
      ],
    );
    const ball: Ball = mapBallRow({ ...inserted.rows[0]!, cycle_number: runtime.cycle_number });

    const commonUpdate = [
      runs,
      wickets,
      legalBalls,
      extras,
      fours,
      sixes,
      strikerIndex,
      nonStrikerIndex,
      nextBatterIndex,
      nextBowler,
    ];
    if (inningsEnded) {
      await client.query(
        `UPDATE innings
            SET runs = $2, wickets = $3, legal_balls = $4, extras = $5, fours = $6, sixes = $7,
                striker_index = $8, non_striker_index = $9, next_batter_index = $10, current_bowler = $11,
                status = 'completed', completed_at = now(), updated_at = now()
          WHERE id = $1`,
        [inn.id, ...commonUpdate],
      );
    } else {
      await client.query(
        `UPDATE innings
            SET runs = $2, wickets = $3, legal_balls = $4, extras = $5, fours = $6, sixes = $7,
                striker_index = $8, non_striker_index = $9, next_batter_index = $10, current_bowler = $11,
                updated_at = now()
          WHERE id = $1`,
        [inn.id, ...commonUpdate],
      );
    }

    // An over is settled when its sixth legal ball is bowled OR when the innings ends mid-over
    // (all out / target reached), so no prediction is left dangling for an over that finished early.
    let settlement: SettlementInfo | undefined;
    if (overEnded || inningsEnded) {
      const overRunsResult = await client.query<{ runs: number }>(
        `SELECT COALESCE(SUM(total_runs), 0)::int AS runs
           FROM balls
          WHERE cycle_id = $1 AND innings = $2 AND over_no = $3`,
        [inn.cycle_id, inn.innings, overNo],
      );
      const overRuns = overRunsResult.rows[0]?.runs ?? 0;
      const settled = await settlePredictionsForOver(client, {
        cycleId: inn.cycle_id,
        innings: inn.innings,
        overNo,
        runs: overRuns,
      });
      settlement = { cycleId: inn.cycle_id, innings: inn.innings, over: overNo, ...settled };
    }

    let inningsEndedInfo: InningsEndInfo | undefined;
    let cycleEnded: CycleEndInfo | undefined;

    if (inningsEnded) {
      if (inn.innings === 1) {
        // Innings break happens inside this transaction; the next tick starts innings 2 immediately.
        const newTarget = runs + 1;
        const newBattingTeam = inn.bowling_team;
        const newBowlingTeam = inn.batting_team;
        const openingBowler = TEAMS[newBowlingTeam].bowlers[0];
        if (!openingBowler) throw new Error(`No bowler configured for ${newBowlingTeam}`);
        await client.query(
          `INSERT INTO innings (match_id, cycle_id, innings, batting_team, bowling_team, current_bowler, target)
           VALUES ($1, $2, 2, $3, $4, $5, $6)`,
          [matchId, inn.cycle_id, newBattingTeam, newBowlingTeam, openingBowler, newTarget],
        );
        inningsEndedInfo = {
          cycleId: inn.cycle_id,
          cycleNumber: runtime.cycle_number,
          innings: 1,
          battingTeam: inn.batting_team,
          bowlingTeam: inn.bowling_team,
          runs,
          wickets,
          legalBalls,
          extras,
          fours,
          sixes,
          target: null,
          resultText: null,
        };
      } else {
        const target = inn.target!;
        const { winnerTeam, resultText } = describeResult(inn.batting_team, inn.bowling_team, runs, wickets, target);
        // Finish the live cycle first: the partial unique index allows only one live cycle per match.
        await client.query(
          `UPDATE cycles SET status = 'completed', winner_team = $2, result_text = $3, completed_at = now()
            WHERE id = $1`,
          [inn.cycle_id, winnerTeam, resultText],
        );
        const nextCycle = await createCycleWithFirstInnings(client, matchId, runtime.cycle_number + 1);
        await client.query('UPDATE match_runtime SET current_cycle_id = $2, updated_at = now() WHERE match_id = $1', [
          matchId,
          nextCycle.cycleId,
        ]);
        inningsEndedInfo = {
          cycleId: inn.cycle_id,
          cycleNumber: runtime.cycle_number,
          innings: 2,
          battingTeam: inn.batting_team,
          bowlingTeam: inn.bowling_team,
          runs,
          wickets,
          legalBalls,
          extras,
          fours,
          sixes,
          target,
          resultText,
        };
        cycleEnded = {
          cycleId: inn.cycle_id,
          cycleNumber: runtime.cycle_number,
          winnerTeam,
          resultText,
          nextCycleId: nextCycle.cycleId,
          nextCycleNumber: nextCycle.cycleNumber,
        };
      }
    }

    const state = await getMatchState(matchId, client);
    return {
      ball,
      state,
      ...(settlement ? { settlement } : {}),
      ...(inningsEndedInfo ? { inningsEnded: inningsEndedInfo } : {}),
      ...(cycleEnded ? { cycleEnded } : {}),
    };
  });
}

const MAX_WICKETS_FOR_INNINGS = 10;

/** Re-exported for scheduler and tests that need to read a ball by seq with full joins. */
export async function readBall(client: pg.PoolClient, matchId: string, seq: number): Promise<Ball | null> {
  const result = await client.query<BallRow>(`${BALL_SELECT} WHERE b.match_id = $1 AND b.seq = $2`, [matchId, seq]);
  const row = result.rows[0];
  return row ? mapBallRow(row) : null;
}

/** Bucket helper exported for engine-level assertions in tests. */
export function overBucket(runs: number): Bucket {
  return bucketForRuns(runs);
}

export { MAX_LEGAL_BALLS_PER_BOWLER };
