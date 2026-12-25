import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prediction } from '@krikbuzz/shared';
import { AskPanel } from '../src/components/AskPanel';
import { ChatPanel } from '../src/components/ChatPanel';
import { LeaderboardPanel } from '../src/components/LeaderboardPanel';
import { PredictionPanel } from '../src/components/PredictionPanel';
import { SummaryCard } from '../src/components/SummaryCard';
import {
  ASK_SCORE_RESPONSE,
  FAN_USER,
  jsonResponse,
  makeChat,
  makeLeaderboard,
  makeState,
  makeSummary,
} from './fixtures';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const noop = () => undefined;
const silentAsync = async () => undefined;

function makePrediction(overrides: Partial<Prediction> = {}): Prediction {
  return {
    id: 1,
    matchId: 'demo',
    cycleId: 1,
    innings: 1,
    over: 3,
    bucket: '6-10',
    points: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('PredictionPanel', () => {
  it('prompts signed-out fans to sign in without calling the API', async () => {
    const user = userEvent.setup();
    const onRequireAuth = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <PredictionPanel
        live={makeState()}
        myPredictions={null}
        settlement={null}
        token={null}
        offline={false}
        onRequireAuth={onRequireAuth}
        onUnauthorized={noop}
        refreshPredictions={silentAsync}
      />,
    );

    expect(screen.getByText(/Next up: Innings 1 · Over 3/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^6–10 runs/i }));
    await user.click(screen.getByRole('button', { name: /Sign in to lock your pick/i }));
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits a signed-in pick and refreshes the predictions list', async () => {
    const user = userEvent.setup();
    const refreshPredictions = vi.fn(silentAsync);
    const fetchMock = vi.fn(async () => jsonResponse({ prediction: makePrediction({ id: 9, bucket: '11+', points: null }) }, 201));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <PredictionPanel
        live={makeState()}
        myPredictions={{ cycleId: 1, predictions: [] }}
        settlement={null}
        token="secret-token"
        offline={false}
        onRequireAuth={noop}
        onUnauthorized={noop}
        refreshPredictions={refreshPredictions}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^11\+ runs/i }));
    expect(screen.getByText(/10 pts exact · 3 pts if 6–10/)).toBeInTheDocument();
    const lockButton = screen.getByRole('button', { name: /Lock pick · 11\+ runs/i });
    await user.click(lockButton);

    await waitFor(() => expect(refreshPredictions).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('/api/matches/demo/predictions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(String(init.body))).toEqual({ innings: 1, over: 3, bucket: '11+' });
    // Selection resets after a successful submit.
    expect(screen.getByRole('button', { name: /Choose a range above/i })).toBeDisabled();
  });

  it('shows a locked existing pick, settlement points and disables duplicate attempts', () => {
    render(
      <PredictionPanel
        live={makeState()}
        myPredictions={{ cycleId: 1, predictions: [makePrediction({ points: 3 })] }}
        settlement={{ cycleId: 1, innings: 1, over: 3, runs: 7, bucket: '6-10', settled: 1 }}
        token="tok"
        offline={false}
        onRequireAuth={noop}
        onUnauthorized={noop}
        refreshPredictions={silentAsync}
      />,
    );

    expect(screen.getByText('Your locked pick')).toBeInTheDocument();
    expect(screen.getAllByText('+3 pts')[0]).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Lock pick/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Over 3 settled:/)).toBeInTheDocument();
    expect(screen.getByText(/earned/)).toBeInTheDocument();
    expect(screen.getByText(/Inn 1 · Over 3/)).toBeInTheDocument();
  });

  it('shows a friendly error and refreshes when the over locks at submit time', async () => {
    const user = userEvent.setup();
    const refreshPredictions = vi.fn(silentAsync);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: 'Over has already started', code: 'OVER_LOCKED' }, 409),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <PredictionPanel
        live={makeState()}
        myPredictions={{ cycleId: 1, predictions: [] }}
        settlement={null}
        token="tok"
        offline={false}
        onRequireAuth={noop}
        onUnauthorized={noop}
        refreshPredictions={refreshPredictions}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^0–5 runs/i }));
    await user.click(screen.getByRole('button', { name: /Lock pick · 0–5 runs/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/already started — predictions are locked/i);
    expect(refreshPredictions).toHaveBeenCalled();
  });

  it('disables picking while offline', () => {
    render(
      <PredictionPanel
        live={makeState()}
        myPredictions={{ cycleId: 1, predictions: [] }}
        settlement={null}
        token="tok"
        offline
        onRequireAuth={noop}
        onUnauthorized={noop}
        refreshPredictions={silentAsync}
      />,
    );
    expect(screen.getByRole('button', { name: /^0–5 runs/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Offline — predictions unavailable/i })).toBeDisabled();
  });
});

