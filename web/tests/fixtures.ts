import type {
  AskResponse,
  Ball,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchListItem,
  MatchState,
  PublicUser,
  WsServerEvent,
} from '@krikbuzz/shared';

export const FAN_USER: PublicUser = {
  id: 'user-1',
  email: 'fan@example.com',
  name: 'Demo Fan',
  role: 'fan',
};

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export function makeBall(seq: number, overrides: Partial<Ball> = {}): Ball {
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
    commentary: `Template commentary for ball ${seq}.`,
    commentarySource: 'template',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeState(overrides: Partial<MatchState> = {}): MatchState {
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

export function makeMatch(overrides: Partial<MatchListItem> = {}): MatchListItem {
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

export function makeChat(id: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    matchId: 'demo',
    userId: id === 2 ? 'user-2' : FAN_USER.id,
    name: id === 2 ? 'Rival Fan' : FAN_USER.name,
    text: `Chat message ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeSummary(overrides: Partial<InningsSummary> = {}): InningsSummary {
  return {
    cycleId: 1,
    cycleNumber: 1,
    innings: 1,
    summary: 'Mumbai Mastiffs posted 180/6 in 20.0 overs against Chennai Chargers.',
    highlights: [
      'Arjun Rane top-scored with 78 off 49 balls.',
      'Praveen Selvam led the bowling with 3/31.',
      'Powerplay: 54/2 in the first 6 overs.',
    ],
    source: 'template',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeLeaderboard(points = 30): LeaderboardEntry[] {
  return [
    { rank: 1, userId: 'user-2', name: 'Rival Fan', points, exactHits: 2, predictions: 3 },
    { rank: 2, userId: FAN_USER.id, name: FAN_USER.name, points: points - 10, exactHits: 1, predictions: 2 },
  ];
}

export const ASK_SCORE_RESPONSE: AskResponse = {
  answer:
    'Mumbai Mastiffs are 20/1 in 2.0 overs against Chennai Chargers, scoring at 10.00 an over with 108 balls left in the innings.',
  queryType: 'score',
  supported: true,
  source: 'rules',
  proof: {
    summary: 'Scorecard: Mumbai Mastiffs 20/1 in 2.0 overs (run rate 10.00). Proof shows the latest over.',
    balls: [
      {
        seq: 12,
        cycleId: 1,
        innings: 1,
        over: 2,
        ballInOver: 6,
        label: 'Over 2.6',
        legal: true,
        totalRuns: 1,
        batter: 'Arjun Rane',
        bowler: 'Praveen Selvam',
        wicket: false,
        text: 'Arjun Rane vs Praveen Selvam: 1 run',
      },
    ],
  },
};

/** Minimal browser WebSocket double for hook / App tests. */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  static reset(): void {
    FakeWebSocket.instances = [];
  }

  static latest(): FakeWebSocket {
    const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!socket) throw new Error('No FakeWebSocket was created');
    return socket;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  emit(event: WsServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }

  emitRaw(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  serverClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new Event('close') as CloseEvent);
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((item) => JSON.parse(item) as Record<string, unknown>);
  }
}
