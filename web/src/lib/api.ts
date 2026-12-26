import type {
  AskResponse,
  Ball,
  Bucket,
  ChatMessage,
  LeaderboardEntry,
  MatchListItem,
  Prediction,
  PublicUser,
} from '@krikbuzz/shared';

/** Base URL for REST calls (empty in dev so Vite's proxy handles /api). */
export const API_BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

export interface ApiErrorInit {
  status: number;
  code: string;
  details?: unknown;
  retryAfterSeconds?: number;
}

/** Uniform error for non-2xx responses and network failures. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;

  constructor(message: string, init: ApiErrorInit) {
    super(message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const numeric = Number(header);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('Network error — please check your connection and try again.', {
      status: 0,
      code: 'NETWORK_ERROR',
    });
  }

  let payload: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const body = (payload ?? {}) as { error?: unknown; code?: unknown; details?: unknown };
    const message = typeof body.error === 'string' && body.error ? body.error : `Request failed (${response.status})`;
    const code = typeof body.code === 'string' && body.code ? body.code : 'HTTP_ERROR';
    const detailsRetry =
      body.details && typeof body.details === 'object' && 'retryAfter' in body.details
        ? Number((body.details as { retryAfter?: unknown }).retryAfter)
        : undefined;
    const retryAfterSeconds =
      parseRetryAfter(response.headers.get('Retry-After')) ??
      (Number.isFinite(detailsRetry) ? detailsRetry : undefined);
    throw new ApiError(message, {
      status: response.status,
      code,
      details: body.details,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }

  if (payload === null) {
    throw new ApiError('The server returned an unexpected response.', { status: response.status, code: 'BAD_RESPONSE' });
  }
  return payload as T;
}

export interface AuthResponseBody {
  token: string;
  user: PublicUser;
}

export interface LeaderboardResponse {
  scope: 'all' | 'cycle';
  cycleId: number;
  leaderboard: LeaderboardEntry[];
}

export interface MyPredictionsResponse {
  cycleId: number;
  predictions: Prediction[];
}

export interface MatchResponse {
  match: MatchListItem;
}

export interface MatchesResponse {
  matches: MatchListItem[];
}

export interface BallsResponse {
  balls: Ball[];
}

export interface ChatListResponse {
  messages: ChatMessage[];
}

export interface ChatSendResponse {
  message: ChatMessage;
}

export interface PredictionResponse {
  prediction: Prediction;
}

export interface PushKeyResponse {
  enabled: boolean;
  publicKey: string | null;
}

export interface PushSubscribeResponse {
  subscribed: boolean;
  endpoint?: string;
}

export interface PushUnsubscribeResponse {
  unsubscribed: boolean;
}

export const api = {
  signup(input: { email: string; password: string; name: string }): Promise<AuthResponseBody> {
    return request<AuthResponseBody>('/api/auth/signup', { method: 'POST', body: input });
  },
  login(input: { email: string; password: string }): Promise<AuthResponseBody> {
    return request<AuthResponseBody>('/api/auth/login', { method: 'POST', body: input });
  },
  me(token: string): Promise<{ user: PublicUser }> {
    return request<{ user: PublicUser }>('/api/auth/me', { token });
  },
  listMatches(): Promise<MatchesResponse> {
    return request<MatchesResponse>('/api/matches');
  },
  getMatch(matchId: string): Promise<MatchResponse> {
    return request<MatchResponse>(`/api/matches/${encodeURIComponent(matchId)}`);
  },
  getBalls(matchId: string, since = 0): Promise<BallsResponse> {
    return request<BallsResponse>(`/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`);
  },
  getChat(matchId: string, limit = 50): Promise<ChatListResponse> {
    return request<ChatListResponse>(`/api/matches/${encodeURIComponent(matchId)}/chat?limit=${limit}`);
  },
  sendChat(matchId: string, text: string, token: string): Promise<ChatSendResponse> {
    return request<ChatSendResponse>(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
      method: 'POST',
      token,
      body: { text },
    });
  },
  getLeaderboard(matchId: string, scope: 'all' | 'cycle'): Promise<LeaderboardResponse> {
    const query = scope === 'cycle' ? '?cycle=current' : '';
    return request<LeaderboardResponse>(`/api/matches/${encodeURIComponent(matchId)}/leaderboard${query}`);
  },
  getMyPredictions(matchId: string, token: string): Promise<MyPredictionsResponse> {
    return request<MyPredictionsResponse>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions/me?cycle=current`,
      { token },
    );
  },
  createPrediction(
    matchId: string,
    input: { innings: 1 | 2; over: number; bucket: Bucket },
    token: string,
  ): Promise<PredictionResponse> {
    return request<PredictionResponse>(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
      method: 'POST',
      token,
      body: input,
    });
  },
  ask(matchId: string, question: string): Promise<AskResponse> {
    return request<AskResponse>(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
      method: 'POST',
      body: { question },
    });
  },
  getPushKey(): Promise<PushKeyResponse> {
    return request<PushKeyResponse>('/api/push/key');
  },
  subscribePush(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    token: string,
  ): Promise<PushSubscribeResponse> {
    return request<PushSubscribeResponse>('/api/push/subscribe', {
      method: 'POST',
      token,
      body: { subscription },
    });
  },
  unsubscribePush(endpoint: string, token: string): Promise<PushUnsubscribeResponse> {
    return request<PushUnsubscribeResponse>('/api/push/subscribe', {
      method: 'DELETE',
      token,
      body: { endpoint },
    });
  },
};

/** WebSocket URL for the live match stream, respecting VITE_WS_URL and API base overrides. */
export function buildWsUrl(matchId: string, since: number): string {
  const explicit = (import.meta.env.VITE_WS_URL ?? '').replace(/\/+$/, '');
  let base: string;
  if (explicit) {
    base = explicit;
  } else if (API_BASE) {
    base = API_BASE.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  } else if (typeof window !== 'undefined') {
    base = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}`;
  } else {
    base = 'ws://localhost:4000';
  }
  const url = new URL(`${base}/ws`);
  url.searchParams.set('matchId', matchId);
  url.searchParams.set('since', String(Math.max(0, Math.floor(since))));
  return url.toString();
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong. Please try again.';
}
