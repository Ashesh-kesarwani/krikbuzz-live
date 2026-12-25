import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { ModerationService } from '../../src/modules/chat/moderation';
import { MemoryEventBus } from '../../src/realtime/bus';
import { resetAndSeed } from '../helpers/db';
import { openWebSocket, startRealtimeServer, type TestRealtimeServer, type TestWsClient } from '../helpers/ws';

describe('chat + moderation + rate limit (Postgres integration)', () => {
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

  function send(token: string | null, text: unknown, matchId = 'demo') {
    const req = request(app).post(`/api/matches/${matchId}/chat`);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(typeof text === 'string' ? { text } : (text as object));
  }

  function chatCount(): Promise<number> {
    return getPool()
      .query<{ count: number }>('SELECT COUNT(*)::int AS count FROM chat_messages')
      .then((result) => result.rows[0]!.count);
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

  it('requires auth and enforces the 280-character message contract with standard error shape', async () => {
    const anonymous = await send(null, 'hello');
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ code: 'UNAUTHORIZED' });

    const invalid = [
      {},
      { text: 42 },
      { text: '' },
      { text: '    ' },
      { text: 'x'.repeat(281) },
      { text: '🏏'.repeat(281) },
    ];
    for (const body of invalid) {
      const response = await send(fanToken, body);
      expect(response.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(Array.isArray(response.body.details)).toBe(true);
    }

    // Exactly 280 characters is accepted, and surrounding whitespace is trimmed before storing.
    const atLimit = `  ${'a'.repeat(280)}  `;
    const accepted = await send(fanToken, atLimit);
    expect(accepted.status).toBe(201);
    expect(accepted.body.message.text).toBe('a'.repeat(280));
    expect(accepted.body.message.text).toHaveLength(280);

    // Unknown match is 404 for both sending and listing.
    const missing = await send(fanToken, 'hello', 'no-such-match');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('NOT_FOUND');
    const missingList = await request(app).get('/api/matches/no-such-match/chat');
    expect(missingList.status).toBe(404);

    // Malformed JSON still returns the shared 400 INVALID_JSON shape.
    const malformed = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .set('Content-Type', 'application/json')
      .send('{"text":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('INVALID_JSON');

    expect(await chatCount()).toBe(1);
  });

  it('stores and returns accepted messages with the sender name, newest last in listings', async () => {
    const first = await send(fanToken, 'Kya baat hai! 🏏');
    expect(first.status).toBe(201);
    expect(Object.keys(first.body)).toEqual(['message']);
    const message = first.body.message;
    expect(message).toMatchObject({
      matchId: 'demo',
      userId: expect.any(String),
      name: 'Test Fan',
      text: 'Kya baat hai! 🏏',
    });
    expect(message.id).toEqual(expect.any(Number));
    expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);

    const second = await send(adminToken, 'Mastiffs on top');
    expect(second.status).toBe(201);

    const list = await request(app).get('/api/matches/demo/chat');
    expect(list.status).toBe(200);
    expect(list.body.messages.map((m: { text: string; name: string }) => [m.name, m.text])).toEqual([
      ['Test Fan', 'Kya baat hai! 🏏'],
      ['Test Admin', 'Mastiffs on top'],
    ]);
    expect(list.body.messages[0]).toEqual(message);

    const limited = await request(app).get('/api/matches/demo/chat?limit=1');
    expect(limited.body.messages).toEqual([second.body.message]);

    for (const bad of ['0', '101', 'abc', '1.5', '-1']) {
      const response = await request(app).get(`/api/matches/demo/chat?limit=${bad}`);
      expect(response.status, bad).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects abusive messages with 422, stores nothing, and never counts them toward the limit', async () => {
    for (const text of ['madarchod umpire', 'm@darchod', 'f u c k this', 'bhen chod kya hai', 'chutiya']) {
      const response = await send(fanToken, text);
      expect(response.status, text).toBe(422);
      expect(response.body).toEqual({
        error: 'Message contains abusive language and was not sent',
        code: 'MODERATION_REJECTED',
      });
    }
    expect(await chatCount()).toBe(0);

    // All five accepted messages fit in the rolling window because rejections were not stored/counted.
    for (let i = 1; i <= 5; i += 1) {
      const accepted = await send(fanToken, `Clean message ${i}`);
      expect(accepted.status, `message ${i}`).toBe(201);
    }
    expect(await chatCount()).toBe(5);
    const sixth = await send(fanToken, 'Clean message 6');
    expect(sixth.status).toBe(429);
  });

  it('allows 5 messages per rolling 10 seconds, then 429 with Retry-After without storing the 6th', async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await send(fanToken, `Message ${i}`);
      expect(response.status).toBe(201);
    }

    const sixth = await send(fanToken, 'One too many');
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('RATE_LIMITED');
    expect(sixth.body.error).toEqual(expect.any(String));
    expect(sixth.body.details.retryAfter).toBeGreaterThanOrEqual(1);
    expect(sixth.body.details.retryAfter).toBeLessThanOrEqual(10);
    const retryAfter = Number(sixth.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);
    expect(await chatCount()).toBe(5);

    // The limit is per user: another fan can still post.
    const otherUser = await send(adminToken, 'Different fan, different window');
    expect(otherUser.status).toBe(201);

    // Rolling window: oldest 3 messages age out -> 3 slots open up for this user.
    await getPool().query(
      `UPDATE chat_messages SET created_at = clock_timestamp() - interval '11 seconds'
        WHERE id IN (
          SELECT id FROM chat_messages WHERE user_id = $1 ORDER BY id ASC LIMIT 3
        )`,
      [seeded.fan.id],
    );
    for (let i = 4; i <= 6; i += 1) {
      const refilled = await send(fanToken, `Message ${i} in window`);
      expect(refilled.status, `refilled ${i}`).toBe(201);
    }
    const seventh = await send(fanToken, 'Seven in window');
    expect(seventh.status).toBe(429);
    expect(await chatCount()).toBe(9);

    // Age out every remaining in-window message, then five fresh sends are accepted again.
    await getPool().query(
      `UPDATE chat_messages SET created_at = clock_timestamp() - interval '11 seconds'
        WHERE user_id = $1 AND created_at > clock_timestamp() - interval '10 seconds'`,
      [seeded.fan.id],
    );
    for (let i = 0; i < 5; i += 1) {
      const response = await send(fanToken, `Fresh ${i}`);
      expect(response.status, `fresh ${i}`).toBe(201);
    }
    const again = await send(fanToken, 'Fresh 5');
    expect(again.status).toBe(429);
    expect(again.headers['retry-after']).toBeDefined();
    expect(await chatCount()).toBe(14);
  });

  it('serializes concurrent sends so exactly five are accepted from ten parallel requests', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => send(fanToken, `Parallel ${i}`)),
    );
    const accepted = responses.filter((r) => r.status === 201);
    const limited = responses.filter((r) => r.status === 429);
    expect(accepted).toHaveLength(5);
    expect(limited).toHaveLength(5);
    expect(limited.every((r) => r.body.code === 'RATE_LIMITED' && r.headers['retry-after'])).toBe(true);
    expect(await chatCount()).toBe(5);

    const stored = await getPool().query<{ text: string }>('SELECT text FROM chat_messages ORDER BY id ASC');
    expect(stored.rows.map((row) => row.text)).toHaveLength(5);
    expect(new Set(stored.rows.map((row) => row.text)).size).toBe(5);
  });

  it('uses the optional AI classifier, short-circuits on word-list hits, and falls back when AI fails', async () => {
    const aiClassifier = vi.fn(async (text: string) => text.includes('wet noodle'));
    const aiApp = createApp({ bus, moderation: new ModerationService({ aiClassifier, logger: () => undefined }) });
    const token = await login(aiApp, 'fan@krikbuzz.test', 'fan-test-password');
    const post = (text: string) =>
      request(aiApp).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text });

    // Word-list hit: classifier is never called.
    const wordList = await post('chutiya');
    expect(wordList.status).toBe(422);
    expect(wordList.body.code).toBe('MODERATION_REJECTED');
    expect(aiClassifier).not.toHaveBeenCalled();

    // Clean for the word list, flagged by AI.
    const aiFlagged = await post('You bowl like a wet noodle');
    expect(aiFlagged.status).toBe(422);
    expect(aiFlagged.body.code).toBe('MODERATION_REJECTED');
    expect(aiClassifier).toHaveBeenCalledTimes(1);
    expect(await chatCount()).toBe(0);

    // Clean for both.
    const allowed = await post('What a finish!');
    expect(allowed.status).toBe(201);
    expect(await chatCount()).toBe(1);

    // AI outage: the word-list decision stands, so clean messages are accepted.
    aiClassifier.mockRejectedValueOnce(new Error('groq down'));
    const fallback = await post('Still works during an AI outage');
    expect(fallback.status).toBe(201);
    expect(await chatCount()).toBe(2);

    // ...and blocked language is still rejected during the outage.
    aiClassifier.mockRejectedValueOnce(new Error('groq down'));
    const stillBlocked = await post('bhenchod kya ho raha hai');
    expect(stillBlocked.status).toBe(422);
    expect(await chatCount()).toBe(2);
  });
});

