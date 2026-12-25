import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { DEMO_MATCH_ID, TEAMS, type Ball } from '@krikbuzz/shared';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import {
  createSeededRng,
  makePlan,
  planDelivery,
  type DeliveryPlan,
  type DeliveryPlanner,
} from '../../src/modules/simulator/delivery';
import { produceNextBall, type ProduceBallResult } from '../../src/modules/simulator/engine';
import { nextPredictionFor } from '../../src/modules/matches/state';
import { getLeaderboard, settlePredictionsForOver } from '../../src/modules/predictions/service';
import { resetAndSeed } from '../helpers/db';

function scripted(plans: Array<Partial<DeliveryPlan>>): DeliveryPlanner {
  let index = 0;
  return () => {
    const next = plans[index] ?? { runsBat: 0 };
    index += 1;
    return makePlan(next);
  };
}

async function produce(planner: DeliveryPlanner): Promise<ProduceBallResult> {
  return produceNextBall(DEMO_MATCH_ID, { planner });
}

async function ballsInDb(): Promise<Array<{ seq: number; cycle_id: number; innings: number; over_no: number; legal_balls: number }>> {
  const result = await getPool().query(
    `SELECT seq, cycle_id, innings, over_no, legal, ball_in_over FROM balls WHERE match_id = $1 ORDER BY seq ASC`,
    [DEMO_MATCH_ID],
  );
  return result.rows as Array<{ seq: number; cycle_id: number; innings: number; over_no: number; legal_balls: number }>;
}

describe('nextPredictionFor (unit)', () => {
  it('targets the first over that has not started yet', () => {
    expect(nextPredictionFor(1, 0, null, 20)).toEqual({ innings: 1, over: 1 });
    expect(nextPredictionFor(1, 5, 1, 20)).toEqual({ innings: 1, over: 2 });
    expect(nextPredictionFor(1, 6, 1, 20)).toEqual({ innings: 1, over: 2 });
    // a wide started over 2 without advancing legal_balls: over 2 is locked, over 3 is next
    expect(nextPredictionFor(1, 6, 2, 20)).toEqual({ innings: 1, over: 3 });
    // even an over consisting only of wides/no-balls has started
    expect(nextPredictionFor(1, 0, 1, 20)).toEqual({ innings: 1, over: 2 });
    expect(nextPredictionFor(1, 114, 19, 20)).toEqual({ innings: 1, over: 20 });
    expect(nextPredictionFor(1, 116, 20, 20)).toBeNull();
    expect(nextPredictionFor(1, 120, 20, 20)).toBeNull();
    expect(nextPredictionFor(2, 0, null, 20)).toEqual({ innings: 2, over: 1 });
  });
});

