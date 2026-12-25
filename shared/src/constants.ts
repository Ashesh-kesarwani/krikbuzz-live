/**
 * Shared constants used by both the API and the web app.
 * Single source of truth for rules that must never drift between client and server.
 */

export const DEMO_MATCH_ID = 'demo';
export const DEMO_MATCH_TITLE = 'Mumbai Mastiffs vs Chennai Chargers';
export const DEMO_MATCH_VENUE = 'Krikbuzz Arena, Mumbai';

/** Full T20: two innings of 20 overs. */
export const T20_OVERS = 20;
export const BALLS_PER_OVER = 6;
export const MAX_WICKETS = 10;
export const INNINGS_COUNT = 2;
export const MAX_BALLS_PER_BOWLER = 4;

/** Demo cadence: one ball every 2.5s (must stay inside 2.5–3s). */
export const DEMO_BALL_INTERVAL_MS = 2500;
export const MIN_DEMO_BALL_INTERVAL_MS = 2500;
export const MAX_DEMO_BALL_INTERVAL_MS = 3000;

export const BUCKETS = ['0-5', '6-10', '11+'] as const;

/** Points for a prediction: exact bucket = 10, adjacent bucket = 3, else 0. */
export const POINTS_EXACT = 10;
export const POINTS_ADJACENT = 3;
export const POINTS_MISS = 0;

export const CHAT_MAX_LENGTH = 280;
export const CHAT_RATE_LIMIT = 5;
export const CHAT_RATE_WINDOW_MS = 10_000;
export const ASK_MAX_LENGTH = 280;
export const ASK_MIN_LENGTH = 2;

export const WS_PATH = '/ws';
