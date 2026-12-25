import type {
  Ball,
  Bucket,
  ChatMessage,
  CommentarySource,
  InningsSummary,
  LeaderboardEntry,
  MatchListItem,
  MatchState,
  Prediction,
  WsServerEvent,
} from '@krikbuzz/shared';
import type { OfflineSnapshot } from './storage';

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface LeaderboardSnapshot {
  scope: 'all' | 'cycle';
  cycleId: number;
  leaderboard: LeaderboardEntry[];
}

export interface PredictionsSnapshot {
  cycleId: number;
  predictions: Prediction[];
}

export interface SettlementInfo {
  cycleId: number;
  innings: 1 | 2;
  over: number;
  runs: number;
  bucket: Bucket;
  settled: number;
}

export interface RecapState {
  missed: number;
  balls: Ball[];
}

/**
 * All realtime match state for one tab. Kept as a pure reducer so reconnect replay,
 * deduplication and "what you missed" can be unit-tested without a browser or socket.
 */
export interface LiveState {
  status: ConnectionStatus;
  hydrated: boolean;
  match: MatchListItem | null;
  live: MatchState | null;
  /** Recent deliveries in ascending seq order (bounded). */
  balls: Ball[];
  summaries: InningsSummary[];
  chat: ChatMessage[];
  leaderboardAll: LeaderboardSnapshot | null;
  leaderboardCycle: LeaderboardSnapshot | null;
  myPredictions: PredictionsSnapshot | null;
  settlement: SettlementInfo | null;
  connectedFans: number | null;
  latencyMs: number | null;
  lastSeq: number;
  lastBallAt: number | null;
  recap: RecapState | null;
  /** Internal buffer of replay balls received since a reconnect, used to build the recap. */
  recapBuffer: Ball[];
  pendingReplay: boolean;
  savedAt: string | null;
  error: string | null;
  wsError: string | null;
}

export type LiveAction =
  | { type: 'connection'; status: ConnectionStatus }
  | { type: 'socket_open'; reconnect: boolean }
  | { type: 'socket_closed'; offline?: boolean }
  | { type: 'hydrate'; match: MatchListItem }
  | { type: 'offline_snapshot'; snapshot: OfflineSnapshot }
  | { type: 'ws'; event: WsServerEvent }
  | { type: 'chat_snapshot'; messages: ChatMessage[] }
  | { type: 'chat_message'; message: ChatMessage }
  | { type: 'leaderboard_snapshot'; board: LeaderboardSnapshot }
  | { type: 'predictions_snapshot'; snapshot: PredictionsSnapshot }
  | { type: 'dismiss_recap' }
  | { type: 'error'; message: string | null }
  | { type: 'ws_error'; message: string | null };

export const MAX_BALLS = 120;
export const MAX_CHAT = 150;
const MAX_RECAP_BALLS = 12;
const MAX_RECAP_PREVIEW = 6;

export function createInitialLiveState(): LiveState {
  return {
    status: 'connecting',
    hydrated: false,
    match: null,
    live: null,
    balls: [],
    summaries: [],
    chat: [],
    leaderboardAll: null,
    leaderboardCycle: null,
    myPredictions: null,
    settlement: null,
    connectedFans: null,
    latencyMs: null,
    lastSeq: 0,
    lastBallAt: null,
    recap: null,
    recapBuffer: [],
    pendingReplay: false,
    savedAt: null,
    error: null,
    wsError: null,
  };
}

function mergeSummaries(existing: InningsSummary[], incoming: InningsSummary[]): InningsSummary[] {
  const byKey = new Map<string, InningsSummary>();
  for (const item of existing) byKey.set(`${item.cycleId}:${item.innings}`, item);
  for (const item of incoming) {
    const key = `${item.cycleId}:${item.innings}`;
    const previous = byKey.get(key);
    // Keep the newer version when two sources disagree (template vs AI upgrade).
    if (!previous || item.updatedAt >= previous.updatedAt) byKey.set(key, item);
  }
  return Array.from(byKey.values()).sort((a, b) => a.cycleId - b.cycleId || a.innings - b.innings);
}

