import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_MATCH_ID } from '@krikbuzz/shared';
import { createApp } from '../../src/app';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { makePlan, type DeliveryPlan, type DeliveryPlanner } from '../../src/modules/simulator/delivery';
import { produceNextBall, type ProduceBallResult } from '../../src/modules/simulator/engine';
import { MemoryEventBus } from '../../src/realtime/bus';
import { resetAndSeed } from '../helpers/db';

const dots: DeliveryPlanner = () => makePlan({ runsBat: 0 });

function scripted(plans: Array<Partial<DeliveryPlan>>): DeliveryPlanner {
  let index = 0;
  return () => {
    const next = plans[index] ?? { runsBat: 0 };
    index += 1;
    return makePlan(next);
  };
}

async function produce(planner: DeliveryPlanner = dots): Promise<ProduceBallResult> {
  return produceNextBall(DEMO_MATCH_ID, { planner });
}

describe('predictions + leaderboard API (Postgres integration)', () => {
  let seeded: SeedResult;
  let bus: MemoryEventBus;
  let app: ReturnType<typeof createApp>;
  let fanToken: string;
  let adminToken: string;

  async function login(target: ReturnType<typeof createApp>, email: string, password: string): Promise<string> {
    const response = await request(target).post('/api/auth/login').send({ email, password });
    expect(response.status).toBe(200);
    return response.body.token as string;
  }

  function predict(token: string, matchId: string, body: unknown) {
    return request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);
  }

  function myPredictions(token: string, query = '') {
    return request(app).get(`/api/matches/demo/predictions/me${query}`).set('Authorization', `Bearer ${token}`);
  }

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
    bus = new MemoryEventBus();
    await bus.start();
    app = createApp({ bus });
    fanToken = await login(app, 'fan@krikbuzz.test', 'fan-test-password');
    adminToken = await login(app, 'admin@krikbuzz.test', 'admin-test-password');
  });

  afterAll(async () => {
    await closePools();
  });

  it('requires auth and validates the body with the standard error shape', async () => {
    const body = { innings: 1, over: 1, bucket: '0-5' };

    const anonymous = await request(app).post('/api/matches/demo/predictions').send(body);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ code: 'UNAUTHORIZED' });

    const invalidBodies: Array<{ body: unknown; path: string }> = [
      { body: {}, path: 'innings' },
      { body: { innings: 0, over: 1, bucket: '0-5' }, path: 'innings' },
      { body: { innings: 3, over: 1, bucket: '0-5' }, path: 'innings' },
      { body: { innings: '1', over: 1, bucket: '0-5' }, path: 'innings' },
      { body: { innings: 1, over: 0, bucket: '0-5' }, path: 'over' },
      { body: { innings: 1, over: 21, bucket: '0-5' }, path: 'over' },
      { body: { innings: 1, over: 1.5, bucket: '0-5' }, path: 'over' },
      { body: { innings: 1, over: 1, bucket: '12+' }, path: 'bucket' },
    ];
    for (const { body: invalid, path } of invalidBodies) {
      const response = await predict(fanToken, 'demo', invalid);
      expect(response.status, JSON.stringify(invalid)).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.details.map((d: { path: string }) => d.path)).toContain(path);
    }

    const malformed = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .set('Content-Type', 'application/json')
      .send('{"innings":1,');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('INVALID_JSON');

    const missingMatch = await predict(fanToken, 'missing-match', body);
    expect(missingMatch.status).toBe(404);
    expect(missingMatch.body).toMatchObject({ code: 'NOT_FOUND' });

    const meAnonymous = await request(app).get('/api/matches/demo/predictions/me');
    expect(meAnonymous.status).toBe(401);
    const meMissing = await myPredictions(fanToken);
    expect(meMissing.status).toBe(200); // valid match; just confirm no stray rows exist
    expect(meMissing.body.predictions).toEqual([]);

    const rows = await getPool().query('SELECT COUNT(*)::int AS count FROM predictions');
    expect(rows.rows[0]).toEqual({ count: 0 });
  });

  it('accepts only the next unstarted over, one prediction per user per over', async () => {
    const first = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '6-10' });
    expect(first.status).toBe(201);
    expect(Object.keys(first.body)).toEqual(['prediction']);
    const prediction = first.body.prediction;
    expect(prediction).toMatchObject({
      matchId: 'demo',
      cycleId: seeded.cycleId,
      innings: 1,
      over: 1,
      bucket: '6-10',
      points: null,
    });
    expect(prediction.id).toEqual(expect.any(Number));
    expect(Number.isNaN(Date.parse(prediction.createdAt))).toBe(false);

    const stored = await getPool().query('SELECT points, settled_at FROM predictions WHERE id = $1', [prediction.id]);
    expect(stored.rows[0]).toEqual({ points: null, settled_at: null });

    // Duplicate for the same over is rejected by the unique constraint path.
    const duplicate = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '6-10' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('PREDICTION_EXISTS');
    // Changing the bucket after submitting is not allowed either.
    const changed = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '11+' });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('PREDICTION_EXISTS');

    // Future overs are not open yet.
    const futureOver = await predict(fanToken, 'demo', { innings: 1, over: 2, bucket: '0-5' });
    expect(futureOver.status).toBe(409);
    expect(futureOver.body.code).toBe('PREDICTION_NOT_OPEN');
    const futureInnings = await predict(fanToken, 'demo', { innings: 2, over: 1, bucket: '0-5' });
    expect(futureInnings.status).toBe(409);
    expect(futureInnings.body.code).toBe('PREDICTION_NOT_OPEN');

    // Another user can predict the same over.
    const adminPick = await predict(adminToken, 'demo', { innings: 1, over: 1, bucket: '0-5' });
    expect(adminPick.status).toBe(201);
    expect(adminPick.body.prediction.bucket).toBe('0-5');

    const mine = await myPredictions(fanToken);
    expect(mine.status).toBe(200);
    expect(mine.body.cycleId).toBe(seeded.cycleId);
    expect(mine.body.predictions).toEqual([prediction]);
    const adminMine = await myPredictions(adminToken);
    expect(adminMine.body.predictions).toEqual([adminPick.body.prediction]);

    // Pending predictions are not on the leaderboard.
    const board = await request(app).get('/api/matches/demo/leaderboard');
    expect(board.status).toBe(200);
    expect(board.body).toEqual({ scope: 'all', cycleId: seeded.cycleId, leaderboard: [] });

    // First legal ball starts over 1: over 1 locks, over 2 becomes the open target.
    await produce();
    const locked = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '0-5' });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('OVER_LOCKED');

    const over2 = await predict(fanToken, 'demo', { innings: 1, over: 2, bucket: '0-5' });
    expect(over2.status).toBe(201);
    expect(over2.body.prediction.over).toBe(2);

    const tooFar = await predict(fanToken, 'demo', { innings: 1, over: 3, bucket: '0-5' });
    expect(tooFar.status).toBe(409);
    expect(tooFar.body.code).toBe('PREDICTION_NOT_OPEN');

    const adminOver2 = await predict(adminToken, 'demo', { innings: 1, over: 2, bucket: '11+' });
    expect(adminOver2.status).toBe(201);

    const fanOver2Again = await predict(fanToken, 'demo', { innings: 1, over: 2, bucket: '6-10' });
    expect(fanOver2Again.status).toBe(409);
    expect(fanOver2Again.body.code).toBe('PREDICTION_EXISTS');

    const mineAfter = await myPredictions(fanToken);
    expect(mineAfter.body.predictions.map((p: { over: number; points: number | null }) => [p.over, p.points])).toEqual([
      [1, null],
      [2, null],
    ]);
    const rows = await getPool().query('SELECT COUNT(*)::int AS count FROM predictions');
    expect(rows.rows[0]).toEqual({ count: 4 });
  });

  it('keeps a single prediction under concurrent duplicate requests from the same fan', async () => {
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '0-5' })),
    );
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
    const conflicts = responses.filter((r) => r.status === 409);
    expect(conflicts.every((r) => r.body.code === 'PREDICTION_EXISTS')).toBe(true);
    const rows = await getPool().query('SELECT COUNT(*)::int AS count FROM predictions');
    expect(rows.rows[0]).toEqual({ count: 1 });
  });

  it('locks the over as soon as it starts, even when the first delivery is a wide', async () => {
    const plans: Array<Partial<DeliveryPlan>> = [
      ...Array.from({ length: 6 }, () => ({ runsBat: 0 })),
      { extraType: 'wide' },
    ];
    const planner = scripted(plans);
    for (let i = 0; i < 6; i += 1) await produce(planner);

    // Over 1 complete: over 2 is open.
    const over2 = await predict(fanToken, 'demo', { innings: 1, over: 2, bucket: '0-5' });
    expect(over2.status).toBe(201);

    // A wide starts over 2 without adding a legal ball (legal_balls stays 6).
    const wide = await produce(planner);
    expect(wide.ball).toMatchObject({ seq: 7, over: 2, ballInOver: 1, legal: false, extraType: 'wide' });
    expect(wide.state).toMatchObject({ legalBalls: 6, nextPrediction: { innings: 1, over: 3 } });

    // Over 2 is locked by its first (illegal) ball; over 3 is the new open target.
    const lockedOver2 = await predict(adminToken, 'demo', { innings: 1, over: 2, bucket: '6-10' });
    expect(lockedOver2.status).toBe(409);
    expect(lockedOver2.body.code).toBe('OVER_LOCKED');

    const openOver3 = await predict(adminToken, 'demo', { innings: 1, over: 3, bucket: '6-10' });
    expect(openOver3.status).toBe(201);
    expect(openOver3.body.prediction.over).toBe(3);

    const lockedOver1 = await predict(adminToken, 'demo', { innings: 1, over: 1, bucket: '6-10' });
    expect(lockedOver1.status).toBe(409);
    expect(lockedOver1.body.code).toBe('OVER_LOCKED');
  });

  it('blocks behind the same runtime row lock as the ticker and rejects when the over starts first', async () => {
    const holder = await getPool().connect();
    let requestSettled = false;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM match_runtime WHERE match_id = 'demo' FOR UPDATE`);

      // Fan's prediction arrives while the producer holds the runtime lock.
      const pending = predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '0-5' }).then((response) => {
        requestSettled = true;
        return response;
      });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(requestSettled).toBe(false);

      // While still holding the lock, the producer's transaction advances the match so over 1
      // has already been bowled (6 legal balls), then commits.
      await holder.query(
        `UPDATE innings SET legal_balls = 6, runs = 4, updated_at = now()
          WHERE cycle_id = $1 AND innings = 1`,
        [seeded.cycleId],
      );
      await holder.query('COMMIT');

      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('OVER_LOCKED');

      const rows = await getPool().query('SELECT COUNT(*)::int AS count FROM predictions');
      expect(rows.rows[0]).toEqual({ count: 0 });

      // After the blocked transaction, the next open over is over 2 and predictions work again.
      const over2 = await predict(fanToken, 'demo', { innings: 1, over: 2, bucket: '0-5' });
      expect(over2.status).toBe(201);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('settles picks over two cycles and serves cumulative vs current-cycle leaderboards', async () => {
    // Cycle 1, over 1: fan predicts 0-5. Ten wickets then a 1-run chase finish the cycle quickly.
    const firstPick = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '0-5' });
    expect(firstPick.status).toBe(201);
    expect(firstPick.body.prediction.cycleId).toBe(seeded.cycleId);

    const plans: Array<Partial<DeliveryPlan>> = [
      ...Array.from({ length: 10 }, () => ({ wicket: true, wicketType: 'bowled' as const })),
      { runsBat: 0 },
      { runsBat: 1 },
    ];
    const planner = scripted(plans);

    let last: ProduceBallResult | null = null;
    for (let i = 0; i < 12; i += 1) last = await produce(planner);
    expect(last!.cycleEnded).toMatchObject({ cycleNumber: 1, resultText: 'Chennai Chargers won by 10 wickets' });
    const secondCycleId = last!.cycleEnded!.nextCycleId;
    expect(secondCycleId).not.toBe(seeded.cycleId);
    expect(last!.state).toMatchObject({
      cycleId: secondCycleId,
      cycleNumber: 2,
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      nextPrediction: { innings: 1, over: 1 },
    });

    // After cycle 1: cumulative board has the settled pick; the fresh cycle 2 board is empty.
    const boardAfterCycle1 = await request(app).get('/api/matches/demo/leaderboard');
    expect(boardAfterCycle1.status).toBe(200);
    expect(boardAfterCycle1.body).toEqual({
      scope: 'all',
      cycleId: secondCycleId,
      leaderboard: [
        { rank: 1, userId: seeded.fan.id, name: 'Test Fan', points: 10, exactHits: 1, predictions: 1 },
      ],
    });
    const currentAfterCycle1 = await request(app).get('/api/matches/demo/leaderboard?cycle=current');
    expect(currentAfterCycle1.body).toEqual({ scope: 'cycle', cycleId: secondCycleId, leaderboard: [] });
    const cycle1Board = await request(app).get(`/api/matches/demo/leaderboard?cycle=${seeded.cycleId}`);
    expect(cycle1Board.body).toEqual({
      scope: 'cycle',
      cycleId: seeded.cycleId,
      leaderboard: [
        { rank: 1, userId: seeded.fan.id, name: 'Test Fan', points: 10, exactHits: 1, predictions: 1 },
      ],
    });

    const mineOld = await myPredictions(fanToken);
    expect(mineOld.body).toEqual({ cycleId: secondCycleId, predictions: [] });
    const mineCycle1 = await myPredictions(fanToken, `?cycle=${seeded.cycleId}`);
    expect(mineCycle1.body.cycleId).toBe(seeded.cycleId);
    expect(mineCycle1.body.predictions).toHaveLength(1);
    expect(mineCycle1.body.predictions[0]).toMatchObject({
      cycleId: seeded.cycleId,
      innings: 1,
      over: 1,
      bucket: '0-5',
      points: 10,
    });
    expect(mineCycle1.body.predictions[0].createdAt).toEqual(expect.any(String));

    // Cycle 2: predict over 1 as 0-5 again and bowl six dots for another exact 10 points.
    const secondPick = await predict(fanToken, 'demo', { innings: 1, over: 1, bucket: '0-5' });
    expect(secondPick.status).toBe(201);
    expect(secondPick.body.prediction.cycleId).toBe(secondCycleId);
    for (let i = 0; i < 6; i += 1) await produce();

    // Cumulative is the default; current cycle and explicit cycle ids return cycle boards.
    const cumulative = await request(app).get('/api/matches/demo/leaderboard');
    expect(cumulative.body).toEqual({
      scope: 'all',
      cycleId: secondCycleId,
      leaderboard: [
        { rank: 1, userId: seeded.fan.id, name: 'Test Fan', points: 20, exactHits: 2, predictions: 2 },
      ],
    });
    const current = await request(app).get('/api/matches/demo/leaderboard?cycle=current');
    expect(current.body).toEqual({
      scope: 'cycle',
      cycleId: secondCycleId,
      leaderboard: [
        { rank: 1, userId: seeded.fan.id, name: 'Test Fan', points: 10, exactHits: 1, predictions: 1 },
      ],
    });
    const cycle1Again = await request(app).get(`/api/matches/demo/leaderboard?cycle=${seeded.cycleId}`);
    expect(cycle1Again.body.leaderboard[0]).toMatchObject({ points: 10, exactHits: 1, predictions: 1 });
    const cycle2Explicit = await request(app).get(`/api/matches/demo/leaderboard?cycle=${secondCycleId}`);
    expect(cycle2Explicit.body).toEqual(current.body);

    const mineNow = await myPredictions(fanToken);
    expect(mineNow.body.cycleId).toBe(secondCycleId);
    expect(mineNow.body.predictions).toHaveLength(1);
    expect(mineNow.body.predictions[0]).toMatchObject({ points: 10, bucket: '0-5', over: 1 });
    const mineAgainCycle1 = await myPredictions(fanToken, `?cycle=${seeded.cycleId}`);
    expect(mineAgainCycle1.body.predictions[0]).toMatchObject({
      cycleId: seeded.cycleId,
      points: 10,
      over: 1,
    });

    const stored = await getPool().query(
      `SELECT cycle_id, points, settled_at IS NOT NULL AS settled FROM predictions ORDER BY id ASC`,
    );
    expect(stored.rows).toEqual([
      { cycle_id: seeded.cycleId, points: 10, settled: true },
      { cycle_id: secondCycleId, points: 10, settled: true },
    ]);
  });

  it('validates the leaderboard cycle query and handles unknown cycles', async () => {
    for (const bad of ['abc', '0', '-1', '1.5', '1&cycle=2', '999999999999999999999999']) {
      const response = await request(app).get(`/api/matches/demo/leaderboard?cycle=${bad}`);
      expect(response.status, bad).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.details[0].path).toBe('cycle');
    }

    const unknownCycle = await request(app).get('/api/matches/demo/leaderboard?cycle=999');
    expect(unknownCycle.status).toBe(404);
    expect(unknownCycle.body).toEqual({ error: 'Cycle not found', code: 'NOT_FOUND' });

    const unknownCycleMine = await myPredictions(fanToken, '?cycle=999');
    expect(unknownCycleMine.status).toBe(404);
    expect(unknownCycleMine.body.code).toBe('NOT_FOUND');

    const badCycleMine = await myPredictions(fanToken, '?cycle=abc');
    expect(badCycleMine.status).toBe(400);
    expect(badCycleMine.body.code).toBe('VALIDATION_ERROR');

    const emptyBoard = await request(app).get('/api/matches/demo/leaderboard?cycle=current');
    expect(emptyBoard.body).toEqual({ scope: 'cycle', cycleId: seeded.cycleId, leaderboard: [] });
  });
});
