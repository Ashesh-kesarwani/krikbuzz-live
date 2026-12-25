import type { Ball, MatchState, TeamSide } from '@krikbuzz/shared';
import type { RealtimeEvent } from '../../src/realtime/events';

const MUM: TeamSide = { id: 'mum', name: 'Mumbai Mastiffs', short: 'MUM' };
const CHE: TeamSide = { id: 'che', name: 'Chennai Chargers', short: 'CHE' };

export function makeBall(seq: number, overrides: Partial<Ball> = {}): Ball {
  return {
    seq,
    matchId: 'demo',
    cycleId: 1,
    cycleNumber: 1,
    innings: 1,
    over: 1,
    ballInOver: 1,
    legal: true,
    batter: 'Arjun Rane',
    nonStriker: 'Kabir Mehta',
    bowler: 'Praveen Selvam',
    runsBat: 0,
    extraRuns: 0,
    totalRuns: 0,
    extraType: null,
    wicket: false,
    wicketType: null,
    dismissedBatter: null,
    commentary: 'Dot ball.',
    commentarySource: 'template',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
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
    battingTeam: MUM,
    bowlingTeam: CHE,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    extras: 0,
    target: null,
    requiredRuns: null,
    requiredBalls: null,
    requiredRunRate: null,
    striker: 'Arjun Rane',
    nonStriker: 'Kabir Mehta',
    bowler: 'Praveen Selvam',
    oversPerInnings: 20,
    thisOver: [],
    lastBall: null,
    nextPrediction: { innings: 1, over: 1 },
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
    ...overrides,
  };
}

export function makeBallEvent(
  ball: Ball,
  options: { state?: MatchState; publishedAt?: number; matchId?: string } = {},
): Extract<RealtimeEvent, { type: 'ball' }> {
  return {
    type: 'ball',
    matchId: options.matchId ?? ball.matchId,
    ball,
    state: options.state ?? makeState({ runs: ball.totalRuns, legalBalls: ball.legal ? ball.ballInOver : 0 }),
    publishedAt: options.publishedAt ?? 1_700_000_000_000 + ball.seq,
  };
}