describe('simulator engine (Postgres integration)', () => {
  let seeded: SeedResult;

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
  });

  afterAll(async () => {
    await closePools();
  });

  it('handles wides and no-balls as runs without legal balls, rotates strike, and settles the over', async () => {
    const plans: Array<Partial<DeliveryPlan>> = [
      { extraType: 'wide' }, // seq 1: +1, not legal
      { extraType: 'noball', runsBat: 4, extraRuns: 1 }, // seq 2: +5, not legal
      { runsBat: 0 }, // seq 3: legal 1
      { runsBat: 1 }, // seq 4: legal 2, A->B strike swap
      { runsBat: 4 }, // seq 5: legal 3, B hits four
      { runsBat: 6 }, // seq 6: legal 4, B hits six
      { runsBat: 0 }, // seq 7: legal 5
      { runsBat: 1 }, // seq 8: legal 6, B takes one + end-of-over swap
      { runsBat: 0 }, // seq 9: first ball of over 2 by the new bowler
    ];
    const planner = scripted(plans);

    const results: ProduceBallResult[] = [];
    for (let i = 0; i < 8; i += 1) results.push(await produce(planner));

    const [r1, r2, r3, r4, r5, r6, r7, r8] = results as [
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
      ProduceBallResult,
    ];

    expect(r1.ball).toMatchObject({
      seq: 1,
      over: 1,
      ballInOver: 1,
      legal: false,
      extraType: 'wide',
      runsBat: 0,
      extraRuns: 1,
      totalRuns: 1,
    });
    expect(r1.state).toMatchObject({ runs: 1, extras: 1, legalBalls: 0, overs: '0.0', nextPrediction: { innings: 1, over: 2 } });
    expect(r1.state.thisOver).toHaveLength(1);
    expect(r1.state.striker).toBe('Arjun Rane');

    expect(r2.ball).toMatchObject({
      seq: 2,
      ballInOver: 1,
      legal: false,
      extraType: 'noball',
      runsBat: 4,
      extraRuns: 1,
      totalRuns: 5,
      wicket: false,
    });
    expect(r2.state).toMatchObject({ runs: 6, extras: 2, legalBalls: 0 });
    expect(r2.state.runs).toBe(6);
    expect(r2.state.legalBalls).toBe(0);
    // four off the bat counts, and strike does not change (even runs, illegal ball)
    expect(r2.state.striker).toBe('Arjun Rane');
    expect(r2.state.thisOver.map((b) => b.totalRuns)).toEqual([1, 5]);

    // Legal balls start at slot 1 and count 1..6; batters swap after the single.
    expect(r3.ball).toMatchObject({ seq: 3, over: 1, ballInOver: 1, legal: true });
    expect(r3.state.legalBalls).toBe(1);
    expect(r4.ball).toMatchObject({ seq: 4, ballInOver: 2, legal: true, runsBat: 1 });
    expect(r4.state.striker).toBe('Kabir Mehta');
    expect(r5.ball).toMatchObject({ seq: 5, ballInOver: 3, batter: 'Kabir Mehta', nonStriker: 'Arjun Rane', runsBat: 4 });
    expect(r6.ball).toMatchObject({ seq: 6, ballInOver: 4, batter: 'Kabir Mehta', runsBat: 6 });
    expect(r7.ball).toMatchObject({ seq: 7, ballInOver: 5, legal: true });
    expect(r8.ball).toMatchObject({ seq: 8, ballInOver: 6, batter: 'Kabir Mehta', runsBat: 1, legal: true });

    // Over 1: 18 runs (1 wide + 5 no-ball + 12 off the bat) and 6 legal balls.
    expect(r8.settlement).toMatchObject({ innings: 1, over: 1, runs: 18, bucket: '11+', settled: 0 });
    expect(r8.state).toMatchObject({
      innings: 1,
      runs: 18,
      extras: 2,
      legalBalls: 6,
      overs: '1.0',
      nextPrediction: { innings: 1, over: 2 },
      striker: 'Kabir Mehta',
      nonStriker: 'Arjun Rane',
    });
    expect(r8.state.thisOver).toHaveLength(8);
    expect(r8.state.thisOver.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Next bowler is the second bowler in the bowling attack, never the same bowler twice in a row.
    expect(r8.state.bowler).toBe(TEAMS.che.bowlers[1]);

    // Innings row matches the cached state.
    const innings = await getPool().query('SELECT * FROM innings WHERE cycle_id = $1 AND innings = 1', [seeded.cycleId]);
    expect(innings.rows[0]).toMatchObject({
      runs: 18,
      wickets: 0,
      legal_balls: 6,
      extras: 2,
      fours: 2, // no-ball four off the bat + legal four
      sixes: 1,
      striker_index: 1,
      non_striker_index: 0,
      current_bowler: TEAMS.che.bowlers[1],
    });

    // First ball of over 2 uses the new bowler and the next prediction advances.
    const r9 = await produce(planner);
    expect(r9.ball).toMatchObject({ seq: 9, over: 2, ballInOver: 1, bowler: TEAMS.che.bowlers[1] });
    expect(r9.state).toMatchObject({ legalBalls: 7, runs: 18, nextPrediction: { innings: 1, over: 3 } });
    expect(r9.state.thisOver.map((b) => b.seq)).toEqual([9]);

    const sums = await getPool().query(
      `SELECT COALESCE(SUM(total_runs), 0)::int AS runs,
              COUNT(*) FILTER (WHERE legal)::int AS legal_count
         FROM balls WHERE cycle_id = $1 AND innings = 1 AND over_no = 1`,
      [seeded.cycleId],
    );
    expect(sums.rows[0]).toEqual({ runs: 18, legal_count: 6 });

    // The template commentary was stored with the ball immediately.
    expect(r1.ball.commentarySource).toBe('template');
    expect(r1.ball.commentary).toMatch(/Wide/i);
    expect(r5.ball.commentary).toMatch(/FOUR|four|Boundary/i);
    expect(r6.ball.commentary).toMatch(/SIX|MAXIMUM/i);
  });

  it('settles exact (10), adjacent (3) and miss (0) predictions and excludes pending ones from the leaderboard', async () => {
    const db = getPool();
    const third = await db.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ('third@krikbuzz.test', 'Third Fan', 'not-a-login-hash', 'fan')
       RETURNING id`,
    );
    const thirdId = third.rows[0]!.id;

    async function predict(userId: string, overNo: number, bucket: string): Promise<void> {
      await db.query(
        `INSERT INTO predictions (user_id, match_id, cycle_id, innings, over_no, bucket)
         VALUES ($1, $2, $3, 1, $4, $5)`,
        [userId, DEMO_MATCH_ID, seeded.cycleId, overNo, bucket],
      );
    }

    // Over 1 -> 7 runs ('6-10'): fan exact 10, admin (0-5) adjacent 3, third (11+) adjacent 3.
    await predict(seeded.fan.id, 1, '6-10');
    await predict(seeded.admin.id, 1, '0-5');
    await predict(thirdId, 1, '11+');
    // Over 2 -> 7 runs ('6-10'): fan (11+) adjacent 3, admin (0-5) adjacent 3, third exact 10.
    await predict(seeded.fan.id, 2, '11+');
    await predict(seeded.admin.id, 2, '0-5');
    await predict(thirdId, 2, '6-10');
    // Over 3 -> 0 runs ('0-5'): fan (11+) misses for 0, admin exact 10, third (6-10) adjacent 3.
    await predict(seeded.fan.id, 3, '11+');
    await predict(seeded.admin.id, 3, '0-5');
    await predict(thirdId, 3, '6-10');
    // Over 4 has not been bowled yet: stays pending (points NULL) and is not counted.
    await predict(seeded.fan.id, 4, '0-5');

    const plans: Array<Partial<DeliveryPlan>> = Array.from({ length: 18 }, (_, i) => {
      if (i >= 12) return { runsBat: 0 };
      return { runsBat: i % 6 === 0 ? 4 : i % 6 < 4 ? 1 : 0 };
    });
    const planner = scripted(plans);
    let last: ProduceBallResult | null = null;
    for (let over = 1; over <= 2; over += 1) {
      for (let i = 0; i < 6; i += 1) last = await produce(planner);
      expect(last!.settlement).toEqual({
        cycleId: seeded.cycleId,
        innings: 1,
        over,
        runs: 7,
        bucket: '6-10',
        settled: 3,
      });
    }
    for (let i = 0; i < 6; i += 1) last = await produce(planner);
    expect(last!.settlement).toEqual({
      cycleId: seeded.cycleId,
      innings: 1,
      over: 3,
      runs: 0,
      bucket: '0-5',
      settled: 3,
    });
    expect(last!.state).toMatchObject({ runs: 14, legalBalls: 18, overs: '3.0', nextPrediction: { innings: 1, over: 4 } });

    const rows = await db.query<{ user_id: string; over_no: number; points: number | null; settled: boolean }>(
      `SELECT user_id, over_no, points, settled_at IS NOT NULL AS settled
         FROM predictions ORDER BY over_no, user_id`,
    );
    const lookup = (userId: string, overNo: number) =>
      rows.rows.find((row) => row.user_id === userId && row.over_no === overNo);
    expect(lookup(seeded.fan.id, 1)).toMatchObject({ points: 10, settled: true });
    expect(lookup(seeded.admin.id, 1)).toMatchObject({ points: 3, settled: true });
    expect(lookup(thirdId, 1)).toMatchObject({ points: 3, settled: true });
    expect(lookup(seeded.fan.id, 2)).toMatchObject({ points: 3, settled: true });
    expect(lookup(seeded.admin.id, 2)).toMatchObject({ points: 3, settled: true });
    expect(lookup(thirdId, 2)).toMatchObject({ points: 10, settled: true });
    expect(lookup(seeded.fan.id, 3)).toMatchObject({ points: 0, settled: true });
    expect(lookup(seeded.admin.id, 3)).toMatchObject({ points: 10, settled: true });
    expect(lookup(thirdId, 3)).toMatchObject({ points: 3, settled: true });
    // Pending prediction for the not-yet-started over is untouched.
    expect(lookup(seeded.fan.id, 4)).toMatchObject({ points: null, settled: false });

    const board = await getLeaderboard(DEMO_MATCH_ID, 'all');
    expect(board).toEqual([
      { rank: 1, userId: seeded.admin.id, name: 'Test Admin', points: 16, exactHits: 1, predictions: 3 },
      { rank: 2, userId: thirdId, name: 'Third Fan', points: 16, exactHits: 1, predictions: 3 },
      { rank: 3, userId: seeded.fan.id, name: 'Test Fan', points: 13, exactHits: 1, predictions: 3 },
    ]);
    // Same result for the current cycle scope; a cycle with no settled predictions is empty.
    const cycleBoard = await getLeaderboard(DEMO_MATCH_ID, 'cycle', seeded.cycleId);
    expect(cycleBoard).toEqual(board);
    expect(await getLeaderboard(DEMO_MATCH_ID, 'cycle', seeded.cycleId + 999)).toEqual([]);

    // Mis-settling cannot happen twice: settling the same over again affects zero rows.
    const again = await settlePredictionsForOver(db as unknown as pg.PoolClient, {
      cycleId: seeded.cycleId,
      innings: 1,
      overNo: 1,
      runs: 99,
    });
    expect(again.settled).toBe(0);
    const unchanged = await db.query<{ points: number }>(
      'SELECT points FROM predictions WHERE user_id = $1 AND over_no = 1',
      [seeded.fan.id],
    );
    expect(unchanged.rows[0]!.points).toBe(10);
  });

  it('locks the current over once it starts, even if only an illegal delivery has been bowled', async () => {
    const planner = scripted([
      { runsBat: 0 },
      { runsBat: 0 },
      { runsBat: 0 },
      { runsBat: 0 },
      { runsBat: 0 },
      { runsBat: 0 }, // 6 dots => over 1 complete
      { extraType: 'wide' }, // starts over 2 with a wide, legal_balls stays 6
      { runsBat: 0 }, // first legal ball of over 2
    ]);
    for (let i = 0; i < 6; i += 1) {
      const result = await produce(planner);
      if (i === 5) expect(result.state.nextPrediction).toEqual({ innings: 1, over: 2 });
    }
    const wide = await produce(planner);
    expect(wide.ball).toMatchObject({ seq: 7, over: 2, ballInOver: 1, legal: false, extraType: 'wide' });
    expect(wide.state.legalBalls).toBe(6);
    // Over 2 has begun, so over 2 is locked and over 3 is the open target.
    expect(wide.state.nextPrediction).toEqual({ innings: 1, over: 3 });
    expect(wide.state.thisOver.map((b) => b.seq)).toEqual([7]);

    const next = await produce(planner);
    expect(next.ball).toMatchObject({ seq: 8, over: 2, ballInOver: 1, legal: true });
    expect(next.state.legalBalls).toBe(7);
    expect(next.state.nextPrediction).toEqual({ innings: 1, over: 3 });
  });

  it('all out mid-over settles that over, creates the chase in the same transaction, and rolls into a new cycle', async () => {
    const plans: Array<Partial<DeliveryPlan>> = Array.from({ length: 10 }, () => ({
      wicket: true,
      wicketType: 'bowled' as const,
    }));
    // After the all-out: chase needs 1 run. Dot then single wins it.
    plans.push({ runsBat: 0 }, { runsBat: 1 });
    const planner = scripted(plans);

    const firstTen: ProduceBallResult[] = [];
    for (let i = 0; i < 10; i += 1) firstTen.push(await produce(planner));
    const sixth = firstTen[5]!;
    const tenth = firstTen[9]!;

    // Over 1 ended normally with six wickets and was settled as 0-5 runs.
    expect(sixth.ball).toMatchObject({ seq: 6, over: 1, ballInOver: 6, wicket: true, legal: true });
    expect(sixth.settlement).toMatchObject({ innings: 1, over: 1, runs: 0, bucket: '0-5' });
    expect(sixth.state).toMatchObject({ innings: 1, wickets: 6, legalBalls: 6, striker: 'Kabir Mehta', nonStriker: 'Dev Patil' });

    // 10th wicket falls on the 4th ball of over 2: innings ends at 0/10 in 10 legal balls.
    expect(tenth.ball).toMatchObject({
      seq: 10,
      over: 2,
      ballInOver: 4,
      wicket: true,
      wicketType: 'bowled',
      dismissedBatter: 'Rudra Naik',
      runsBat: 0,
      totalRuns: 0,
    });
    expect(tenth.inningsEnded).toMatchObject({
      innings: 1,
      runs: 0,
      wickets: 10,
      legalBalls: 10,
      target: null,
      resultText: null,
    });
    expect(tenth.settlement).toMatchObject({ innings: 1, over: 2, runs: 0, bucket: '0-5' });
    expect(tenth.cycleEnded).toBeUndefined();

    // The chase exists immediately with a target of 1; nextPrediction points to innings 2 over 1.
    expect(tenth.state).toMatchObject({
      cycleNumber: 1,
      innings: 2,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      target: 1,
      requiredRuns: 1,
      requiredBalls: 120,
      requiredRunRate: 0.05,
      nextPrediction: { innings: 2, over: 1 },
      striker: 'Karthik Vel',
      nonStriker: 'Surya Nair',
      bowler: 'Dev Patil',
    });
    expect(tenth.state.battingTeam.id).toBe('che');
    expect(tenth.state.bowlingTeam.id).toBe('mum');
    expect(tenth.state.thisOver).toEqual([]);
    expect(tenth.state.lastBall?.seq).toBe(10);

    const inningsRows = await getPool().query(
      `SELECT innings, status, runs, wickets, legal_balls, target, completed_at FROM innings WHERE cycle_id = $1 ORDER BY innings`,
      [seeded.cycleId],
    );
    expect(inningsRows.rows).toHaveLength(2);
    expect(inningsRows.rows[0]).toMatchObject({ innings: 1, status: 'completed', runs: 0, wickets: 10, legal_balls: 10, target: null });
    expect(inningsRows.rows[0]!.completed_at).not.toBeNull();
    expect(inningsRows.rows[1]).toMatchObject({ innings: 2, status: 'live', runs: 0, wickets: 0, legal_balls: 0, target: 1 });

    const dot = await produce(planner);
    expect(dot.ball).toMatchObject({ seq: 11, innings: 2, over: 1, ballInOver: 1, batter: 'Karthik Vel' });
    expect(dot.state).toMatchObject({ innings: 2, runs: 0, legalBalls: 1, nextPrediction: { innings: 2, over: 2 } });

    const winning = await produce(planner);
    expect(winning.ball).toMatchObject({ seq: 12, innings: 2, over: 1, ballInOver: 2, batter: 'Karthik Vel', runsBat: 1, totalRuns: 1 });
    // The chase ends mid-over; that partial over is settled too.
    expect(winning.settlement).toMatchObject({ innings: 2, over: 1, runs: 1, bucket: '0-5' });
    expect(winning.inningsEnded).toMatchObject({
      innings: 2,
      battingTeam: 'che',
      runs: 1,
      wickets: 0,
      target: 1,
      resultText: 'Chennai Chargers won by 10 wickets',
    });
    expect(winning.cycleEnded).toMatchObject({
      cycleId: seeded.cycleId,
      cycleNumber: 1,
      winnerTeam: 'che',
      resultText: 'Chennai Chargers won by 10 wickets',
      nextCycleNumber: 2,
    });
    // State has already moved to the fresh cycle; seq keeps increasing.
    expect(winning.state).toMatchObject({
      cycleNumber: 2,
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      target: null,
      requiredRuns: null,
      nextPrediction: { innings: 1, over: 1 },
    });
    expect(winning.state.cycleId).not.toBe(seeded.cycleId);
    expect(winning.state.battingTeam.id).toBe('che'); // alternates first-batting team each cycle
    expect(winning.state.cycleId).toBe(winning.cycleEnded!.nextCycleId);

    const cycles = await getPool().query(
      'SELECT id, number, status, winner_team, result_text, completed_at FROM cycles WHERE match_id = $1 ORDER BY number',
      [DEMO_MATCH_ID],
    );
    expect(cycles.rows).toHaveLength(2);
    expect(cycles.rows[0]).toMatchObject({
      id: seeded.cycleId,
      number: 1,
      status: 'completed',
      winner_team: 'che',
      result_text: 'Chennai Chargers won by 10 wickets',
    });
    expect(cycles.rows[0]!.completed_at).not.toBeNull();
    expect(cycles.rows[1]).toMatchObject({ number: 2, status: 'live' });

    const runtime = await getPool().query('SELECT current_cycle_id, last_seq FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]).toEqual({ current_cycle_id: winning.cycleEnded!.nextCycleId, last_seq: 12 });

    // Balls from the completed cycle remain stored against it.
    const oldBalls = await getPool().query('SELECT COUNT(*)::int AS count FROM balls WHERE cycle_id = $1', [seeded.cycleId]);
    expect(oldBalls.rows[0]).toEqual({ count: 12 });

    // Next ball belongs to the new cycle and seq is 13 — never resets.
    const nextCycleFirst = await produce(planner);
    expect(nextCycleFirst.ball).toMatchObject({ seq: 13, cycleId: winning.cycleEnded!.nextCycleId, cycleNumber: 2, innings: 1, over: 1 });
    expect(nextCycleFirst.state).toMatchObject({ cycleNumber: 2, runs: 0, legalBalls: 1 });

    // New cycle's first innings was created with the alternate team batting first.
    const newInnings = await getPool().query('SELECT * FROM innings WHERE cycle_id = $1 ORDER BY innings', [
      winning.cycleEnded!.nextCycleId,
    ]);
    expect(newInnings.rows).toHaveLength(1);
    // The immediately following `produce` call has already bowled one legal ball in the new cycle.
    expect(newInnings.rows[0]).toMatchObject({
      innings: 1,
      batting_team: 'che',
      bowling_team: 'mum',
      current_bowler: TEAMS.mum.bowlers[0],
      status: 'live',
      legal_balls: 1,
    });
  });

  it('completes a full seeded T20 cycle with consistent scores, contiguous seq and stored history', async () => {
    const rng = createSeededRng(20261225);
    const planner: DeliveryPlanner = () => planDelivery(rng);
    const results: ProduceBallResult[] = [];
    let cycleEnded: ProduceBallResult['cycleEnded'];
    const startedAt = Date.now();
    for (let i = 0; i < 500; i += 1) {
      const result = await produce(planner);
      results.push(result);
      if (result.cycleEnded) {
        cycleEnded = result.cycleEnded;
        break;
      }
    }
    const elapsed = Date.now() - startedAt;
    expect(cycleEnded).toBeDefined();
    const total = results.length;
    console.log(`[test] full seeded T20 cycle: ${total} deliveries in ${elapsed} ms; ${cycleEnded!.resultText}`);

    // One ball every call, seq 1..N without gaps or repeats; calls are fast (well under cadence).
    expect(results.map((r) => r.ball.seq)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(elapsed).toBeLessThan(30_000);

    const endOfFirst = results.find((r) => r.inningsEnded?.innings === 1)?.inningsEnded;
    const endOfSecond = results.find((r) => r.inningsEnded?.innings === 2)?.inningsEnded;
    expect(endOfFirst).toBeDefined();
    expect(endOfSecond).toBeDefined();
    expect(endOfFirst!.runs).toBeLessThanOrEqual(400);
    expect(endOfSecond!.target).toBe(endOfFirst!.runs + 1);
    expect(endOfSecond!.legalBalls).toBeLessThanOrEqual(120);
    expect(endOfFirst!.legalBalls).toBeLessThanOrEqual(120);

    // Exactly one first-innings and one second-innings end; only the last ball ends the cycle.
    expect(results.filter((r) => r.inningsEnded).length).toBe(2);
    expect(results.filter((r) => r.cycleEnded).length).toBe(1);
    const final = results[total - 1]!;
    expect(final.cycleEnded).toBeDefined();
    expect(final.state).toMatchObject({
      cycleNumber: 2,
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      target: null,
      nextPrediction: { innings: 1, over: 1 },
    });
    expect(final.state.cycleId).toBe(cycleEnded!.nextCycleId);

    // Every result's state summary equals the ball's own effect for score invariants at the last ball.
    const db = getPool();
    const ballCount = await db.query('SELECT COUNT(*)::int AS count, MIN(seq)::int AS min, MAX(seq)::int AS max, COUNT(DISTINCT seq)::int AS distinct_count FROM balls WHERE cycle_id = $1', [seeded.cycleId]);
    expect(ballCount.rows[0]).toEqual({ count: total, min: 1, max: total, distinct_count: total });
    const runtime = await db.query('SELECT last_seq, current_cycle_id FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]).toEqual({ last_seq: total, current_cycle_id: cycleEnded!.nextCycleId });

    const cycleRow = await db.query('SELECT status, winner_team, result_text FROM cycles WHERE id = $1', [seeded.cycleId]);
    expect(cycleRow.rows[0]).toEqual({
      status: 'completed',
      winner_team: cycleEnded!.winnerTeam,
      result_text: cycleEnded!.resultText,
    });

    // Aggregate SQL over stored balls must agree with each innings' cached totals.
    for (const ended of [endOfFirst!, endOfSecond!]) {
      const agg = await db.query(
        `SELECT COALESCE(SUM(total_runs), 0)::int AS runs,
                COUNT(*) FILTER (WHERE wicket)::int AS wickets,
                COUNT(*) FILTER (WHERE legal)::int AS legal_balls,
                COALESCE(SUM(extra_runs), 0)::int AS extras,
                COUNT(*) FILTER (WHERE runs_bat = 4)::int AS fours,
                COUNT(*) FILTER (WHERE runs_bat = 6)::int AS sixes
           FROM balls WHERE cycle_id = $1 AND innings = $2`,
        [seeded.cycleId, ended.innings],
      );
      expect(agg.rows[0]).toEqual({
        runs: ended.runs,
        wickets: ended.wickets,
        legal_balls: ended.legalBalls,
        extras: ended.extras,
        fours: ended.fours,
        sixes: ended.sixes,
      });
      const cached = await db.query(
        `SELECT runs, wickets, legal_balls, extras, fours, sixes, status, completed_at
           FROM innings WHERE cycle_id = $1 AND innings = $2`,
        [seeded.cycleId, ended.innings],
      );
      expect(cached.rows[0]).toMatchObject({
        runs: ended.runs,
        wickets: ended.wickets,
        legal_balls: ended.legalBalls,
        extras: ended.extras,
        fours: ended.fours,
        sixes: ended.sixes,
        status: 'completed',
      });
      expect(cached.rows[0]!.completed_at).not.toBeNull();
    }

    // Over structure: legal balls per over <= 6 and every ball's over_no/ball_in_over is sane.
    const overs = await db.query(
      `SELECT innings, over_no,
              COUNT(*) FILTER (WHERE legal)::int AS legal_count,
              SUM(total_runs)::int AS runs
         FROM balls WHERE cycle_id = $1
        GROUP BY innings, over_no ORDER BY innings, over_no`,
      [seeded.cycleId],
    );
    for (const row of overs.rows as Array<{ innings: number; over_no: number; legal_count: number; runs: number }>) {
      expect(row.legal_count).toBeLessThanOrEqual(6);
      expect(row.over_no).toBeGreaterThanOrEqual(1);
      expect(row.over_no).toBeLessThanOrEqual(20);
      expect(row.runs).toBeGreaterThanOrEqual(0);
    }

    // Stored ball commentary exists for every ball and is one of the two allowed sources.
    const commentary = await db.query(
      `SELECT COUNT(*)::int AS missing FROM balls WHERE cycle_id = $1 AND (commentary IS NULL OR commentary_source NOT IN ('template','ai'))`,
      [seeded.cycleId],
    );
    expect(commentary.rows[0]).toEqual({ missing: 0 });

    // The new cycle starts clean and seq keeps climbing.
    const fresh = await produce(planner);
    expect(fresh.ball.seq).toBe(total + 1);
    expect(fresh.ball.cycleId).toBe(cycleEnded!.nextCycleId);
    expect(fresh.ball.cycleNumber).toBe(2);
    expect(fresh.state.cycleNumber).toBe(2);
  });

  it('serializes concurrent produce calls (ticker + admin /simulate) with no seq gaps or duplicates', async () => {
    const count = 24;
    const results = await Promise.all(Array.from({ length: count }, () => produceNextBall(DEMO_MATCH_ID)));
    const seqs = results.map((r) => r.ball.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: count }, (_, i) => i + 1));

    const db = await getPool().query(
      `SELECT COUNT(*)::int AS balls, COUNT(DISTINCT seq)::int AS distinct_seq, MIN(seq)::int AS min_seq, MAX(seq)::int AS max_seq
         FROM balls WHERE match_id = $1`,
      [DEMO_MATCH_ID],
    );
    expect(db.rows[0]).toEqual({ balls: count, distinct_seq: count, min_seq: 1, max_seq: count });
    const runtime = await getPool().query('SELECT last_seq FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]!.last_seq).toBe(count);

    // All concurrent results agree on a coherent timeline: each seq's runs never decrease.
    const ordered = [...results].sort((a, b) => a.ball.seq - b.ball.seq);
    for (let i = 1; i < ordered.length; i += 1) {
      expect(ordered[i]!.state.runs).toBeGreaterThanOrEqual(ordered[i - 1]!.state.runs);
    }
  });
});
