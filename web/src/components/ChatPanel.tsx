import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CHAT_MAX_LENGTH, DEMO_MATCH_ID, type ChatMessage, type PublicUser } from '@krikbuzz/shared';
import { api, ApiError } from '../lib/api';
import { formatClock } from '../lib/format';
import { EmptyState, SectionCard, Spinner } from './SectionCard';
import { IconChat, IconSend } from './icons';

export interface ChatPanelProps {
  matchId?: string;
  messages: ChatMessage[];
  user: PublicUser | null;
  token: string | null;
  offline: boolean;
  onRequireAuth: () => void;
  onUnauthorized: () => void;
  onMessageSent: (message: ChatMessage) => void;
}

export function ChatPanel({
  matchId = DEMO_MATCH_ID,
  messages,
  user,
  token,
  offline,
  onRequireAuth,
  onUnauthorized,
  onMessageSent,
}: ChatPanelProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const cooldownLeft = cooldownUntil ? Math.max(0, Math.ceil((cooldownUntil - nowTick) / 1000)) : 0;

  useEffect(() => {
    if (!cooldownUntil) return;
    const timer = setInterval(() => setNowTick(Date.now()), 500);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  useEffect(() => {
    if (cooldownUntil && cooldownLeft <= 0) {
      setCooldownUntil(null);
      setError(null);
    }
  }, [cooldownUntil, cooldownLeft]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages.length]);

  // Keep the composer visible on phones: tuck the bottom nav away while typing and
  // re-centre the input whenever the on-screen keyboard changes the visual viewport.
  useEffect(() => {
    const body = document.body;
    const viewport = window.visualViewport;
    const revealInput = (): void => {
      window.setTimeout(() => {
        inputRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 120);
    };
    const onViewportResize = (): void => {
      if (document.activeElement === inputRef.current) revealInput();
    };
    viewport?.addEventListener('resize', onViewportResize);
    return () => {
      viewport?.removeEventListener('resize', onViewportResize);
      body.classList.remove('chat-typing');
    };
  }, []);

  async function send(): Promise<void> {
    if (!token || !user) {
      onRequireAuth();
      return;
    }
    if (offline) {
      setError("You're offline — chat will resume when you reconnect.");
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setError('Type a message first.');
      return;
    }
    if (cooldownLeft > 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      const result = await api.sendChat(matchId, trimmed, token);
      setText('');
      onMessageSent(result.message);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onUnauthorized();
          return;
        }
        if (err.status === 429) {
          const seconds = Math.max(1, Math.ceil(err.retryAfterSeconds ?? 10));
          setNowTick(Date.now());
          setCooldownUntil(Date.now() + seconds * 1000);
          setError(`Slow down — you can chat again in ${seconds}s. Limit: 5 messages per 10 seconds.`);
        } else if (err.status === 422) {
          setError('That message was blocked by moderation. Please keep chat friendly and cricket-focused.');
        } else if (err.status === 400) {
          setError(`Message must be between 1 and ${CHAT_MAX_LENGTH} characters.`);
        } else {
          setError(err.message);
        }
      } else {
        setError('Network error — message not sent. Please try again.');
      }
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send();
  }

  const disabled = sending || offline || cooldownLeft > 0;

  return (
    <SectionCard
      title="Fan chat"
      subtitle="Live with the crowd. Be respectful — abuse is blocked automatically."
      icon={<IconChat className="h-4 w-4 text-neon-pink" />}
      action={
        <span className="badge border border-white/10 bg-white/5 text-slate-400">
          {messages.length} msg{messages.length === 1 ? '' : 's'}
        </span>
      }
    >
      {messages.length === 0 ? (
        <EmptyState>No messages yet — be the first to cheer your team.</EmptyState>
      ) : (
        <ul
          ref={listRef}
          role="log"
          aria-live="polite"
          aria-label="Chat messages"
          className="max-h-[46dvh] space-y-2 overflow-y-auto pr-1 sm:max-h-72"
        >
          {messages.map((message) => {
            const mine = Boolean(user && message.userId === user.id);
            return (
              <li
                key={message.id}
                className={`max-w-[88%] rounded-2xl border px-3.5 py-2.5 ${
                  mine
                    ? 'ml-auto rounded-br-md border-neon-cyan/30 bg-neon-cyan/[0.12]'
                    : 'mr-auto rounded-bl-md border-white/[0.07] bg-white/[0.035]'
                }`}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className={`truncate text-[11px] font-semibold ${mine ? 'text-neon-cyan' : 'text-slate-300'}`}>
                    {message.name}
                    {mine ? ' (you)' : ''}
                  </span>
                  <span className="shrink-0 text-[10px] text-slate-500">{formatClock(message.createdAt)}</span>
                </div>
                <p className="mt-0.5 break-words text-xs leading-relaxed text-slate-100">{message.text}</p>
              </li>
            );
          })}
        </ul>
      )}

      <form className="chat-dock mt-3 rounded-2xl border border-white/[0.06] bg-pitch-900/85 p-2.5 backdrop-blur-xl" onSubmit={handleSubmit}>
        <label htmlFor="chat-message" className="sr-only">
          Chat message
        </label>
        <div className="flex items-center gap-2">
          <input
            id="chat-message"
            ref={inputRef}
            type="text"
            enterKeyHint="send"
            autoCapitalize="sentences"
            value={text}
            maxLength={CHAT_MAX_LENGTH}
            disabled={offline}
            onChange={(event) => {
              setText(event.target.value);
              if (error) setError(null);
            }}
            onFocus={() => {
              document.body.classList.add('chat-typing');
              window.setTimeout(() => {
                inputRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
              }, 120);
            }}
            onBlur={() => document.body.classList.remove('chat-typing')}
            placeholder={
              offline
                ? "Offline — chat resumes after reconnect"
                : token
                  ? 'Share your take on the match…'
                  : 'Sign in to join the chat…'
            }
            autoComplete="off"
            aria-describedby="chat-hint"
            className="input flex-1"
          />
          <button
            type="submit"
            disabled={offline || disabled || (!token ? false : !text.trim())}
            className="btn btn-primary shrink-0 px-3.5"
            aria-label={token ? 'Send chat message' : 'Sign in to chat'}
          >
            {sending ? <Spinner /> : <IconSend className="h-4 w-4" />}
            <span className="hidden sm:inline">{token ? 'Send' : 'Sign in'}</span>
          </button>
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <p id="chat-hint" className="text-[10px] text-slate-500">
            Max 5 messages per 10 seconds. Messages are moderated.
          </p>
          <span
            className={`text-[10px] ${
              text.length >= CHAT_MAX_LENGTH ? 'text-neon-amber' : 'text-slate-500'
            }`}
          >
            {text.length}/{CHAT_MAX_LENGTH}
          </span>
        </div>
        {error ? (
          <p
            role="alert"
            className="mt-2 rounded-lg border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-neon-pink"
          >
            {error}
          </p>
        ) : null}
      </form>
    </SectionCard>
  );
}
