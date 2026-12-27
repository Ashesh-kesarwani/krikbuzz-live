import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closePools, getPool } from '../../src/db/pool';
import {
  AiRequestError,
  createAiClient,
  type AiClient,
  type AiCompletionRequest,
} from '../../src/modules/ai/provider';
import { upgradeBallCommentary } from '../../src/modules/commentary/service';
import { makePlan, type DeliveryPlanner } from '../../src/modules/simulator/delivery';
import { produceNextBall } from '../../src/modules/simulator/engine';
import { publishBallResult } from '../../src/modules/simulator/publisher';
import { Simulator } from '../../src/modules/simulator/scheduler';
import { MemoryEventBus } from '../../src/realtime/bus';
import type { RealtimeEvent } from '../../src/realtime/events';
import { resetAndSeed } from '../helpers/db';
import { openWebSocket, startRealtimeServer, type TestWsClient } from '../helpers/ws';

const silent = () => undefined;
const noneAi = createAiClient({ provider: 'none' });

const allWickets: DeliveryPlanner = () => makePlan({ wicket: true, wicketType: 'bowled' });
const allDots: DeliveryPlanner = () => makePlan({ runsBat: 0 });

function fakeAi(handler: (request: AiCompletionRequest, callIndex: number) => Promise<string> | string): AiClient {
  let calls = 0;
  return {
    kind: 'groq',
    available: true,
    async complete(request) {
      const index = calls;
      calls += 1;
      return handler(request, index);
    },
  };
}

function isSummaryRequest(request: AiCompletionRequest): boolean {
  return request.system.includes('concise innings summary');
}

/** Build a schema-valid summary JSON object using only numbers/names present in the facts. */
function validSummaryJson(request: AiCompletionRequest): string {
  const facts = JSON.parse(request.user) as {
    battingTeam: string;
    bowlingTeam: string;
    runs: number;
    wickets: number;
    overs: string;
    legalBalls: number;
    fours: number;
    sixes: number;
    topBowler: { player: string; wickets: number; runsConceded: number; legalBalls: number } | null;
  };
  const bowler = facts.topBowler;
  return JSON.stringify({
    summary: `${facts.battingTeam} were bowled out for ${facts.runs}/${facts.wickets} in ${facts.overs} overs against ${facts.bowlingTeam}.`,
    highlights: [
      bowler
        ? `${bowler.player} took ${bowler.wickets} wickets for ${bowler.runsConceded} runs from ${bowler.legalBalls} balls.`
        : `No bowler took a wicket for ${facts.bowlingTeam}.`,
      `${facts.battingTeam} scored ${facts.runs} runs from ${facts.legalBalls} legal balls.`,
      `The innings featured ${facts.fours} fours and ${facts.sixes} sixes.`,
    ],
  });
}

/** Build a commentary line that passes the guard for the delivery described in the request. */
function validCommentary(request: AiCompletionRequest): string {
  const ball = JSON.parse(request.user) as {
    batter: string;
    bowler: string;
    wicket: boolean;
    dismissedBatter: string | null;
    wicketType: string | null;
  };
  if (!ball.wicket) return `Dot ball: ${ball.bowler} keeps ${ball.batter} quiet.`;
  const dismissed = ball.dismissedBatter ?? ball.batter;
  switch (ball.wicketType) {
    case 'bowled':
      return `OUT! ${dismissed} is bowled by ${ball.bowler}.`;
    case 'caught':
      return `OUT! ${dismissed} is caught off ${ball.bowler}.`;
    case 'lbw':
      return `OUT! ${dismissed} is lbw off ${ball.bowler}.`;
    default:
      return `OUT! ${dismissed} is stumped off ${ball.bowler}.`;
  }
}

