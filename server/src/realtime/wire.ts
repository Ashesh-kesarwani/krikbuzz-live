import type { Ball, WsBallEvent, WsServerEvent } from '@krikbuzz/shared';
import type { MatchScopedEvent } from './events';

/** Convert an internal realtime event into the public WebSocket message shape. */
export function toWireEvent(event: MatchScopedEvent): WsServerEvent | null {
  switch (event.type) {
    case 'ball':
      return {
        ...event.ball,
        type: 'ball',
        replay: false,
        publishedAt: event.publishedAt,
        state: event.state,
      };
    case 'commentary':
      return { type: 'commentary', seq: event.seq, text: event.text, source: event.source };
    case 'chat':
      return { type: 'chat', message: event.message };
    case 'predictions_settled':
      return {
        type: 'predictions_settled',
        cycleId: event.cycleId,
        innings: event.innings,
        over: event.over,
        runs: event.runs,
        bucket: event.bucket,
        settled: event.settled,
      };
    case 'leaderboard':
      return {
        type: 'leaderboard',
        scope: event.scope,
        cycleId: event.cycleId,
        leaderboard: event.leaderboard,
        ...(event.reason ? { reason: event.reason } : {}),
      };
    case 'summary':
      return { type: 'summary', ...event.summary };
    default:
      return null;
  }
}

/** Wire shape for a replayed historical ball: flattened, flagged replay, no stale match state. */
export function replayBallToWire(ball: Ball): WsBallEvent {
  const publishedAt = Date.parse(ball.createdAt);
  return {
    ...ball,
    type: 'ball',
    replay: true,
    publishedAt: Number.isFinite(publishedAt) ? publishedAt : Date.now(),
  };
}
