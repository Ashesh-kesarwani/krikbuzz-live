import { describe, expect, it } from 'vitest';
import type { Ball, MatchState } from '@krikbuzz/shared';
import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_MATCH_VENUE, TEAMS } from '@krikbuzz/shared';
import {
  PushService,
  buildWicketPushPayload,
  type BrowserPushSubscription,
  type StoredPushSubscription,
  type WicketPushInput,
} from '../../src/modules/push/service';

function makeBall(overrides: Partial<Ball> = {}): Ball {
  return {
    seq: 12,
    matchId: DEMO_MATCH_ID,
    cycleId: 1,
    cycleNumber: 1,
    innings: 1,
    over: 2,
    ballInOver: 6,
    legal: true,
    batter: 'Arjun Rane',
    nonStriker: 'Kabir Mehta',
    bowler: 'Praveen Selvam',
    runsBat: 0,
    extraRuns: 0,
    totalRuns: 0,
    extraType: null,
    wicket: true,
    wicketType: 'bowled',
    dismissedBatter: 'Arjun Rane',
    commentary: 'OUT! Arjun Rane is bowled by Praveen Selvam.',
    commentarySource: 'template',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<MatchState> = {}): MatchState {
  return {
    matchId: DEMO_MATCH_ID,
    cycleId: 1,
    cycleNumber: 1,
    status: 'live',
    innings: 1,
    battingTeam: { id: 'mum', name: TEAMS.mum.name, short: TEAMS.mum.short },
    bowlingTeam: { id: 'che', name: TEAMS.che.name, short: TEAMS.che.short },
    runs: 38,
    wickets: 2,
    legalBalls: 12,
    overs: '2.0',
    runRate: 19,
    extras: 1,
    target: null,
    requiredRuns: null,
    requiredBalls: null,
    requiredRunRate: null,
    striker: 'Kabir Mehta',
    nonStriker: 'Rohan Iyer',
    bowler: 'Praveen Selvam',
    oversPerInnings: 20,
    thisOver: [],
    lastBall: null,
    nextPrediction: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function wicketInput(overrides: Partial<WicketPushInput> = {}): WicketPushInput {
  return { matchId: DEMO_MATCH_ID, ball: makeBall(), state: makeState(), ...overrides };
}

function stored(endpoint: string): StoredPushSubscription {
  return { endpoint, p256dh: 'p256dh-key-1234567890', auth: 'auth-secret-123456' };
}

describe('buildWicketPushPayload', () => {
  it('builds a compact wicket notification grounded in the ball and match state', () => {
    const payload = buildWicketPushPayload(wicketInput());
    expect(payload.title).toBe('WICKET! Arjun Rane (bowled)');
    expect(payload.body).toContain('38/2');
    expect(payload.body).toContain('2.0 overs');
    expect(payload.body).toContain('Praveen Selvam to Arjun Rane');
    expect(payload.tag).toBe('wicket-demo-12');
    expect(payload.url).toBe('/?match=demo&ball=12');
    expect(payload.data).toMatchObject({ kind: 'wicket', matchId: 'demo', cycleId: 1, seq: 12 });
    expect(JSON.stringify(payload).length).toBeLessThan(2048);
  });

  it('falls back cleanly when optional wicket fields are missing', () => {
    const payload = buildWicketPushPayload(
      wicketInput({ ball: makeBall({ wicketType: null, dismissedBatter: null }) }),
    );
    expect(payload.title).toBe('WICKET! Arjun Rane');
  });
});

describe('PushService', () => {
  it('is a no-op when VAPID keys are not configured', async () => {
    let called = 0;
    const service = new PushService({
      loadSubscriptions: async () => [stored('https://push.example/1')],
      sender: async () => {
        called += 1;
        return {};
      },
    });
    expect(service.enabled).toBe(false);
    const summary = await service.notifyWicket(wicketInput());
    expect(summary).toEqual({ sent: 0, removed: 0, failed: 0, skipped: true });
    expect(called).toBe(0);
  });

  it('sends to every subscription with VAPID options and counts deliveries', async () => {
    const calls: Array<{ subscription: BrowserPushSubscription; payload: string; options: Record<string, unknown> }> = [];
    const service = new PushService({
      publicKey: 'public-test-key',
      privateKey: 'private-test-key',
      subject: 'mailto:test@krikbuzz.local',
      loadSubscriptions: async () => [stored('https://push.example/1'), stored('https://push.example/2')],
      sender: async (subscription, payload, options) => {
        calls.push({ subscription, payload, options });
        return {};
      },
    });
    const summary = await service.notifyWicket(wicketInput());
    expect(summary).toEqual({ sent: 2, removed: 0, failed: 0, skipped: false });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.options).toMatchObject({ TTL: 300, urgency: 'high' });
    expect(calls[0]!.options.vapidDetails).toEqual({
      subject: 'mailto:test@krikbuzz.local',
      publicKey: 'public-test-key',
      privateKey: 'private-test-key',
    });
    const payload = JSON.parse(calls[0]!.payload) as { title: string; tag: string };
    expect(payload.title).toContain('WICKET!');
    expect(payload.tag).toBe('wicket-demo-12');
  });

  it('prunes expired endpoints (404/410), counts other failures and never throws', async () => {
    const removed: string[] = [];
    const service = new PushService({
      publicKey: 'public-test-key',
      privateKey: 'private-test-key',
      logger: () => undefined,
      loadSubscriptions: async () => [
        stored('https://push.example/ok'),
        stored('https://push.example/gone'),
        stored('https://push.example/boom'),
      ],
      deleteSubscription: async (endpoint) => {
        removed.push(endpoint);
      },
      sender: async (subscription) => {
        if (subscription.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
        if (subscription.endpoint.endsWith('/boom')) throw Object.assign(new Error('boom'), { statusCode: 500 });
        return {};
      },
    });
    const summary = await service.notifyWicket(wicketInput());
    expect(summary).toEqual({ sent: 1, removed: 1, failed: 1, skipped: false });
    expect(removed).toEqual(['https://push.example/gone']);
  });
});