function appendBall(balls: Ball[], ball: Ball): Ball[] {
  if (balls.some((item) => item.seq === ball.seq)) return balls;
  const last = balls[balls.length - 1];
  const next = !last || ball.seq > last.seq ? [...balls, ball] : [...balls, ball].sort((a, b) => a.seq - b.seq);
  return next.length > MAX_BALLS ? next.slice(next.length - MAX_BALLS) : next;
}

function appendChat(messages: ChatMessage[], message: ChatMessage): ChatMessage[] {
  if (messages.some((item) => item.id === message.id)) return messages;
  const next = [...messages, message];
  return next.length > MAX_CHAT ? next.slice(next.length - MAX_CHAT) : next;
}

function withCommentary(ball: Ball, seq: number, text: string, source: CommentarySource): Ball {
  return ball.seq === seq ? { ...ball, commentary: text, commentarySource: source } : ball;
}

function applyCommentaryToLive(
  live: MatchState | null,
  seq: number,
  text: string,
  source: CommentarySource,
): MatchState | null {
  if (!live) return live;
  const touchesLast = live.lastBall?.seq === seq;
  const touchesOver = live.thisOver.some((ball) => ball.seq === seq);
  if (!touchesLast && !touchesOver) return live;
  return {
    ...live,
    lastBall: live.lastBall ? withCommentary(live.lastBall, seq, text, source) : live.lastBall,
    thisOver: live.thisOver.map((ball) => withCommentary(ball, seq, text, source)),
  };
}

function ballFromEvent(event: Extract<WsServerEvent, { type: 'ball' }>): Ball {
  return {
    seq: event.seq,
    matchId: event.matchId,
    cycleId: event.cycleId,
    cycleNumber: event.cycleNumber,
    innings: event.innings,
    over: event.over,
    ballInOver: event.ballInOver,
    legal: event.legal,
    batter: event.batter,
    nonStriker: event.nonStriker,
    bowler: event.bowler,
    runsBat: event.runsBat,
    extraRuns: event.extraRuns,
    totalRuns: event.totalRuns,
    extraType: event.extraType,
    wicket: event.wicket,
    wicketType: event.wicketType,
    dismissedBatter: event.dismissedBatter,
    commentary: event.commentary,
    commentarySource: event.commentarySource,
    createdAt: event.createdAt,
  };
}

function reduceWs(state: LiveState, event: WsServerEvent): LiveState {
  switch (event.type) {
    case 'ball': {
      const ball = ballFromEvent(event);
      const balls = appendBall(state.balls, ball);
      const lastSeq = Math.max(state.lastSeq, ball.seq);
      if (event.replay === true) {
        const recapBuffer = state.pendingReplay
          ? [...state.recapBuffer, ball].slice(-MAX_RECAP_BALLS)
          : state.recapBuffer;
        return { ...state, balls, lastSeq, recapBuffer };
      }
      const nextLive = event.state ?? state.live;
      return {
        ...state,
        balls,
        lastSeq,
        live: nextLive,
        lastBallAt: Date.now(),
        recapBuffer: state.pendingReplay ? [...state.recapBuffer, ball].slice(-MAX_RECAP_BALLS) : state.recapBuffer,
      };
    }
    case 'resumed': {
      const missedRecap: RecapState | null =
        state.pendingReplay && event.missed > 0
          ? { missed: event.missed, balls: state.recapBuffer.slice(-MAX_RECAP_PREVIEW) }
          : null;
      return {
        ...state,
        live: event.state,
        lastSeq: Math.max(state.lastSeq, event.lastSeq),
        hydrated: true,
        status: 'live',
        recap: missedRecap,
        recapBuffer: [],
        pendingReplay: false,
        wsError: null,
      };
    }
    case 'commentary': {
      return {
        ...state,
        balls: state.balls.map((ball) => withCommentary(ball, event.seq, event.text, event.source)),
        live: applyCommentaryToLive(state.live, event.seq, event.text, event.source),
      };
    }
    case 'summary': {
      const incoming: InningsSummary = {
        cycleId: event.cycleId,
        cycleNumber: event.cycleNumber,
        innings: event.innings,
        summary: event.summary,
        highlights: event.highlights,
        source: event.source,
        createdAt: event.createdAt,
        updatedAt: event.updatedAt,
      };
      return { ...state, summaries: mergeSummaries(state.summaries, [incoming]) };
    }
    case 'chat':
      return { ...state, chat: appendChat(state.chat, event.message) };
    case 'leaderboard': {
      const board: LeaderboardSnapshot = {
        scope: event.scope,
        cycleId: event.cycleId,
        leaderboard: event.leaderboard,
      };
      return event.scope === 'all'
        ? { ...state, leaderboardAll: board }
        : { ...state, leaderboardCycle: board };
    }
    case 'predictions_settled':
      return {
        ...state,
        settlement: {
          cycleId: event.cycleId,
          innings: event.innings,
          over: event.over,
          runs: event.runs,
          bucket: event.bucket,
          settled: event.settled,
        },
      };
    case 'stats':
      return {
        ...state,
        connectedFans: event.connectedFans,
        lastSeq: Math.max(state.lastSeq, event.lastSeq),
      };
    case 'pong':
      return { ...state, latencyMs: Math.max(0, Date.now() - event.t) };
    case 'error':
      return { ...state, wsError: event.message };
    default:
      return state;
  }
}