describe('chat realtime broadcast over WebSocket', () => {
  let seeded: SeedResult;
  let bus: MemoryEventBus;
  let rt: TestRealtimeServer;
  const clients: TestWsClient[] = [];
  let fanId: string;
  let fanToken: string;

  beforeAll(async () => {
    await resetAndSeed();
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
    bus = new MemoryEventBus();
    await bus.start();
    rt = await startRealtimeServer(bus);
    expect(seeded.fan.id).toEqual(expect.any(String));

    const loginResponse = await fetch(`${rt.httpUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan@krikbuzz.test', password: 'fan-test-password' }),
    });
    expect(loginResponse.status).toBe(200);
    const loginBody = (await loginResponse.json()) as { token: string; user: { id: string } };
    fanToken = loginBody.token;
    fanId = loginBody.user.id;
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await rt.close();
  });

  afterAll(async () => {
    await closePools();
  });

  it('broadcasts each accepted message to connected clients and never broadcasts rejected ones', async () => {
    const client = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
    clients.push(client);
    await client.waitFor((messages) => messages.some((m) => m.type === 'resumed'), 5000, 'resumed');
    expect(fanId).toEqual(expect.any(String));

    const post = (token: string, text: string) =>
      fetch(`${rt.httpUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ text }),
      });

    // Rejected message produces no WS frame.
    const rejected = await post(fanToken, 'fuck this');
    expect(rejected.status).toBe(422);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.messages.filter((m) => m.type === 'chat')).toHaveLength(0);

    const accepted = await post(fanToken, 'Ek aur chauka!');
    expect(accepted.status).toBe(201);
    const acceptedBody = (await accepted.json()) as { message: { id: number; text: string; name: string } };

    await client.waitFor((messages) => messages.some((m) => m.type === 'chat'), 5000, 'chat broadcast');
    const chatFrames = client.messages.filter((m) => m.type === 'chat');
    expect(chatFrames).toHaveLength(1);
    const frame = chatFrames[0]!;
    if (frame.type !== 'chat') throw new Error('expected chat frame');
    expect(frame.message).toEqual(acceptedBody.message);
    expect(frame.message).toMatchObject({ name: 'Test Fan', text: 'Ek aur chauka!' });

    // A second client connecting now gets chat history via REST (balls/chats are not replayed on WS).
    const history = await fetch(`${rt.httpUrl}/api/matches/demo/chat`);
    const historyBody = (await history.json()) as { messages: Array<{ id: number; text: string }> };
    expect(historyBody.messages).toEqual([acceptedBody.message]);
  });
});
