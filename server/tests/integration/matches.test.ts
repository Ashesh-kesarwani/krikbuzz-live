import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_MATCH_VENUE } from '@krikbuzz/shared';
import { createApp } from '../../src/app';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { MemoryEventBus } from '../../src/realtime/bus';
import type { RealtimeEvent } from '../../src/realtime/events';
import { resetAndSeed } from '../helpers/db';

async function login(target: ReturnType<typeof createApp>, email: string, password: string): Promise<string> {
  const response = await request(target).post('/api/auth/login').send({ email, password });
  expect(response.status).toBe(200);
  return response.body.token as string;
}

describe('matches API', () => {
  let seeded: SeedResult;
  let bus: MemoryEventBus;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let fanToken: string;

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
    bus = new MemoryEventBus();
    await bus.start();
    app = createApp({ bus });
    adminToken = await login(app, 'admin@krikbuzz.test', 'admin-test-password');
    fanToken = await login(app, 'fan@krikbuzz.test', 'fan-test-password');
  });

  afterAll(async () => {
    await closePools();
  });

  describe('GET /api/matches', () => {
    it('returns the always-live demo match with teams, state and summaries', async () => {
      const response = await request(app).get('/api/matches');
      expect(response.status).toBe(200);
      expect(Object.keys(response.body)).toEqual(['matches']);
      expect(response.body.matches).toHaveLength(1);
      const match = response.body.matches[0];
      expect(match).toMatchObject({
        id: DEMO_MATCH_ID,
        title: DEMO_MATCH_TITLE,
        venue: DEMO_MATCH_VENUE,
        oversPerInnings: 20,
        teams: {
          a: { id: 'mum', name: 'Mumbai Mastiffs', short: 'MUM' },
          b: { id: 'che', name: 'Chennai Chargers', short: 'CHE' },
        },
        summaries: [],
      });
      expect(match.state).toMatchObject({
        matchId: 'demo',
        cycleId: seeded.cycleId,
        cycleNumber: 1,
        status: 'live',
        innings: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        runRate: 0,
        target: null,
        requiredRuns: null,
        requiredBalls: null,
        requiredRunRate: null,
        oversPerInnings: 20,
        thisOver: [],
        lastBall: null,
        nextPrediction: { innings: 1, over: 1 },
      });
    });

    it('GET /api/matches/:id returns one match and 404 for unknown ids', async () => {
      const ok = await request(app).get('/api/matches/demo');
      expect(ok.status).toBe(200);
      expect(ok.body.match.id).toBe('demo');
      expect(ok.body.match.state.cycleId).toBe(seeded.cycleId);

      const missing = await request(app).get('/api/matches/does-not-exist');
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: 'Match not found', code: 'NOT_FOUND' });

      const missingBalls = await request(app).get('/api/matches/does-not-exist/balls?since=0');
      expect(missingBalls.status).toBe(404);
      expect(missingBalls.body.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /api/matches/:id/simulate', () => {
    it('rejects anonymous (401) and fan (403) callers', async () => {
      const anonymous = await request(app).post('/api/matches/demo/simulate');
      expect(anonymous.status).toBe(401);
      expect(anonymous.body.code).toBe('UNAUTHORIZED');

      const fan = await request(app).post('/api/matches/demo/simulate').set('Authorization', `Bearer ${fanToken}`);
      expect(fan.status).toBe(403);
      expect(fan.body.code).toBe('FORBIDDEN');

      const count = await getPool().query('SELECT COUNT(*)::int AS count FROM balls');
      expect(count.rows[0]).toEqual({ count: 0 });
    });

    it('admin produces a ball atomically, increments seq and publishes a live ball event', async () => {
      const events: RealtimeEvent[] = [];
      bus.subscribe((event) => events.push(event));

      const first = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(first.status).toBe(201);
      const ball1 = first.body.ball;
      expect(ball1).toMatchObject({
        seq: 1,
        matchId: 'demo',
        cycleId: seeded.cycleId,
        cycleNumber: 1,
        innings: 1,
        over: 1,
        ballInOver: 1,
        legal: expect.any(Boolean),
        runsBat: expect.any(Number),
        extraRuns: expect.any(Number),
        totalRuns: expect.any(Number),
        wicket: expect.any(Boolean),
        commentarySource: 'template',
      });
      expect(ball1.totalRuns).toBe(ball1.runsBat + ball1.extraRuns);
      expect(ball1.commentary).toEqual(expect.any(String));
      expect(ball1.createdAt).toEqual(expect.any(String));
      const expectedLegal1 = ball1.legal ? 1 : 0;
      expect(first.body.state).toMatchObject({
        cycleId: seeded.cycleId,
        innings: 1,
        runs: ball1.totalRuns,
        wickets: ball1.wicket ? 1 : 0,
        legalBalls: expectedLegal1,
        overs: expectedLegal1 === 1 ? '0.1' : '0.0',
        nextPrediction: { innings: 1, over: 2 },
      });
      // Even a wide/no-ball starts over 1, so the open prediction target is over 2.
      expect(first.body.state.thisOver).toHaveLength(1);
      expect(first.body.state.thisOver[0]).toEqual(ball1);
      expect(first.body.state.lastBall).toEqual(ball1);

      const second = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(second.status).toBe(201);
      expect(second.body.ball.seq).toBe(2);
      expect(second.body.ball.totalRuns).toBe(second.body.ball.runsBat + second.body.ball.extraRuns);
      expect(second.body.state.legalBalls).toBeGreaterThanOrEqual(expectedLegal1);
      expect(second.body.state.runs).toBe(first.body.state.runs + second.body.ball.totalRuns);
      expect(second.body.state.thisOver.map((b: { seq: number }) => b.seq)).toEqual([1, 2]);

      // The published event is a live ball carrying the ball + state for realtime clients.
      expect(events).toHaveLength(2);
      const published = events[0]!;
      expect(published.type).toBe('ball');
      if (published.type === 'ball') {
        expect(published.matchId).toBe('demo');
        expect(published.ball.seq).toBe(1);
        expect(published.state.legalBalls).toBe(expectedLegal1);
        expect(typeof published.publishedAt).toBe('number');
      }

      const runtime = await getPool().query('SELECT last_seq FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
      expect(runtime.rows[0]).toEqual({ last_seq: 2 });
    });

    it('uses the same atomic runtime lock as the ticker under concurrency', async () => {
      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          request(app).post('/api/matches/demo/simulate').set('Authorization', `Bearer ${adminToken}`),
        ),
      );
      expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);
      const seqs = responses.map((r) => r.body.ball.seq as number).sort((a, b) => a - b);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
      const rows = await getPool().query('SELECT COUNT(*)::int AS count, COUNT(DISTINCT seq)::int AS distinct FROM balls');
      expect(rows.rows[0]).toEqual({ count: 6, distinct: 6 });
    });

    it('returns 404 for an unknown match id', async () => {
      const response = await request(app)
        .post('/api/matches/missing-match/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /api/matches/:id/balls', () => {
    it('returns stored balls in seq order and supports since cursoring', async () => {
      for (let i = 0; i < 4; i += 1) {
        const produced = await request(app)
          .post('/api/matches/demo/simulate')
          .set('Authorization', `Bearer ${adminToken}`);
        expect(produced.status).toBe(201);
      }

      const all = await request(app).get('/api/matches/demo/balls');
      expect(all.status).toBe(200);
      expect(Object.keys(all.body)).toEqual(['balls']);
      expect(all.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2, 3, 4]);
      expect(all.body.balls[0]).toMatchObject({
        seq: 1,
        over: 1,
        ballInOver: 1,
        legal: expect.any(Boolean),
        totalRuns: expect.any(Number),
        wicket: expect.any(Boolean),
        commentarySource: 'template',
      });
      for (const ball of all.body.balls) {
        expect(ball.totalRuns).toBe(ball.runsBat + ball.extraRuns);
        expect(ball.commentary).toEqual(expect.any(String));
        // Only wides and no-balls are illegal deliveries; byes/leg-byes are legal balls.
        const illegal = ball.extraType === 'wide' || ball.extraType === 'noball';
        expect(ball.legal).toBe(!illegal);
      }

      const sinceZero = await request(app).get('/api/matches/demo/balls?since=0');
      expect(sinceZero.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2, 3, 4]);

      const sinceTwo = await request(app).get('/api/matches/demo/balls?since=2');
      expect(sinceTwo.status).toBe(200);
      expect(sinceTwo.body.balls.map((b: { seq: number }) => b.seq)).toEqual([3, 4]);

      const future = await request(app).get('/api/matches/demo/balls?since=999');
      expect(future.status).toBe(200);
      expect(future.body).toEqual({ balls: [] });
    });

    it('rejects invalid since values with the standard error shape', async () => {
      for (const bad of ['abc', '-1', '1.5', '999999999999999999999999999', '1&since=2']) {
        const response = await request(app).get(`/api/matches/demo/balls?since=${bad}`);
        if (bad.includes('&')) {
          // Express parses ?since=1&since=2 into an array
          expect(response.status).toBe(400);
          expect(response.body.code).toBe('VALIDATION_ERROR');
        } else {
          expect(response.status).toBe(400);
          expect(response.body.code).toBe('VALIDATION_ERROR');
          expect(response.body.details[0].path).toBe('since');
        }
      }
    });
  });

  it('exposes match state after real deliveries through the REST contract', async () => {
    const produced = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(produced.status).toBe(201);
    const match = await request(app).get('/api/matches/demo');
    expect(match.status).toBe(200);
    expect(match.body.match.state).toMatchObject({
      runs: produced.body.state.runs,
      legalBalls: produced.body.state.legalBalls,
      overs: produced.body.state.overs,
      nextPrediction: { innings: 1, over: 2 },
    });
    // Every ball in state is the same flattened shape as the balls endpoint.
    expect(match.body.match.state.thisOver[0]).toEqual(produced.body.ball);
  });
});
