export type Role = 'fan' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export type Bucket = '0-5' | '6-10' | '11+';

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketType = 'bowled' | 'caught' | 'lbw' | 'stumped';
export type CommentarySource = 'ai' | 'template';

export type TeamId = 'mum' | 'che';

export interface TeamInfo {
  id: TeamId;
  name: string;
  short: string;
  /** Batting order, 11 players. */
  players: readonly string[];
  /** Five bowling options (all included in players). */
  bowlers: readonly string[];
}

export interface TeamSide {
  id: TeamId;
  name: string;
  short: string;
}

/** A single delivery, flattened so REST, WS and proof views share one shape. */
export interface Ball {
  seq: number;
  matchId: string;
  cycleId: number;
  cycleNumber: number;
  innings: 1 | 2;
  /** 1-based over number within the innings (1..20). */
  over: number;
  /** Slot in the over (1..6). Illegal deliveries reuse the upcoming legal-ball slot. */
  ballInOver: number;
  legal: boolean;
  batter: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extraRuns: number;
  totalRuns: number;
  extraType: ExtraType | null;
  wicket: boolean;
  wicketType: WicketType | null;
  dismissedBatter: string | null;
  commentary: string | null;
  commentarySource: CommentarySource | null;
  createdAt: string;
}

export interface InningsSummary {
  cycleId: number;
  cycleNumber?: number;
  innings: 1 | 2;
  summary: string;
  highlights: string[];
  source: CommentarySource;
  createdAt: string;
  updatedAt: string;
}

export interface PredictionTarget {
  innings: 1 | 2;
  over: number;
}

export interface MatchState {
  matchId: string;
  cycleId: number;
  cycleNumber: number;
  status: 'live';
  innings: 1 | 2;
  battingTeam: TeamSide;
  bowlingTeam: TeamSide;
  runs: number;
  wickets: number;
  legalBalls: number;
  /** Cricket notation: e.g. "14.3" = 14 overs and 3 legal balls. */
  overs: string;
  runRate: number;
  extras: number;
  target: number | null;
  requiredRuns: number | null;
  requiredBalls: number | null;
  requiredRunRate: number | null;
  striker: string;
  nonStriker: string;
  bowler: string;
  oversPerInnings: number;
  thisOver: Ball[];
  lastBall: Ball | null;
  nextPrediction: PredictionTarget | null;
  updatedAt: string;
}

export interface MatchListItem {
  id: string;
  title: string;
  venue: string;
  teams: { a: TeamSide; b: TeamSide };
  oversPerInnings: number;
  state: MatchState;
  summaries: InningsSummary[];
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exactHits: number;
  predictions: number;
}

export interface Prediction {
  id: number;
  matchId: string;
  cycleId: number;
  innings: 1 | 2;
  over: number;
  bucket: Bucket;
  points: number | null;
  createdAt: string;
}

export interface ChatMessage {
  id: number;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export interface ProofBall {
  seq: number;
  cycleId: number;
  innings: 1 | 2;
  over: number;
  ballInOver: number;
  label: string;
  legal: boolean;
  totalRuns: number;
  batter: string;
  bowler: string;
  wicket: boolean;
  text: string;
}

export interface AskProof {
  summary: string;
  balls: ProofBall[];
}

export interface AskResponse {
  answer: string;
  queryType: string;
  supported: boolean;
  source: 'ai' | 'template' | 'rules';
  proof: AskProof;
}

/**
 * Ball events are flattened onto the wire. Live balls carry the latest match state;
 * replay balls are history and the authoritative state follows in a `resumed` event.
 */
export type WsBallEvent = Ball &
  (
    | { type: 'ball'; replay?: false; publishedAt: number; state: MatchState }
    | { type: 'ball'; replay: true; publishedAt?: number; state?: undefined }
  );

/** Events pushed from the server over /ws. */
export type WsServerEvent =
  | WsBallEvent
  | { type: 'resumed'; missed: number; lastSeq: number; state: MatchState }
  | { type: 'commentary'; seq: number; text: string; source: CommentarySource }
  | { type: 'chat'; message: ChatMessage }
  | {
      type: 'leaderboard';
      scope: 'all' | 'cycle';
      cycleId: number;
      leaderboard: LeaderboardEntry[];
      reason?: { innings: 1 | 2; over: number; runs: number; bucket: Bucket; settled: number };
    }
  | {
      type: 'predictions_settled';
      cycleId: number;
      innings: 1 | 2;
      over: number;
      runs: number;
      bucket: Bucket;
      settled: number;
    }
  | ({ type: 'summary' } & InningsSummary)
  | { type: 'stats'; connectedFans: number; lastSeq: number; intervalMs: number }
  | { type: 'pong'; t: number; serverTime: number }
  | { type: 'error'; code: string; message: string };

/** Messages the browser may send over /ws. */
export type WsClientEvent =
  | { type: 'ping'; t: number }
  | { type: 'subscribe_stats' }
  | { type: 'unsubscribe_stats' };