async function ballRow(seq: number): Promise<{ commentary: string | null; commentary_source: string | null }> {
  const result = await getPool().query<{ commentary: string | null; commentary_source: string | null }>(
    'SELECT commentary, commentary_source FROM balls WHERE match_id = $1 AND seq = $2',
    ['demo', seq],
  );
  return result.rows[0]!;
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('viewer-aware AI commentary + innings summaries (Postgres integration)', () => {
  let bus: MemoryEventBus;
  let events: RealtimeEvent[];

  beforeEach(async () => {
    await resetAndSeed();
    bus = new MemoryEventBus();
    await bus.start();
    events = [];
    bus.subscribe((event) => events.push(event));
  });

  afterAll(async () => {
    await closePools();
  });

  it('broadcasts the ball immediately then upgrades its AI commentary in the background', async () => {
    const result = await produceNextBall('demo', { planner: allDots });
    expect(result.ball.seq).toBe(1);
    expect(result.ball.commentarySource).toBe('template');

    const aiLine = 'Dot ball: Praveen Selvam beats Arjun Rane outside off in over 1.';
    const ai = fakeAi(() => aiLine);

    const outcome = await publishBallResult(bus, result, { ai, viewers: 1, logger: silent });
    await outcome.pending;

    expect(events.map((event) => event.type)).toEqual(['ball', 'commentary']);
    const ballEvent = events[0]!;
    if (ballEvent.type !== 'ball') throw new Error('expected ball event');
    expect(ballEvent.ball.commentary).toBe(result.ball.commentary);
    expect(ballEvent.ball.commentarySource).toBe('template');
    const commentaryEvent = events[1]!;
    if (commentaryEvent.type !== 'commentary') throw new Error('expected commentary event');
    expect(commentaryEvent).toMatchObject({ type: 'commentary', seq: 1, text: aiLine, source: 'ai' });
    expect(await ballRow(1)).toEqual({ commentary: aiLine, commentary_source: 'ai' });

    // A second upgrade attempt for the same ball must not overwrite or re-broadcast.
    const second = await upgradeBallCommentary(
      { bus, ai: fakeAi(() => 'Dot ball: Praveen Selvam is all over Arjun Rane.'), logger: silent },
      result.ball,
    );
    expect(second).toBe(false);
    expect(await ballRow(1)).toEqual({ commentary: aiLine, commentary_source: 'ai' });
    expect(events.filter((event) => event.type === 'commentary')).toHaveLength(1);
  });

  it('never delays ball broadcast for a slow or failing LLM', async () => {
    let release: (value: string) => void = () => undefined;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const slowAi: AiClient = {
      kind: 'groq',
      available: true,
      complete: () => pending,
    };

    const result = await produceNextBall('demo', { planner: allDots });
    const started = Date.now();
    const outcome = await publishBallResult(bus, result, { ai: slowAi, viewers: 1, logger: silent });
    expect(Date.now() - started).toBeLessThan(100);
    expect(events.map((event) => event.type)).toEqual(['ball']);

    release('Dot ball: Praveen Selvam beats Arjun Rane outside off in over 1.');
    await outcome.pending;
    expect(events.map((event) => event.type)).toEqual(['ball', 'commentary']);

    // A provider error also cannot affect the already-broadcast ball.
    events.length = 0;
    const next = await produceNextBall('demo', { planner: allDots });
    const failingAi: AiClient = {
      kind: 'groq',
      available: true,
      complete: async () => {
        throw new AiRequestError('provider unavailable');
      },
    };
    const failed = await publishBallResult(bus, next, { ai: failingAi, viewers: 1, logger: silent });
    expect(events.map((event) => event.type)).toEqual(['ball']);
    await failed.pending;
    expect(events.map((event) => event.type)).toEqual(['ball']);
    expect((await ballRow(next.ball.seq)).commentary_source).toBe('template');
  });

  it('falls back to template per ball on guard failures/provider errors and skips AI when unavailable', async () => {
    const logs: string[] = [];
    const responses: Array<() => string> = [
      // Guard failure: claims a six on a dot ball.
      () => 'SIX! Arjun Rane smashes Praveen Selvam into the stands.',
      // Guard failure: invents a player not in the ball data.
      () => 'Dot ball: Praveen Selvam beats Arjun Rane, and Rohan Iyer fields at cover.',
      // Provider failure.
      () => {
        throw new AiRequestError('Groq API returned 503');
      },
      // Valid line for the fourth ball.
      () => 'Dot ball: Praveen Selvam gives Arjun Rane no room in over 1.',
    ];
    let call = 0;
    const ai = fakeAi(() => {
      const response = responses[call]!;
      call += 1;
      return response();
    });

    for (let seq = 1; seq <= 4; seq += 1) {
      const result = await produceNextBall('demo', { planner: allDots });
      expect(result.ball.seq).toBe(seq);
      const templateLine = result.ball.commentary!;
      const outcome = await publishBallResult(bus, result, {
        ai,
        viewers: 1,
        logger: (message) => logs.push(message),
      });
      await outcome.pending;
      const row = await ballRow(seq);
      const ballEvent = events.find(
        (event): event is Extract<RealtimeEvent, { type: 'ball' }> => event.type === 'ball' && event.ball.seq === seq,
      );
      expect(ballEvent).toBeDefined();
      expect(ballEvent!.ball).toMatchObject({ commentary: templateLine, commentarySource: 'template' });
      if (seq < 4) {
        expect(row).toEqual({ commentary: templateLine, commentary_source: 'template' });
      } else {
        expect(row.commentary_source).toBe('ai');
        expect(row.commentary).toContain('gives Arjun Rane no room');
      }
    }

    const commentaryEvents = events.filter((event) => event.type === 'commentary');
    expect(commentaryEvents).toHaveLength(1);
    expect(commentaryEvents[0]).toMatchObject({ type: 'commentary', seq: 4, source: 'ai' });
    expect(logs.some((line) => line.includes('commentary rejected for seq 1'))).toBe(true);
    expect(logs.some((line) => line.includes('commentary rejected for seq 2'))).toBe(true);
    expect(logs.some((line) => line.includes('commentary generation failed for seq 3'))).toBe(true);

    // Provider disabled: no AI calls at all, ball stays template, pending resolves cleanly.
    events.length = 0;
    const next = await produceNextBall('demo', { planner: allDots });
    const outcome = await publishBallResult(bus, next, { ai: noneAi, viewers: 1, logger: silent });
    await outcome.pending;
    expect(events.map((event) => event.type)).toEqual(['ball']);
    const stored = await ballRow(next.ball.seq);
    expect(stored.commentary_source).toBe('template');
    expect(stored.commentary).toBe(next.ball.commentary);
  });

  it('makes zero LLM calls and stays on deterministic templates while nobody is watching', async () => {
    let calls = 0;
    const ai: AiClient = {
      kind: 'groq',
      available: true,
      async complete() {
        calls += 1;
        throw new Error('AI must not be called with zero connected fans');
      },
    };

    for (let i = 0; i < 10; i += 1) {
      const result = await produceNextBall('demo', { planner: allWickets });
      const outcome = await publishBallResult(bus, result, { ai, viewers: 0, logger: silent });
      await outcome.pending;
    }

    expect(calls).toBe(0);
    const storedBalls = await getPool().query<{ total: number; template: number }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE commentary_source = 'template')::int AS template
         FROM balls WHERE match_id = 'demo'`,
    );
    expect(storedBalls.rows[0]).toEqual({ total: 10, template: 10 });

    const summary = await getPool().query<{ source: string }>(
      `SELECT source FROM innings_summaries WHERE cycle_id = (SELECT id FROM cycles WHERE status = 'live') AND innings = 1`,
    );
    expect(summary.rows).toEqual([{ source: 'template' }]);
    const summaryEvents = events.filter((event) => event.type === 'summary');
    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0]).toMatchObject({ type: 'summary', summary: { source: 'template' } });
  });

  it('broadcasts the AI ball and template innings summary immediately, then upgrades the summary in the background', async () => {
    // Nine wickets without AI to reach the innings-ending delivery quickly.
    for (let i = 0; i < 9; i += 1) {
      const result = await produceNextBall('demo', { planner: allWickets });
      expect(result.inningsEnded).toBeUndefined();
      const outcome = await publishBallResult(bus, result, { ai: noneAi, viewers: 0, logger: silent });
      await outcome.pending;
    }
    events.length = 0;

    // Tenth wicket ends the innings. Commentary resolves inline; hold only the summary call open
    // to prove the live feed never waits for the background summary upgrade.
    const pendingSummaryCalls: Array<{
      request: AiCompletionRequest;
      resolve: (value: string) => void;
      reject: (error: Error) => void;
    }> = [];
    const slowSummaryAi: AiClient = {
      kind: 'groq',
      available: true,
      complete(request) {
        if (!isSummaryRequest(request)) return Promise.resolve(validCommentary(request));
        return new Promise<string>((resolve, reject) => {
          pendingSummaryCalls.push({ request, resolve, reject });
        });
      },
    };

    const tenth = await produceNextBall('demo', { planner: allWickets });
    expect(tenth.ball.seq).toBe(10);
    expect(tenth.inningsEnded).toMatchObject({
      innings: 1,
      battingTeam: 'mum',
      bowlingTeam: 'che',
      runs: 0,
      wickets: 10,
      legalBalls: 10,
      fours: 0,
      sixes: 0,
    });
    const info = tenth.inningsEnded!;

    const outcome = await publishBallResult(bus, tenth, { ai: slowSummaryAi, viewers: 1, logger: silent });

    // publishBallResult resolved even though the summary AI call is still pending.
    expect(pendingSummaryCalls).toHaveLength(1);
    const summaryCall = pendingSummaryCalls[0]!;

    // The live ball is broadcast immediately with its template line; template summary is stored
    // and broadcast without waiting for the still-pending summary AI call.
    const ballEvent = events.find((event) => event.type === 'ball')!;
    if (ballEvent.type !== 'ball') throw new Error('expected ball event');
    expect(ballEvent.ball).toMatchObject({ seq: 10, commentarySource: 'template' });
    const templateEvent = events.find((event) => event.type === 'summary')!;
    if (templateEvent.type !== 'summary') throw new Error('expected summary event');
    expect(templateEvent.summary).toMatchObject({
      cycleId: info.cycleId,
      cycleNumber: 1,
      innings: 1,
      source: 'template',
    });
    expect(templateEvent.summary.highlights).toHaveLength(3);
    expect(templateEvent.summary.summary).toContain('Mumbai Mastiffs posted 0/10 in 1.4 overs');

    const storedTemplate = await getPool().query<{ source: string; summary: string }>(
      'SELECT source, summary FROM innings_summaries WHERE cycle_id = $1 AND innings = 1',
      [info.cycleId],
    );
    expect(storedTemplate.rows[0]!.source).toBe('template');
    expect(storedTemplate.rows[0]!.summary).toBe(templateEvent.summary.summary);

    // Release the summary AI call: it stores and broadcasts only the upgraded summary.
    const summaryJson = validSummaryJson(summaryCall.request);
    summaryCall.resolve(summaryJson);
    await outcome.pending;

    const expectedSummary = JSON.parse(summaryJson) as { summary: string; highlights: string[] };
    const stored = await getPool().query<{ source: string; summary: string; highlights: string[] }>(
      'SELECT source, summary, highlights FROM innings_summaries WHERE cycle_id = $1 AND innings = 1',
      [info.cycleId],
    );
    expect(stored.rows[0]).toEqual({
      source: 'ai',
      summary: expectedSummary.summary,
      highlights: expectedSummary.highlights,
    });

    const summaryEvents = events.filter((event) => event.type === 'summary');
    expect(summaryEvents).toHaveLength(2);
    const upgraded = summaryEvents[1]!;
    if (upgraded.type !== 'summary') throw new Error('expected summary event');
    expect(upgraded.summary).toMatchObject({
      cycleId: info.cycleId,
      innings: 1,
      source: 'ai',
      summary: expectedSummary.summary,
      highlights: expectedSummary.highlights,
    });
    const storedBall = await ballRow(10);
    expect(storedBall.commentary_source).toBe('ai');
    expect(events.filter((event) => event.type === 'commentary')).toHaveLength(1);
  });

  it('keeps the template summary when AI returns JSON with a hallucinated number or wrong shape', async () => {
    const logs: string[] = [];
    const ai = fakeAi((request) => {
      if (!isSummaryRequest(request)) return validCommentary(request);
      // Valid shape, 3 highlights, but invents 99 runs which is not in the facts.
      return JSON.stringify({
        summary: 'Mumbai Mastiffs were bowled out for 99 in 1.4 overs against Chennai Chargers.',
        highlights: ['One wicket fell.', 'Two wickets fell.', 'Three wickets fell.'],
      });
    });

    let last: Awaited<ReturnType<typeof produceNextBall>> | null = null;
    for (let i = 0; i < 10; i += 1) {
      last = await produceNextBall('demo', { planner: allWickets });
      const outcome =
        i === 9
          ? await publishBallResult(bus, last, { ai, viewers: 1, logger: (message) => logs.push(message) })
          : await publishBallResult(bus, last, { ai: noneAi, viewers: 0, logger: silent });
      await outcome.pending;
    }
    const info = last!.inningsEnded!;
    expect(info.innings).toBe(1);

    const stored = await getPool().query<{ source: string; summary: string }>(
      'SELECT source, summary FROM innings_summaries WHERE cycle_id = $1 AND innings = 1',
      [info.cycleId],
    );
    expect(stored.rows[0]!.source).toBe('template');
    expect(stored.rows[0]!.summary).toContain('Mumbai Mastiffs posted 0/10 in 1.4 overs');
    expect(events.filter((event) => event.type === 'summary')).toHaveLength(1);
    expect(logs.some((line) => line.includes('innings summary rejected') && line.includes('number'))).toBe(true);
    // The commentary for the same ball still succeeded and passed the guard.
    expect(await ballRow(10)).toMatchObject({ commentary_source: 'ai' });
  });

  it('streams template balls immediately, background AI commentary upgrades and summaries over WebSocket in order', async () => {
    const rt = await startRealtimeServer(bus);
    let client: TestWsClient | null = null;
    try {
      client = await openWebSocket(`${rt.wsUrl}?matchId=demo&since=0`);
      await client.waitFor((messages) => messages.some((message) => message.type === 'resumed'), 5000, 'resumed');

      const ai = fakeAi((request) =>
        isSummaryRequest(request) ? validSummaryJson(request) : validCommentary(request),
      );

      // Ball 1: no fan watching yet -> template ball; explicit upgrade helper streams a commentary
      // frame and proves the public wire shape stays {type, seq, text, source}.
      const first = await produceNextBall('demo', { planner: allDots });
      const firstOutcome = await publishBallResult(bus, first, { ai, viewers: 0, logger: silent });
      await firstOutcome.pending;
      expect(await upgradeBallCommentary({ bus, ai, logger: silent }, first.ball)).toBe(true);
      await client.waitFor(
        (messages) => messages.some((message) => message.type === 'commentary' && message.seq === 1),
        5000,
        'commentary for seq 1',
      );
      const firstCommentary = client.messages.find((message) => message.type === 'commentary')!;
      expect(Object.keys(firstCommentary).sort()).toEqual(['seq', 'source', 'text', 'type']);
      expect(firstCommentary).toMatchObject({ type: 'commentary', seq: 1, source: 'ai' });
      if (firstCommentary.type !== 'commentary') throw new Error('expected commentary');
      expect(firstCommentary.text).toContain('Dot ball');

      // Ten wickets end the innings; every ball is broadcast immediately with its template line
      // and upgraded in the background, then the innings triggers template + AI summary events.
      for (let i = 0; i < 10; i += 1) {
        const ball = await produceNextBall('demo', { planner: allWickets });
        const outcome = await publishBallResult(bus, ball, { ai, viewers: 1, logger: silent });
        await outcome.pending;
      }

      await client.waitFor(
        (messages) => messages.some((message) => message.type === 'summary' && message.source === 'ai'),
        5000,
        'AI summary frame',
      );

      const ballFrames = client.messages.filter(
        (message): message is Extract<typeof message, { type: 'ball' }> => message.type === 'ball',
      );
      expect(ballFrames).toHaveLength(11);
      expect(ballFrames[0]).toMatchObject({ seq: 1, commentarySource: 'template' });
      for (const frame of ballFrames.slice(1)) {
        expect(frame).toMatchObject({ commentarySource: 'template' });
        expect(frame.commentary).toMatch(/OUT|BOWLED|CAUGHT|LBW|STUMPED/);
      }

      const summaries = client.messages.filter((message) => message.type === 'summary');
      expect(summaries).toHaveLength(2);
      const templateFrame = summaries[0]!;
      const aiFrame = summaries[1]!;
      if (templateFrame.type !== 'summary' || aiFrame.type !== 'summary') throw new Error('expected summary');
      // Public wire shape is flattened: { type, cycleId, cycleNumber, innings, summary, highlights, source }.
      expect(templateFrame).toMatchObject({ innings: 1, source: 'template', cycleNumber: 1 });
      expect(templateFrame.highlights).toHaveLength(3);
      expect(templateFrame).not.toHaveProperty('matchId');
      expect(aiFrame).toMatchObject({ innings: 1, source: 'ai', cycleNumber: 1 });
      expect(aiFrame.highlights).toHaveLength(3);
      expect(aiFrame.summary).toContain('were bowled out for 0/10');

      const commentaryFrames = client.messages.filter((message) => message.type === 'commentary');
      expect(commentaryFrames).toHaveLength(11);
      for (const frame of ballFrames.slice(1)) {
        const upgrade = commentaryFrames.find((message) => message.type === 'commentary' && message.seq === frame.seq);
        expect(upgrade).toMatchObject({ type: 'commentary', source: 'ai' });
      }

      // Every derived frame arrives after the ball it belongs to.
      const ballElevenIndex = client.messages.findIndex((message) => message.type === 'ball' && message.seq === 11);
      const summaryIndex = client.messages.findIndex((message) => message.type === 'summary');
      expect(ballElevenIndex).toBeGreaterThanOrEqual(0);
      expect(summaryIndex).toBeGreaterThan(ballElevenIndex);
    } finally {
      if (client) await client.close();
      await rt.close();
    }
  });

  it('keeps the template summary when the AI summary call fails', async () => {
    const logs: string[] = [];
    const ai = fakeAi((request) => {
      if (isSummaryRequest(request)) throw new AiRequestError('summary provider timeout');
      return validCommentary(request);
    });

    let last: Awaited<ReturnType<typeof produceNextBall>> | null = null;
    for (let i = 0; i < 10; i += 1) {
      last = await produceNextBall('demo', { planner: allWickets });
      const outcome =
        i === 9
          ? await publishBallResult(bus, last, { ai, viewers: 1, logger: (message) => logs.push(message) })
          : await publishBallResult(bus, last, { ai: noneAi, viewers: 0, logger: silent });
      await outcome.pending;
    }
    const info = last!.inningsEnded!;

    const stored = await getPool().query<{ source: string }>(
      'SELECT source FROM innings_summaries WHERE cycle_id = $1 AND innings = 1',
      [info.cycleId],
    );
    expect(stored.rows[0]!.source).toBe('template');
    expect(events.filter((event) => event.type === 'summary')).toHaveLength(1);
    expect(logs.some((line) => line.includes('innings summary generation failed'))).toBe(true);
  });

  it('simulator switches LLM/template commentary per ball from the connected-fan count', async () => {
    const bus = new MemoryEventBus();
    await bus.start();
    const ballEvents: Array<Extract<RealtimeEvent, { type: 'ball' }>> = [];
    const commentaryEvents: Array<Extract<RealtimeEvent, { type: 'commentary' }>> = [];
    bus.subscribe((event) => {
      if (event.type === 'ball') ballEvents.push(event);
      if (event.type === 'commentary') commentaryEvents.push(event);
    });

    let aiCalls = 0;
    const ai: AiClient = {
      kind: 'groq',
      available: true,
      async complete(request) {
        aiCalls += 1;
        return validCommentary(request);
      },
    };
    let viewers = 1;
    const directPool = new pg.Pool({
      connectionString: env.DATABASE_URL_DIRECT ?? env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 5_000,
    });
    directPool.on('error', () => undefined);

    const simulator = new Simulator({
      bus,
      matchId: 'demo',
      enabled: true,
      intervalMs: 120,
      leaderRetryMs: 25,
      directPool,
      ai,
      viewers: () => viewers,
      logger: { info: silent, warn: silent, error: silent },
    });
    try {
      await simulator.start();
      await waitUntil(() => commentaryEvents.length >= 2, 'two AI-upgraded balls', 5000);
      expect(ballEvents.every((event) => event.ball.commentarySource === 'template')).toBe(true);
      expect(aiCalls).toBeGreaterThanOrEqual(2);

      viewers = 0;
      // Wait for two balls after the switch so any in-flight AI upgrade started before it is flushed.
      const ballsBeforeSwitch = ballEvents.length;
      await waitUntil(() => ballEvents.length >= ballsBeforeSwitch + 2, 'two balls after viewers leave', 5000);
      const callsAfterNoViewers = aiCalls;
      const commentaryAfterNoViewers = commentaryEvents.length;
      const ballsAfterNoViewers = ballEvents.length;
      await waitUntil(() => ballEvents.length >= ballsAfterNoViewers + 2, 'more template balls', 5000);
      expect(aiCalls).toBe(callsAfterNoViewers);
      expect(commentaryEvents.length).toBe(commentaryAfterNoViewers);
      expect(ballEvents.every((event) => event.ball.commentarySource === 'template')).toBe(true);
    } finally {
      await simulator.stop().catch(() => undefined);
      await directPool.end().catch(() => undefined);
    }
  });
});
