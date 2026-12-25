import type {
  Ball,
  Bucket,
  ChatMessage,
  CommentarySource,
  InningsSummary,
  LeaderboardEntry,
  MatchState,
} from '@krikbuzz/shared';

/** Reason attached to leaderboard updates after an over is settled. */
export interface LeaderboardReason {
  innings: 1 | 2;
  over: number;
  runs: number;
  bucket: Bucket;
  settled: number;
}

/**
 * Internal realtime events carried over Redis pub/sub and dispatched to local WS sessions.
 * Every match-scoped event carries matchId so any instance can route it without a DB lookup.
 */
export type RealtimeEvent =
  | { type: 'ball'; matchId: string; ball: Ball; state: MatchState; publishedAt: number }
  | { type: 'commentary'; matchId: string; seq: number; text: string; source: CommentarySource }
  | { type: 'chat'; matchId: string; message: ChatMessage }
  | {
      type: 'predictions_settled';
      matchId: string;
      cycleId: number;
      innings: 1 | 2;
      over: number;
      runs: number;
      bucket: Bucket;
      settled: number;
    }
  | {
      type: 'leaderboard';
      matchId: string;
      scope: 'all' | 'cycle';
      cycleId: number;
      leaderboard: LeaderboardEntry[];
      reason?: LeaderboardReason;
    }
  | { type: 'summary'; matchId: string; summary: InningsSummary }
  /** Instance-local presence heartbeat used to aggregate connected fans across the cluster. */
  | { type: 'presence'; instanceId: string; connectedFans: number; at: number };

export type MatchScopedEvent = Exclude<RealtimeEvent, { type: 'presence' }>;

export function isPresenceEvent(event: RealtimeEvent): event is Extract<RealtimeEvent, { type: 'presence' }> {
  return event.type === 'presence';
}