export function liveReducer(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case 'connection':
      return { ...state, status: action.status };
    case 'socket_open':
      return {
        ...state,
        pendingReplay: action.reconnect,
        recapBuffer: [],
        recap: action.reconnect ? null : state.recap,
        wsError: null,
      };
    case 'socket_closed':
      return {
        ...state,
        status: action.offline ? 'offline' : 'reconnecting',
        pendingReplay: false,
        recapBuffer: [],
      };
    case 'hydrate': {
      const incoming = action.match.state;
      const keepLive = state.live && state.live.updatedAt > incoming.updatedAt;
      return {
        ...state,
        hydrated: true,
        match: action.match,
        live: keepLive ? state.live : incoming,
        summaries: mergeSummaries(state.summaries, action.match.summaries),
        error: null,
      };
    }
    case 'offline_snapshot': {
      const snapshot = action.snapshot;
      const keepCurrent = state.live !== null;
      const match = state.match ?? snapshot.match;
      const live = state.live ?? snapshot.match?.state ?? null;
      return {
        ...state,
        status: 'offline',
        hydrated: Boolean(match && live),
        match,
        live,
        summaries: keepCurrent ? state.summaries : snapshot.summaries,
        balls: state.balls.length > 0 ? state.balls : snapshot.balls,
        leaderboardAll: state.leaderboardAll ?? snapshot.leaderboardAll ?? null,
        leaderboardCycle: state.leaderboardCycle ?? snapshot.leaderboardCycle ?? null,
        chat: state.chat.length > 0 ? state.chat : (snapshot.chat ?? []),
        lastSeq: Math.max(state.lastSeq, snapshot.lastSeq),
        savedAt: snapshot.savedAt,
        error: null,
      };
    }
    case 'ws':
      return reduceWs(state, action.event);
    case 'chat_snapshot': {
      let chat = state.chat;
      for (const message of action.messages) chat = appendChat(chat, message);
      return { ...state, chat };
    }
    case 'chat_message':
      return { ...state, chat: appendChat(state.chat, action.message) };
    case 'leaderboard_snapshot':
      return action.board.scope === 'all'
        ? { ...state, leaderboardAll: action.board }
        : { ...state, leaderboardCycle: action.board };
    case 'predictions_snapshot':
      return { ...state, myPredictions: action.snapshot };
    case 'dismiss_recap':
      return { ...state, recap: null };
    case 'error':
      return { ...state, error: action.message };
    case 'ws_error':
      return { ...state, wsError: action.message };
    default:
      return state;
  }
}
