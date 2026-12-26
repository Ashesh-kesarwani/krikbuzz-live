import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../lib/api';
import { IconClose } from './icons';
import { Spinner } from './SectionCard';

export type AuthMode = 'login' | 'signup';

export interface AuthModalProps {
  initialMode?: AuthMode;
  onClose: () => void;
  onSuccess: (session: { token: string; user: { id: string; email: string; name: string; role: 'fan' | 'admin' } }) => void;
}

function firstValidationMessage(details: unknown): string | null {
  if (!Array.isArray(details)) return null;
  for (const item of details) {
    if (item && typeof item === 'object' && 'message' in item && typeof item.message === 'string') {
      return item.message;
    }
  }
  return null;
}

export function AuthModal({ initialMode = 'login', onClose, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  // Only move focus on mount or when the fan explicitly switches between login/sign up.
  // Keeping this separate from the Escape listener is important: parent re-renders (live
  // ball updates) must never steal focus from the password field while the fan is typing.
  useEffect(() => {
    firstFieldRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Enter your email address.');
      return;
    }
    if (mode === 'signup' && !name.trim()) {
      setError('Enter a display name.');
      return;
    }
    if (mode === 'signup' && password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result =
        mode === 'signup'
          ? await api.signup({ email: trimmedEmail, password, name: name.trim() })
          : await api.login({ email: trimmedEmail, password });
      onSuccess(result);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'EMAIL_TAKEN') setError('An account with this email already exists. Try signing in.');
        else if (err.code === 'VALIDATION_ERROR') setError(firstValidationMessage(err.details) ?? err.message);
        else if (err.status === 401) setError('Incorrect email or password.');
        else setError(err.message);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  function switchMode(next: AuthMode): void {
    setMode(next);
    setError(null);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-[#070a1a]/70 p-4 py-8 backdrop-blur-md"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-title"
        className="card relative w-full max-w-sm border-white/15 bg-pitch-900 p-5 shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sign in dialog"
          className="absolute right-3 top-3 inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan"
        >
          <IconClose className="h-4 w-4" />
        </button>
        <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-neon-cyan">Krikbuzz Live</p>
        <h2 id="auth-title" className="mt-1 font-display text-xl font-bold text-white">
          {mode === 'login' ? 'Welcome back' : 'Create your fan account'}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          Sign in to predict overs, earn points on the live leaderboard and join the fan chat.
        </p>

        <div className="mt-4 grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-pitch-950/60 p-1" role="group" aria-label="Account mode">
          {(
            [
              ['login', 'Sign in'],
              ['signup', 'Sign up'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => switchMode(value)}
              className={`min-h-[44px] rounded-xl px-3 py-2 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                mode === value ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <form className="mt-4 space-y-3" onSubmit={handleSubmit} noValidate>
          {mode === 'signup' ? (
            <div>
              <label htmlFor="auth-name" className="mb-1 block text-xs font-medium text-slate-300">
                Display name
              </label>
              <input
                ref={mode === 'signup' ? firstFieldRef : undefined}
                id="auth-name"
                name="name"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                autoComplete="name"
                placeholder="How you appear on the leaderboard"
                className="input"
              />
            </div>
          ) : null}
          <div>
            <label htmlFor="auth-email" className="mb-1 block text-xs font-medium text-slate-300">
              Email
            </label>
            <input
              ref={mode === 'login' ? firstFieldRef : undefined}
              id="auth-email"
              name="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              maxLength={254}
              autoComplete="email"
              placeholder="you@example.com"
              className="input"
              required
            />
          </div>
          <div>
            <label htmlFor="auth-password" className="mb-1 block text-xs font-medium text-slate-300">
              Password
            </label>
            <input
              id="auth-password"
              name="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              maxLength={72}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
              className="input"
              required
            />
          </div>
          {error ? (
            <p role="alert" className="rounded-lg border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-neon-pink">
              {error}
            </p>
          ) : null}
          <button type="submit" disabled={submitting} className="btn btn-primary w-full">
            {submitting ? <Spinner /> : null}
            {submitting ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <p className="mt-3 text-center text-[11px] text-slate-500">
          {mode === 'login' ? (
            <>
              New to Krikbuzz?{' '}
              <button
                type="button"
                onClick={() => switchMode('signup')}
                className="font-semibold text-neon-cyan underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan"
              >
                Create a fan account
              </button>
            </>
          ) : (
            <>
              Already have an account?{' '}
              <button
                type="button"
                onClick={() => switchMode('login')}
                className="font-semibold text-neon-cyan underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan"
              >
                Sign in instead
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
