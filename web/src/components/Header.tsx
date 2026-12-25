import type { PublicUser } from '@krikbuzz/shared';
import type { ConnectionStatus } from '../lib/liveState';
import { IconBell } from './icons';

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  live: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

const STATUS_DOT: Record<ConnectionStatus, string> = {
  live: 'bg-neon-lime shadow-[0_0_8px_rgba(182,255,59,0.9)]',
  connecting: 'bg-neon-cyan animate-pulse',
  reconnecting: 'bg-neon-amber animate-pulse',
  offline: 'bg-slate-500',
};

export interface HeaderProps {
  user: PublicUser | null;
  status: ConnectionStatus;
  notifySupported: boolean;
  notifyEnabled: boolean;
  onToggleNotifications: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

export function Header({
  user,
  status,
  notifySupported,
  notifyEnabled,
  onToggleNotifications,
  onSignIn,
  onSignOut,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-white/5 bg-pitch-950/85 backdrop-blur-xl">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-neon-cyan via-sky-400 to-neon-lime font-display text-lg font-extrabold text-pitch-950 shadow-[0_0_20px_rgba(34,230,255,0.3)]"
            aria-hidden="true"
          >
            K
          </span>
          <div className="leading-tight">
            <p className="font-display text-base font-bold tracking-tight text-white">
              Krikbuzz <span className="text-neon-cyan">Live</span>
            </p>
            <p className="hidden text-[10px] uppercase tracking-[0.18em] text-slate-500 sm:block">
              T20 match centre
            </p>
          </div>
          <span
            className="ml-1 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-300"
            role="status"
            aria-live="polite"
          >
            <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} aria-hidden="true" />
            <span className="hidden sm:inline">{STATUS_LABEL[status]}</span>
            <span className="sr-only">Connection status: {STATUS_LABEL[status]}</span>
          </span>
        </div>

        <div className="flex items-center gap-2">
          {notifySupported ? (
            <button
              type="button"
              onClick={onToggleNotifications}
              aria-pressed={notifyEnabled}
              aria-label={notifyEnabled ? 'Turn off wicket notifications' : 'Turn on wicket notifications'}
              title={notifyEnabled ? 'Wicket notifications on' : 'Notify me when a wicket falls'}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-xl border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                notifyEnabled
                  ? 'border-neon-lime/40 bg-neon-lime/10 text-neon-lime'
                  : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              <IconBell className="h-4 w-4" />
            </button>
          ) : null}

          {user ? (
            <div className="flex items-center gap-2">
              <span className="hidden max-w-[9rem] truncate text-xs font-medium text-slate-200 sm:inline">
                {user.name}
                {user.role === 'admin' ? (
                  <span className="ml-1 rounded bg-neon-pink/15 px-1 py-0.5 text-[9px] font-bold uppercase text-neon-pink">
                    admin
                  </span>
                ) : null}
              </span>
              <span
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-xs font-bold text-neon-cyan sm:hidden"
                aria-hidden="true"
              >
                {user.name.slice(0, 1).toUpperCase()}
              </span>
              <button type="button" onClick={onSignOut} className="btn btn-ghost px-3 py-2 text-xs">
                Sign out
              </button>
            </div>
          ) : (
            <button type="button" onClick={onSignIn} className="btn btn-primary px-4 py-2 text-xs">
              Sign in
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
