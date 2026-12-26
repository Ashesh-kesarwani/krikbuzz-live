import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WsServerEvent } from '@krikbuzz/shared';
import { App } from '../src/App';
import { FakeWebSocket, jsonResponse, makeBall, makeLeaderboard, makeMatch, makeState } from './fixtures';

function mockLiveApi() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/matches/demo') return jsonResponse({ match: makeMatch() });
    if (url.startsWith('/api/matches/demo/chat')) return jsonResponse({ messages: [] });
    if (url.startsWith('/api/matches/demo/leaderboard')) {
      const scope = url.includes('cycle=current') ? 'cycle' : 'all';
      return jsonResponse({ scope, cycleId: 1, leaderboard: makeLeaderboard() });
    }
    if (url.startsWith('/api/matches/demo/balls')) return jsonResponse({ balls: [] });
    if (url === '/api/push/key') return jsonResponse({ enabled: false, publicKey: null });
    return jsonResponse({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function ballEvent(seq: number, runs: number): WsServerEvent {
  const state = makeState({
    runs,
    wickets: 1,
    legalBalls: seq,
    overs: `2.${seq - 12}`,
    runRate: Math.round((runs / seq) * 600) / 100,
    lastBall: makeBall(seq),
    thisOver: [makeBall(seq)],
    updatedAt: `2026-01-01T00:00:${seq}.000Z`,
  });
  return {
    ...makeBall(seq),
    type: 'ball',
    replay: false,
    publishedAt: Date.now(),
    state,
  };
}

async function renderLiveApp() {
  window.localStorage.clear();
  window.localStorage.setItem('krikbuzz:welcome-seen:v1', '1');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  FakeWebSocket.reset();
  mockLiveApi();

  render(<App />);
  await screen.findByRole('heading', { name: 'Mumbai Mastiffs vs Chennai Chargers' });

  const socket = FakeWebSocket.latest();
  act(() => {
    socket.open();
    socket.emit({ type: 'resumed', missed: 0, lastSeq: 12, state: makeState() });
  });
  return socket;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  FakeWebSocket.reset();
});

describe('live match centre integration', () => {
  it('lets guests read the live score without signing in and gates Ask behind sign-in', async () => {
    const user = userEvent.setup();
    await renderLiveApp();

    expect(screen.getByRole('region', { name: 'Live scorecard' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Ask screen' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to ask the match' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Ask a question about this match')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Sign in to ask' }));
    expect(await screen.findByRole('dialog', { name: 'Welcome back' })).toBeInTheDocument();
  });

  it('keeps password focus and typed text when live balls re-render the app', async () => {
    const user = userEvent.setup();
    const socket = await renderLiveApp();

    // Sign in form
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const dialog = await screen.findByRole('dialog', { name: 'Welcome back' });
    const password = within(dialog).getByLabelText('Password') as HTMLInputElement;
    await user.click(password);
    await user.type(password, 'secret123');
    expect(password).toHaveFocus();
    expect(password).toHaveValue('secret123');

    act(() => {
      socket.emit(ballEvent(13, 21));
    });
    await waitFor(() => expect(document.title).toContain('21/1'));
    expect(password).toHaveFocus();
    expect(password).toHaveValue('secret123');

    // Sign up form: switch mode and repeat with another live ball
    await user.click(within(dialog).getByRole('button', { name: 'Sign up' }));
    await screen.findByRole('dialog', { name: 'Create your fan account' });
    await user.click(password);
    await user.clear(password);
    await user.type(password, 'another8pass');
    expect(password).toHaveFocus();
    expect(password).toHaveValue('another8pass');

    act(() => {
      socket.emit(ballEvent(14, 22));
    });
    await waitFor(() => expect(document.title).toContain('22/1'));
    expect(password).toHaveFocus();
    expect(password).toHaveValue('another8pass');
  });
});
