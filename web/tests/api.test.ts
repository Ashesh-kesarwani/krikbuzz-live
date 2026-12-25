import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, buildWsUrl, errorMessage } from '../src/lib/api';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api client', () => {
  it('sends JSON requests with bearer auth and parses success payloads', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return jsonResponse({ token: 'tok', user: { id: 'u1', email: 'a@b.c', name: 'A', role: 'fan' } });
      }
      if (url.includes('/predictions')) {
        return jsonResponse({ prediction: { id: 1, points: null } }, 201);
      }
      if (url.includes('/leaderboard')) {
        return jsonResponse({ scope: 'cycle', cycleId: 1, leaderboard: [] });
      }
      if (url.endsWith('/ask')) {
        return jsonResponse({ answer: 'ok', queryType: 'score', supported: true, source: 'rules', proof: { summary: 's', balls: [] } });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const auth = await api.login({ email: 'fan@example.com', password: 'password123' });
    expect(auth.token).toBe('tok');
    const loginCall = fetchMock.mock.calls[0]!;
    expect(String(loginCall[0])).toBe('/api/auth/login');
    expect(loginCall[1]?.method).toBe('POST');
    const loginHeaders = loginCall[1]?.headers as Record<string, string>;
    expect(loginHeaders['Content-Type']).toBe('application/json');
    expect(loginHeaders.Authorization).toBeUndefined();
    expect(JSON.parse(String(loginCall[1]?.body))).toEqual({ email: 'fan@example.com', password: 'password123' });

    await api.createPrediction('demo', { innings: 1, over: 2, bucket: '6-10' }, 'secret-token');
    const predCall = fetchMock.mock.calls[1]!;
    expect(String(predCall[0])).toBe('/api/matches/demo/predictions');
    expect((predCall[1]?.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(String(predCall[1]?.body))).toEqual({ innings: 1, over: 2, bucket: '6-10' });

    await api.getLeaderboard('demo', 'cycle');
    await api.getLeaderboard('demo', 'all');
    expect(String(fetchMock.mock.calls[2]![0])).toBe('/api/matches/demo/leaderboard?cycle=current');
    expect(String(fetchMock.mock.calls[3]![0])).toBe('/api/matches/demo/leaderboard');

    await api.ask('demo', "What's the score?");
    expect(JSON.parse(String(fetchMock.mock.calls[4]![1]?.body))).toEqual({ question: "What's the score?" });
  });

  it('turns error responses into ApiError with code, details and Retry-After', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/ask')) {
        return jsonResponse(
          { error: 'Too many Ask requests', code: 'RATE_LIMITED', details: { retryAfter: 12 } },
          429,
          { 'Retry-After': '12' },
        );
      }
      if (url.endsWith('/signup')) {
        return jsonResponse({ error: 'An account with this email already exists', code: 'EMAIL_TAKEN' }, 409);
      }
      return jsonResponse(
        {
          error: 'Invalid request',
          code: 'VALIDATION_ERROR',
          details: [{ path: 'email', message: 'Enter a valid email address' }],
        },
        400,
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.ask('demo', 'hi')).rejects.toMatchObject({
      name: 'ApiError',
      status: 429,
      code: 'RATE_LIMITED',
      retryAfterSeconds: 12,
      details: { retryAfter: 12 },
    });
    await expect(api.signup({ email: 'a@b.c', password: 'password123', name: 'A' })).rejects.toMatchObject({
      status: 409,
      code: 'EMAIL_TAKEN',
    });
    try {
      await api.login({ email: 'bad', password: 'x' });
      throw new Error('expected login to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.status).toBe(400);
      expect(apiError.details).toEqual([{ path: 'email', message: 'Enter a valid email address' }]);
    }
  });

  it('wraps network failures in a friendly ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(api.getMatch('demo')).rejects.toMatchObject({
      name: 'ApiError',
      status: 0,
      code: 'NETWORK_ERROR',
    });
    try {
      await api.getMatch('demo');
    } catch (error) {
      expect(errorMessage(error)).toMatch(/Network error/i);
    }
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('weird')).toBe('Something went wrong. Please try again.');
  });
});

describe('buildWsUrl', () => {
  it('builds /ws with matchId and a sanitized since value', () => {
    const url = new URL(buildWsUrl('demo', 12));
    expect(url.pathname).toBe('/ws');
    expect(url.searchParams.get('matchId')).toBe('demo');
    expect(url.searchParams.get('since')).toBe('12');
    expect(url.protocol).toMatch(/^ws/);

    const negative = new URL(buildWsUrl('demo', -5));
    expect(negative.searchParams.get('since')).toBe('0');

    const fractional = new URL(buildWsUrl('demo', 3.9));
    expect(fractional.searchParams.get('since')).toBe('3');
  });
});
