import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_MATCH_ID } from '@krikbuzz/shared';
import { createApp } from '../../src/app';
import { createAiClient } from '../../src/modules/ai/provider';
import { closePools, getPool } from '../../src/db/pool';
import { makePlan, type DeliveryPlanner } from '../../src/modules/simulator/delivery';
import { produceNextBall } from '../../src/modules/simulator/engine';
import { publishBallResult } from '../../src/modules/simulator/publisher';
import type { PushNotifier, WicketPushInput } from '../../src/modules/push/service';
import { MemoryEventBus } from '../../src/realtime/bus';
import { resetAndSeed } from '../helpers/db';

const SUBSCRIPTION = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/example-endpoint-123',
  keys: {
    p256dh: 'BOr8vYh2example-p256dh-key-1234567890abcdef',
    auth: 'auth-secret-123456',
  },
};

function fakeNotifier(): PushNotifier & { enabled: boolean; publicKey: string } {
  return {
    enabled: true,
    publicKey: 'test-vapid-public-key',
    notifyWicket: async () => ({ sent: 0, removed: 0, failed: 0, skipped: false }),
  };
}

describe('Web Push subscription API', () => {
  let push: ReturnType<typeof fakeNotifier>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    await resetAndSeed();
    push = fakeNotifier();
    app = createApp({ push });
  });

  afterAll(async () => {
    await closePools();
  });

  async function fanToken(): Promise<string> {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'fan@krikbuzz.test', password: 'fan-test-password' });
    expect(login.status).toBe(200);
    return login.body.token as string;
  }

  it('exposes the VAPID public key only when push is configured', async () => {
    const enabled = await request(app).get('/api/push/key');
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({ enabled: true, publicKey: 'test-vapid-public-key' });

    const disabledApp = createApp({
      push: { enabled: false, publicKey: '', notifyWicket: async () => ({ sent: 0, removed: 0, failed: 0, skipped: true }) },
    });
    const disabled = await request(disabledApp).get('/api/push/key');
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ enabled: false, publicKey: null });
  });

  it('requires auth and validates the subscription payload', async () => {
    const anon = await request(app).post('/api/push/subscribe').send({ subscription: SUBSCRIPTION });
    expect(anon.status).toBe(401);

    const token = await fanToken();
    const invalid = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscription: { endpoint: 'http://insecure.example/push', keys: SUBSCRIPTION.keys } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('VALIDATION_ERROR');

    const missingKeys = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscription: { endpoint: SUBSCRIPTION.endpoint, keys: { p256dh: 'short', auth: 'x' } } });
    expect(missingKeys.status).toBe(400);
  });

  it('returns 503 when VAPID keys are missing on the server', async () => {
    const noPush = createApp({
      push: { enabled: false, publicKey: '', notifyWicket: async () => ({ sent: 0, removed: 0, failed: 0, skipped: true }) },
    });
    const login = await request(noPush)
      .post('/api/auth/login')
      .send({ email: 'fan@krikbuzz.test', password: 'fan-test-password' });
    const response = await request(noPush)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${login.body.token}`)
      .send({ subscription: SUBSCRIPTION });
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('PUSH_NOT_CONFIGURED');
  });

  it('stores, updates idempotently and deletes a subscription for the signed-in fan', async () => {
    const token = await fanToken();
    const first = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscription: SUBSCRIPTION });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ subscribed: true, endpoint: SUBSCRIPTION.endpoint });

    const updatedKeys = { p256dh: 'BUpdated-p256dh-key-1234567890abcdef', auth: 'updated-auth-123456' };
    const second = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscription: { ...SUBSCRIPTION, keys: updatedKeys } });
    expect(second.status).toBe(201);

    const rows = await getPool().query<{ endpoint: string; p256dh: string; auth: string }>(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions',
    );
    expect(rows.rows).toEqual([{ endpoint: SUBSCRIPTION.endpoint, ...updatedKeys }]);

    const removed = await request(app)
      .delete('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ endpoint: SUBSCRIPTION.endpoint });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ unsubscribed: true });

    const after = await getPool().query('SELECT 1 FROM push_subscriptions');
    expect(after.rowCount).toBe(0);
  });

  it('only lets a fan delete their own subscription endpoint', async () => {
    const token = await fanToken();
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscription: SUBSCRIPTION });

    const signup = await request(app).post('/api/auth/signup').send({
      email: 'otherfan@example.com',
      password: 'strongpass123',
      name: 'Other Fan',
    });
    expect(signup.status).toBe(201);

    const attempt = await request(app)
      .delete('/api/push/subscribe')
      .set('Authorization', `Bearer ${signup.body.token}`)
      .send({ endpoint: SUBSCRIPTION.endpoint });
    expect(attempt.status).toBe(200);
    expect(attempt.body).toEqual({ unsubscribed: false });

    const rows = await getPool().query('SELECT 1 FROM push_subscriptions');
    expect(rows.rowCount).toBe(1);
  });
});

describe('publisher wicket -> Web Push trigger', () => {
  beforeAll(async () => {
    await resetAndSeed();
  });

  afterAll(async () => {
    await closePools();
  });

  it('notifies subscribers for a wicket delivery only, in the background', async () => {
    const calls: WicketPushInput[] = [];
    const push: PushNotifier = {
      enabled: true,
      publicKey: 'test-vapid-public-key',
      notifyWicket: async (input) => {
        calls.push(input);
        return { sent: 1, removed: 0, failed: 0, skipped: false };
      },
    };
    const noneAi = createAiClient({ provider: 'none' });

    const wicketPlanner: DeliveryPlanner = () => makePlan({ wicket: true, wicketType: 'bowled' });
    const wicketResult = await produceNextBall(DEMO_MATCH_ID, { planner: wicketPlanner });
    const wicketOutcome = await publishBallResult(new MemoryEventBus(), wicketResult, { ai: noneAi, push });
    await wicketOutcome.pending;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ball.wicket).toBe(true);
    expect(calls[0]!.ball.seq).toBe(wicketResult.ball.seq);
    expect(calls[0]!.state.matchId).toBe(DEMO_MATCH_ID);

    const dotPlanner: DeliveryPlanner = () => makePlan({ runsBat: 0, wicket: false });
    const dotResult = await produceNextBall(DEMO_MATCH_ID, { planner: dotPlanner });
    const dotOutcome = await publishBallResult(new MemoryEventBus(), dotResult, { ai: noneAi, push });
    await dotOutcome.pending;
    expect(calls).toHaveLength(1);
  });
});
