import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ASK_MAX_LENGTH, DEMO_MATCH_ID, type AskResponse } from '@krikbuzz/shared';
import { api, ApiError } from '../lib/api';
import { sourceLabel, sourceTone } from '../lib/format';
import { speechRecognitionAvailable, startVoiceSession, type VoiceSession } from '../lib/speech';
import { SectionCard, Spinner } from './SectionCard';
import { IconMic, IconQuestion, IconSparkles } from './icons';

const SUGGESTIONS = [
  "What's the score?",
  'Who is the top scorer?',
  'How many sixes have been hit?',
  'Who took the last wicket?',
  'Who won the last match?',
];

export interface AskPanelProps {
  matchId?: string;
  offline: boolean;
}

export function AskPanel({ matchId = DEMO_MATCH_ID, offline }: AskPanelProps) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<AskResponse | null>(null);
  const [askedQuestion, setAskedQuestion] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const voiceRef = useRef<VoiceSession | null>(null);
  const loadingRef = useRef(false);
  const voiceAvailable = speechRecognitionAvailable();

  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  useEffect(
    () => () => {
      voiceRef.current?.abort();
      voiceRef.current = null;
    },
    [],
  );

  async function submitQuestion(rawQuestion?: string): Promise<void> {
    const submitted = (rawQuestion ?? question).trim();
    if (offline) {
      setError("You're offline — Ask needs a connection to check live match facts.");
      return;
    }
    if (submitted.length < 2) {
      setError('Please type a question of at least 2 characters.');
      return;
    }
    if (submitted.length > ASK_MAX_LENGTH) {
      setError(`Questions can be at most ${ASK_MAX_LENGTH} characters.`);
      return;
    }
    if (loadingRef.current) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.ask(matchId, submitted);
      setResponse(result);
      setAskedQuestion(submitted);
    } catch (err) {
      setResponse(null);
      setAskedQuestion(null);
      if (err instanceof ApiError) {
        if (err.status === 429) {
          const wait = Math.max(1, Math.ceil(err.retryAfterSeconds ?? 30));
          setError(`You're asking questions very quickly. Please wait ${wait}s and try again.`);
        } else if (err.status === 400) {
          setError(`Please enter a question between 2 and ${ASK_MAX_LENGTH} characters.`);
        } else {
          setError(err.message);
        }
      } else {
        setError('Network error — could not reach Ask. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submitQuestion();
  }

  function toggleVoice(): void {
    if (listening) {
      voiceRef.current?.stop();
      setListening(false);
      return;
    }
    setError(null);
    const session = startVoiceSession({
      onResult: (transcript, isFinal) => {
        const clipped = transcript.slice(0, ASK_MAX_LENGTH);
        setQuestion(clipped);
        if (isFinal) void submitQuestion(clipped);
      },
      onError: (message) => {
        setError(message);
        setListening(false);
      },
      onEnd: () => {
        setListening(false);
        voiceRef.current = null;
      },
    });
    if (session) {
      voiceRef.current = session;
      setListening(true);
    }
  }

  const choicesDisabled = loading || offline;

  return (
    <SectionCard
      title="Ask the match"
      subtitle="Grounded answers computed from live match data only. The AI can phrase the answer, never invent the numbers. Predictions and off-topic questions are refused."
      icon={<IconSparkles className="h-4 w-4 text-neon-lime" />}
    >
      <form onSubmit={handleSubmit}>
        <label htmlFor="ask-question" className="sr-only">
          Ask a question about this match
        </label>
        <div className="flex items-center gap-2">
          <input
            id="ask-question"
            ref={inputRef}
            type="text"
            value={question}
            enterKeyHint="send"
            maxLength={ASK_MAX_LENGTH}
            disabled={offline}
            onChange={(event) => {
              setQuestion(event.target.value);
              if (error) setError(null);
            }}
            placeholder={offline ? 'Offline — Ask will work after reconnect' : 'Ask about runs, overs, players, wickets…'}
            autoComplete="off"
            className="input flex-1"
            onFocus={() => {
              document.body.classList.add('chat-typing');
              window.setTimeout(() => {
                inputRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
              }, 120);
            }}
            onBlur={() => document.body.classList.remove('chat-typing')}
          />
          {voiceAvailable ? (
            <button
              type="button"
              onClick={toggleVoice}
              disabled={offline}
              aria-label={listening ? 'Stop voice input' : 'Ask by voice'}
              aria-pressed={listening}
              title={listening ? 'Stop listening' : 'Ask by voice'}
              className={`btn shrink-0 px-3 ${
                listening
                  ? 'border border-neon-pink/60 bg-neon-pink/20 text-neon-pink'
                  : 'btn-ghost border border-white/10'
              }`}
            >
              <IconMic className={`h-4 w-4 ${listening ? 'animate-pulse' : ''}`} />
            </button>
          ) : null}
          <button
            type="submit"
            disabled={choicesDisabled || !question.trim()}
            data-testid="ask-submit"
            aria-label={loading ? 'Checking answer' : 'Ask'}
            className="btn btn-primary shrink-0 px-3.5"
          >
            {loading ? <Spinner /> : <IconQuestion className="h-4 w-4" />}
            <span className="hidden sm:inline">{loading ? 'Checking…' : 'Ask'}</span>
          </button>
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <p className="text-[10px] text-slate-500" aria-live="polite">
            {listening ? 'Listening… speak your question now.' : offline ? 'Ask is unavailable while offline.' : 'Signed-in fans only · answers stay grounded in live data.'}
          </p>
          <span className="text-[10px] text-slate-500">
            {question.length}/{ASK_MAX_LENGTH}
          </span>
        </div>
      </form>

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Suggested questions">
        {SUGGESTIONS.map((suggestion) => (
          <button
            key={suggestion}
            type="button"
            disabled={choicesDisabled}
            onClick={() => {
              setQuestion(suggestion);
              void submitQuestion(suggestion);
            }}
            className="inline-flex min-h-[44px] items-center rounded-full border border-white/10 bg-white/[0.03] px-3 py-1 text-[11px] text-slate-300 transition hover:border-neon-cyan/40 hover:text-neon-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan disabled:cursor-not-allowed disabled:opacity-50"
          >
            {suggestion}
          </button>
        ))}
      </div>

      {loading ? (
        <p role="status" className="mt-3 flex items-center gap-2 text-xs text-slate-400">
          <Spinner className="h-3.5 w-3.5" /> Checking verified match facts…
        </p>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-neon-pink"
        >
          {error}
        </p>
      ) : null}

      {response && askedQuestion ? (
        <div className="mt-4 space-y-2.5">
          <div className="flex justify-end">
            <p className="grad-bg max-w-[88%] rounded-2xl rounded-br-md px-3.5 py-2.5 text-sm font-medium text-white shadow-[0_12px_28px_-16px_rgba(124,92,255,0.9)]">
              {askedQuestion}
            </p>
          </div>
          <div aria-live="polite" className="mr-auto max-w-[95%] rounded-2xl rounded-tl-md border border-white/[0.08] bg-pitch-950/55 p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`badge ${
                response.supported
                  ? sourceTone(response.source)
                  : 'border border-neon-amber/40 bg-neon-amber/10 text-neon-amber'
              }`}
            >
              {response.supported ? sourceLabel(response.source) : 'Not supported'}
            </span>
            {response.supported ? (
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {response.queryType.replace(/_/g, ' ')}
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-sm leading-relaxed text-white">{response.answer}</p>
          {response.proof.summary ? (
            <p className="mt-2 text-[11px] leading-relaxed text-slate-400">{response.proof.summary}</p>
          ) : null}
          {response.proof.balls.length > 0 ? (
            <div className="mt-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Proof balls · {response.proof.balls.length}
              </p>
              <ul
                className="mt-1.5 max-h-44 space-y-1.5 overflow-y-auto pr-1"
                aria-label="Proof balls supporting this answer"
              >
                {response.proof.balls.map((ball) => (
                  <li
                    key={`${ball.cycleId}-${ball.seq}`}
                    className="rounded-lg border border-white/5 bg-white/[0.02] px-2.5 py-1.5 text-[11px]"
                  >
                    <span
                      className={`mr-1.5 font-mono font-bold ${
                        ball.wicket ? 'text-neon-pink' : 'text-neon-cyan'
                      }`}
                    >
                      {ball.label}
                    </span>
                    <span className="text-slate-300">{ball.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          </div>
        </div>
      ) : null}
    </SectionCard>
  );
}