describe('ChatPanel', () => {
  it('asks signed-out fans to sign in once when they try to send', async () => {
    const user = userEvent.setup();
    const onRequireAuth = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ChatPanel
        messages={[makeChat(1)]}
        user={null}
        token={null}
        offline={false}
        onRequireAuth={onRequireAuth}
        onUnauthorized={noop}
        onMessageSent={noop}
      />,
    );

    expect(screen.getByText('Chat message 1')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Chat message'), 'Go Mumbai!');
    await user.click(screen.getByRole('button', { name: 'Sign in to chat' }));
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a chat message and reports it to the parent for instant display', async () => {
    const user = userEvent.setup();
    const onMessageSent = vi.fn();
    const sent = makeChat(7, { text: 'What a shot!', userId: FAN_USER.id, name: FAN_USER.name });
    const fetchMock = vi.fn(async () => jsonResponse({ message: sent }, 201));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ChatPanel
        messages={[]}
        user={FAN_USER}
        token="secret-token"
        offline={false}
        onRequireAuth={noop}
        onUnauthorized={noop}
        onMessageSent={onMessageSent}
      />,
    );

    const input = screen.getByLabelText('Chat message');
    await user.type(input, 'What a shot!');
    await user.click(screen.getByRole('button', { name: 'Send chat message' }));

    await waitFor(() => expect(onMessageSent).toHaveBeenCalledWith(sent));
    expect(input).toHaveValue('');
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('/api/matches/demo/chat');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(String(init.body))).toEqual({ text: 'What a shot!' });
  });

  it('shows moderation and rate-limit errors without clearing the draft', async () => {
    const user = userEvent.setup();
    let mode: 'moderation' | 'rate' = 'moderation';
    const onMessageSent = vi.fn();
    const fetchMock = vi.fn(async () =>
      mode === 'moderation'
        ? jsonResponse({ error: 'Message rejected by moderation', code: 'MODERATION_REJECTED' }, 422)
        : jsonResponse(
            { error: 'Too many messages', code: 'RATE_LIMITED', details: { retryAfter: 4 } },
            429,
            { 'Retry-After': '4' },
          ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ChatPanel
        messages={[makeChat(1)]}
        user={FAN_USER}
        token="tok"
        offline={false}
        onRequireAuth={noop}
        onUnauthorized={noop}
        onMessageSent={onMessageSent}
      />,
    );

    const input = screen.getByLabelText('Chat message');
    await user.type(input, 'bad words');
    await user.click(screen.getByRole('button', { name: 'Send chat message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/blocked by moderation/i);
    expect(input).toHaveValue('bad words');
    expect(onMessageSent).not.toHaveBeenCalled();

    mode = 'rate';
    await user.click(screen.getByRole('button', { name: 'Send chat message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Slow down — you can chat again in 4s/i);
    expect(screen.getByRole('button', { name: 'Send chat message' })).toBeDisabled();
  });

  it('disables chat controls while offline', () => {
    render(
      <ChatPanel
        messages={[]}
        user={FAN_USER}
        token="tok"
        offline
        onRequireAuth={noop}
        onUnauthorized={noop}
        onMessageSent={noop}
      />,
    );
    expect(screen.getByLabelText('Chat message')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send chat message' })).toBeDisabled();
    expect(screen.getByPlaceholderText(/Offline — chat resumes after reconnect/)).toBeDisabled();
  });
});

describe('AskPanel', () => {
  it('asks a public question, shows the grounded answer with source badge and proof balls', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => jsonResponse(ASK_SCORE_RESPONSE));
    vi.stubGlobal('fetch', fetchMock);

    render(<AskPanel offline={false} />);
    await user.type(screen.getByLabelText('Ask a question about this match'), "What's the score?");
    await user.click(screen.getByTestId('ask-submit'));

    expect(await screen.findByText(ASK_SCORE_RESPONSE.answer)).toBeInTheDocument();
    expect(screen.getByText('Rules')).toBeInTheDocument();
    expect(screen.getByText('score')).toBeInTheDocument();
    expect(screen.getByText('Over 2.6')).toBeInTheDocument();
    expect(screen.getByText('Arjun Rane vs Praveen Selvam: 1 run')).toBeInTheDocument();
    expect(screen.getByText(/Proof shows the latest over/)).toBeInTheDocument();

    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('/api/matches/demo/ask');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ question: "What's the score?" });
  });

  it('renders refusals and suggestion chips, and shows 429 retry guidance', async () => {
    const user = userEvent.setup();
    let mode: 'unsupported' | 'rate' = 'unsupported';
    const fetchMock = vi.fn(async () =>
      mode === 'unsupported'
        ? jsonResponse({
            answer: 'I can only answer questions grounded in live match data.',
            queryType: 'unsupported',
            supported: false,
            source: 'rules',
            proof: { summary: 'No supported query matched.', balls: [] },
          })
        : jsonResponse({ error: 'Too many requests', code: 'RATE_LIMITED', details: { retryAfter: 9 } }, 429, {
            'Retry-After': '9',
          }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AskPanel offline={false} />);
    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    expect(await screen.findByText(/only answer questions grounded/i)).toBeInTheDocument();
    expect(screen.getByText('Not supported')).toBeInTheDocument();
    expect(screen.queryByText(/Proof balls/)).not.toBeInTheDocument();

    mode = 'rate';
    await user.click(screen.getByRole('button', { name: 'How many sixes have been hit?' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/wait 9s/i);
  });

  it('validates short questions locally and is disabled offline', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(<AskPanel offline={false} />);
    const input = screen.getByLabelText('Ask a question about this match');
    await user.type(input, 'a');
    await user.click(screen.getByTestId('ask-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 2 characters/i);
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(<AskPanel offline />);
    expect(screen.getByLabelText('Ask a question about this match')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
    expect(screen.getByText(/Ask is unavailable while offline/i)).toBeInTheDocument();
  });
});

describe('LeaderboardPanel and SummaryCard', () => {
  it('shows cycle standings by default, switches to all-time, highlights the current user and handles empty data', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <LeaderboardPanel
        all={{ scope: 'all', cycleId: 1, leaderboard: makeLeaderboard(90) }}
        cycle={{ scope: 'cycle', cycleId: 1, leaderboard: makeLeaderboard(30) }}
        currentUserId={FAN_USER.id}
      />,
    );

    expect(screen.getByText('Rival Fan')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(screen.getByText('30')).toBeInTheDocument();
    expect(screen.getByText('2 exact · 3 picks')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'All-time' }));
    expect(screen.getByText('90')).toBeInTheDocument();

    rerender(
      <LeaderboardPanel
        all={{ scope: 'all', cycleId: 1, leaderboard: [] }}
        cycle={{ scope: 'cycle', cycleId: 1, leaderboard: [] }}
        currentUserId={FAN_USER.id}
      />,
    );
    expect(screen.getByText(/No settled picks yet/i)).toBeInTheDocument();
  });

  it('renders summaries with highlights and source badges, plus an empty state', () => {
    const { rerender } = render(<SummaryCard summaries={[]} />);
    expect(screen.getByText(/Innings summaries appear here/i)).toBeInTheDocument();

    rerender(
      <SummaryCard
        summaries={[
          makeSummary({ source: 'template', updatedAt: '2026-01-01T00:00:00.000Z' }),
          makeSummary({
            innings: 2,
            summary: 'Chennai Chargers finished on 176/9 chasing 183. Mumbai Mastiffs won by 6 runs.',
            highlights: ['AI highlight one', 'AI highlight two', 'AI highlight three'],
            source: 'ai',
            updatedAt: '2026-01-01T00:30:00.000Z',
          }),
        ]}
      />,
    );
    expect(screen.getByText(/Chennai Chargers finished on 176\/9/)).toBeInTheDocument();
    expect(screen.getByText('AI highlight two')).toBeInTheDocument();
    expect(screen.getByText('AI')).toBeInTheDocument();
    expect(screen.getByText('Auto')).toBeInTheDocument();
    expect(screen.getAllByText('Cycle 1 · Innings 2').length).toBeGreaterThan(0);
  });
});
