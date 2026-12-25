import { describe, expect, it } from 'vitest';
import type {
  Ball,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchListItem,
  MatchState,
  WsServerEvent,
} from '@krikbuzz/shared';
import { createInitialLiveState, liveReducer, MAX_BALLS, type LiveState } from '../src/lib/liveState';
import type { OfflineSnapshot } from '../src/lib/storage';

function makeBall(seq: number, overrides: Partial<Ball> = {}): Ball {
  return {
    seq,
    matchId: 'demo',
    cycleId: 1,
    cycleNumber: 1,
    innings: 1,
    over: Math.floor((seq - 1) / 6) + 1,
    ballInOver: ((seq - 1) % 6) + 1,
    legal: true,
    batter: 'Arjun Rane',
    nonStriker: 'Kabir Mehta',
    bowler: 'Praveen Selvam',
    runsBat: 1,
    extraRuns: 0,
    totalRuns: 1,
    extraType: null,
    wicket: false,
    wicketType: null,
    dismissedBatter: null,
    commentary: `Template line ${seq}.`,
    commentarySource: 'template',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<MatchState> = {}): MatchState {
  return {
    matchId: 'demo',
    cycleId: 1,
    cycleNumber: 1,
    status: 'live',
    innings: 1,
    battingTeam: { id: 'mum', name: 'Mumbai Mastiffs', short: 'MUM' },
    bowlingTeam: { id: 'che', name: 'Chennai Chargers', short: 'CHE' },
    runs: 20,
    wickets: 1,
    legalBalls: 12,
    overs: '2.0',
    runRate: 10,
    extras: 0,
    target: null,
    requiredRuns: null,
    requiredBalls: null,
    requiredRunRate: null,
    striker: 'Arjun Rane',
    nonStriker: 'Kabir Mehta',
    bowler: 'Praveen Selvam',
    oversPerInnings: 20,
    thisOver: [makeBall(12)],
    lastBall: makeBall(12),
    nextPrediction: { innings: 1, over: 3 },
    updatedAt: '2026-01-01T00:00:12.000Z',
    ...overrides,
  };
}

function makeSummary(overrides: Partial<InningsSummary> = {}): InningsSummary {
  return {
    cycleId: 1,
    cycleNumber: 1,
    innings: 1,
    summary: 'Mumbai Mastiffs posted 180/6.',
    highlights: ['Highlight one', 'Highlight two', 'Highlight three'],
    source: 'template',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMatch(overrides: Partial<MatchListItem> = {}): MatchListItem {
  const state = makeState();
  return {
    id: 'demo',
    title: 'Mumbai Mastiffs vs Chennai Chargers',
    venue: 'Krikbuzz Arena, Mumbai',
    teams: { a: state.battingTeam, b: state.bowlingTeam },
    oversPerInnings: 20,
    state,
    summaries: [],
    ...overrides,
  };
}

function makeChat(id: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    matchId: 'demo',
    userId: 'u1',
    name: 'Demo Fan',
    text: `Message ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeLeaderboard(points: number): LeaderboardEntry[] {
  return [
    { rank: 1, userId: 'u1', name: 'Demo Fan', points, exactHits: 1, predictions: 2 },
    { rank: 2, userId: 'u2', name: 'Rival', points: points - 5, exactHits: 0, predictions: 1 },
  ];
}

function liveBallEvent(seq: number, state: MatchState = makeState(), overrides: Partial<Ball> = {}): WsServerEvent {
  return {
    ...makeBall(seq, overrides),
    type: 'ball',
    replay: false,
    publishedAt: 1_700_000_000_000,
    state,
  };
}

function replayBallEvent(seq: number, overrides: Partial<Ball> = {}): WsServerEvent {
  return { ...makeBall(seq, overrides), type: 'ball', replay: true, publishedAt: 1_700_000_000_000 };
}

function apply(state: LiveState, ...events: WsServerEvent[]): LiveState {
  return events.reduce((current, event) => liveReducer(current, { type: 'ws', event }), state);
}

describe('liveReducer bootstrap, hydrate and dedupe', () => {
  it('hydrates from REST and keeps a newer realtime state when a slower REST response arrives', () => {
    const state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    expect(state.hydrated).toBe(true);
    expect(state.live?.runs).toBe(20);
    expect(state.status).toBe('connecting');

    const newer = makeState({ runs: 24, updatedAt: '2026-01-01T00:00:15.000Z' });
    const afterBall = liveReducer(state, { type: 'ws', event: liveBallEvent(13, newer) });
    expect(afterBall.live?.runs).toBe(24);

    const staleHydrate = liveReducer(afterBall, {
      type: 'hydrate',
      match: makeMatch({ state: makeState({ runs: 20, updatedAt: '2026-01-01T00:00:10.000Z' }) }),
    });
    expect(staleHydrate.live?.runs).toBe(24);
    expect(staleHydrate.balls).toHaveLength(1);
  });

  it('appends balls in seq order, ignores duplicates, updates lastSeq and caps history', () => {
    let state = createInitialLiveState();
    state = apply(state, replayBallEvent(2), replayBallEvent(1), replayBallEvent(2));
    expect(state.balls.map((ball) => ball.seq)).toEqual([1, 2]);
    expect(state.lastSeq).toBe(2);

    state = liveReducer(state, {
      type: 'ws',
      event: liveBallEvent(3, makeState({ runs: 21, updatedAt: '2026-01-01T00:00:13.000Z' })),
    });
    expect(state.balls.map((ball) => ball.seq)).toEqual([1, 2, 3]);
    expect(state.live?.runs).toBe(21);
    expect(state.lastSeq).toBe(3);
    expect(state.lastBallAt).not.toBeNull();

    // A duplicate seq does not create a second entry or reset lastSeq.
    state = apply(state, replayBallEvent(3, { commentary: 'duplicate' }));
    expect(state.balls).toHaveLength(3);
    expect(state.balls[2]!.commentary).toBe('Template line 3.');

    // Bounded memory: push MAX_BALLS + 5 live balls and keep the newest ones in order.
    let bounded = createInitialLiveState();
    for (let seq = 1; seq <= MAX_BALLS + 5; seq += 1) {
      bounded = apply(bounded, liveBallEvent(seq));
    }
    expect(bounded.balls).toHaveLength(MAX_BALLS);
    expect(bounded.balls[0]!.seq).toBe(6);
    expect(bounded.balls[bounded.balls.length - 1]!.seq).toBe(MAX_BALLS + 5);
    expect(bounded.lastSeq).toBe(MAX_BALLS + 5);
  });
});

describe('reconnect replay and "what you missed"', () => {
  it('buffers replayed balls on reconnect, builds the recap on resumed and then continues live', () => {
    let state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    state = apply(state, liveBallEvent(1));
    state = liveReducer(state, { type: 'socket_closed' });
    expect(state.status).toBe('reconnecting');

    // Socket opens again: replay starts. A new list of replay balls arrives with no live state.
    state = liveReducer(state, { type: 'socket_open', reconnect: true });
    expect(state.pendingReplay).toBe(true);
    state = apply(
      state,
      replayBallEvent(2, { runsBat: 4, totalRuns: 4 }),
      replayBallEvent(3, { wicket: true, wicketType: 'bowled', dismissedBatter: 'Arjun Rane', totalRuns: 0 }),
    );
    expect(state.balls.map((ball) => ball.seq)).toEqual([1, 2, 3]);
    expect(state.status).toBe('reconnecting');
    expect(state.recap).toBeNull();

    const resumedState = makeState({ runs: 24, wickets: 2, legalBalls: 14, updatedAt: '2026-01-01T00:00:20.000Z' });
    state = apply(state, { type: 'resumed', missed: 2, lastSeq: 3, state: resumedState });
    expect(state.status).toBe('live');
    expect(state.pendingReplay).toBe(false);
    expect(state.live).toEqual(resumedState);
    expect(state.recap).toEqual({ missed: 2, balls: [expect.objectContaining({ seq: 2 }), expect.objectContaining({ seq: 3 })] });

    // Live delivery after replay applies state and does not mutate the recap.
    const liveState = makeState({ runs: 25, updatedAt: '2026-01-01T00:00:22.000Z' });
    state = apply(state, liveBallEvent(4, liveState));
    expect(state.live?.runs).toBe(25);
    expect(state.balls).toHaveLength(4);
    expect(state.recap?.missed).toBe(2);

    // Dismissing clears the recap.
    state = liveReducer(state, { type: 'dismiss_recap' });
    expect(state.recap).toBeNull();
  });

  it('does not show a recap on first connect history replay, and clears stale recaps on a clean reconnect', () => {
    let state = createInitialLiveState();
    state = liveReducer(state, { type: 'socket_open', reconnect: false });
    state = apply(state, replayBallEvent(1), replayBallEvent(2));
    state = apply(state, { type: 'resumed', missed: 2, lastSeq: 2, state: makeState() });
    expect(state.recap).toBeNull();
    expect(state.status).toBe('live');

    // New reconnect with zero missed balls clears any previous banner and shows nothing.
    state = liveReducer(state, { type: 'socket_open', reconnect: true });
    state = apply(state, { type: 'resumed', missed: 0, lastSeq: 2, state: makeState() });
    expect(state.recap).toBeNull();
    expect(state.status).toBe('live');
  });

  it('caps the recap preview to the last six missed balls', () => {
    let state = createInitialLiveState();
    state = liveReducer(state, { type: 'socket_open', reconnect: true });
    for (let seq = 1; seq <= 9; seq += 1) state = apply(state, replayBallEvent(seq));
    state = apply(state, { type: 'resumed', missed: 9, lastSeq: 9, state: makeState() });
    expect(state.recap?.missed).toBe(9);
    expect(state.recap?.balls.map((ball) => ball.seq)).toEqual([4, 5, 6, 7, 8, 9]);
  });

  it('marks the connection offline on socket_closed(offline) and keeps current state for display', () => {
    let state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    state = apply(state, liveBallEvent(1));
    state = liveReducer(state, { type: 'socket_closed', offline: true });
    expect(state.status).toBe('offline');
    expect(state.live?.runs).toBe(20);
    expect(state.hydrated).toBe(true);
  });
});

describe('commentary, summaries, leaderboard and settlement events', () => {
  it('replaces template commentary in place in the feed and in the live state', () => {
    let state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    state = apply(state, liveBallEvent(13, makeState({ lastBall: makeBall(13), thisOver: [makeBall(13)] }), {}));
    expect(state.balls[0]!.commentarySource).toBe('template');

    state = apply(state, {
      type: 'commentary',
      seq: 13,
      text: 'Arjun Rane clips it through midwicket for a single.',
      source: 'ai',
    });
    expect(state.balls[0]).toMatchObject({
      commentary: 'Arjun Rane clips it through midwicket for a single.',
      commentarySource: 'ai',
    });
    expect(state.live?.lastBall?.commentarySource).toBe('ai');
    expect(state.live?.thisOver[0]?.commentarySource).toBe('ai');

    // Commentary for a delivery outside the window is safely ignored.
    state = apply(state, { type: 'commentary', seq: 999, text: 'stale', source: 'ai' });
    expect(state.balls).toHaveLength(1);
  });

  it('upserts summaries by cycle and innings, upgrading template to AI when the newer version arrives', () => {
    let state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    const template = makeSummary({ updatedAt: '2026-01-01T00:01:00.000Z' });
    state = apply(state, { type: 'summary', ...template });
    expect(state.summaries).toHaveLength(1);

    const ai = makeSummary({
      summary: 'Mumbai Mastiffs posted 180/6 with Arjun Rane striking 78.',
      highlights: ['AI one', 'AI two', 'AI three'],
      source: 'ai',
      updatedAt: '2026-01-01T00:01:02.000Z',
    });
    state = apply(state, { type: 'summary', ...ai });
    expect(state.summaries).toHaveLength(1);
    expect(state.summaries[0]).toMatchObject({ source: 'ai', summary: ai.summary, highlights: ai.highlights });

    // An older template snapshot arriving late never downgrades the AI version.
    state = apply(state, { type: 'summary', ...template });
    expect(state.summaries[0]!.source).toBe('ai');

    // A second innings summary adds a second entry and sorts by cycle/innings.
    const second = makeSummary({ innings: 2, summary: 'Chennai Chargers finished short.', updatedAt: '2026-01-01T00:30:00.000Z' });
    state = apply(state, { type: 'summary', ...second });
    expect(state.summaries.map((item) => item.innings)).toEqual([1, 2]);
  });

  it('tracks both leaderboard scopes and the latest settled over', () => {
    let state = createInitialLiveState();
    state = apply(state, { type: 'leaderboard', scope: 'all', cycleId: 1, leaderboard: makeLeaderboard(30) });
    state = apply(state, {
      type: 'leaderboard',
      scope: 'cycle',
      cycleId: 1,
      leaderboard: makeLeaderboard(10),
      reason: { innings: 1, over: 2, runs: 7, bucket: '6-10', settled: 1 },
    });
    expect(state.leaderboardAll?.leaderboard[0]!.points).toBe(30);
    expect(state.leaderboardCycle?.leaderboard[0]!.points).toBe(10);
    expect(state.leaderboardCycle?.scope).toBe('cycle');

    state = apply(state, {
      type: 'predictions_settled',
      cycleId: 1,
      innings: 1,
      over: 2,
      runs: 7,
      bucket: '6-10',
      settled: 1,
    });
    expect(state.settlement).toEqual({ cycleId: 1, innings: 1, over: 2, runs: 7, bucket: '6-10', settled: 1 });
  });
});

describe('chat, stats, latency and snapshots', () => {
  it('dedupes chat messages by id and keeps them in arrival order', () => {
    let state = createInitialLiveState();
    state = liveReducer(state, {
      type: 'chat_snapshot',
      messages: [makeChat(1), makeChat(2), makeChat(2)],
    });
    state = apply(state, { type: 'chat', message: makeChat(2) }, { type: 'chat', message: makeChat(3) });
    state = liveReducer(state, { type: 'chat_message', message: makeChat(3) });
    expect(state.chat.map((message) => message.id)).toEqual([1, 2, 3]);
  });

  it('tracks presence stats, lastSeq and ping/pong latency', () => {
    let state = createInitialLiveState();
    state = apply(state, { type: 'stats', connectedFans: 128, lastSeq: 42, intervalMs: 2500 });
    expect(state.connectedFans).toBe(128);
    expect(state.lastSeq).toBe(42);

    // Stats with a stale lastSeq never move the cursor backwards.
    state = apply(state, { type: 'stats', connectedFans: 130, lastSeq: 41, intervalMs: 2500 });
    expect(state.lastSeq).toBe(42);
    expect(state.connectedFans).toBe(130);

    const now = Date.now();
    state = apply(state, { type: 'pong', t: now - 35, serverTime: now });
    expect(state.latencyMs).toBeGreaterThanOrEqual(35);
    expect(state.latencyMs).toBeLessThan(5000);
  });

  it('widget errors are stored without dropping the live state', () => {
    let state = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    state = apply(state, { type: 'error', code: 'BAD_MESSAGE', message: 'Malformed JSON' });
    expect(state.wsError).toBe('Malformed JSON');
    expect(state.hydrated).toBe(true);
    state = liveReducer(state, { type: 'ws_error', message: null });
    expect(state.wsError).toBeNull();
    state = liveReducer(state, { type: 'error', message: 'REST failed' });
    expect(state.error).toBe('REST failed');
  });

  it('restores an offline snapshot when REST is unavailable and keeps existing live data over stale cache', () => {
    const cached: OfflineSnapshot = {
      savedAt: '2026-01-01T00:05:00.000Z',
      lastSeq: 14,
      match: makeMatch(),
      summaries: [makeSummary()],
      balls: [makeBall(14)],
      leaderboardAll: { scope: 'all', cycleId: 1, leaderboard: makeLeaderboard(30) },
      leaderboardCycle: null,
      chat: [makeChat(1)],
    };
    const offline = liveReducer(createInitialLiveState(), { type: 'offline_snapshot', snapshot: cached });
    expect(offline.status).toBe('offline');
    expect(offline.hydrated).toBe(true);
    expect(offline.savedAt).toBe(cached.savedAt);
    expect(offline.live?.runs).toBe(20);
    expect(offline.lastSeq).toBe(14);
    expect(offline.balls.map((ball) => ball.seq)).toEqual([14]);
    expect(offline.summaries).toHaveLength(1);
    expect(offline.chat).toHaveLength(1);
    expect(offline.leaderboardAll?.leaderboard[0]!.points).toBe(30);

    // Applying a stale snapshot over fresher live data never overwrites the scorecard.
    let fresh = liveReducer(createInitialLiveState(), { type: 'hydrate', match: makeMatch() });
    fresh = apply(fresh, liveBallEvent(1, makeState({ runs: 99, updatedAt: '2026-01-01T00:10:00.000Z' })));
    const afterStale = liveReducer(fresh, { type: 'offline_snapshot', snapshot: cached });
    expect(afterStale.live?.runs).toBe(99);
    expect(afterStale.status).toBe('offline');
    expect(afterStale.balls.map((ball) => ball.seq)).toEqual([1]);
  });
});
