import type { PublicUser } from '@krikbuzz/shared';
import type { ConnectionStatus } from '../lib/liveState';
import type { ResolvedTheme } from '../lib/theme';
import { IconBell, IconMoon, IconSun } from './icons';

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  live: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

const STATUS_DOT: Record<ConnectionStatus, string> = {
  live: 'bg-neon-lime shadow-[0_0_8px_rgba(255,138,61,0.9)]',
  connecting: 'bg-neon-cyan animate-pulse',
  reconnecting: 'bg-neon-amber animate-pulse',
  offline: 'bg-slate-500',
};

export interface HeaderProps {
  user: PublicUser | null;
  status: ConnectionStatus;
  notifySupported: boolean;
  notifyEnabled: boolean;
  theme: ResolvedTheme;
  onToggleTheme: () => void;
  onToggleNotifications: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

export function Header({
  user,
  status,
  notifySupported,
  notifyEnabled,
  theme,
  onToggleTheme,
  onToggleNotifications,
  onSignIn,
  onSignOut,
}: HeaderProps) {
  return (
    <header className="safe-top sticky top-0 z-30 border-b border-white/[0.06] bg-pitch-950/70 backdrop-blur-2xl">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-2.5 lg:px-8">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="grad-bg flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl font-display text-lg font-bold text-white shadow-[0_10px_26px_-10px_rgba(124,92,255,0.85)]"
            aria-hidden="true"
          >
            K
          </span>
          <div className="min-w-0 leading-tight">
            <p className="truncate font-display text-lg font-semibold tracking-wide text-white">
              Krikbuzz <span className="grad-text">Live</span>
            </p>
            <p className="hidden text-[10px] font-medium uppercase tracking-[0.2em] text-slate-500 sm:block">
              T20 match centre
            </p>
          </div>
          <span
            className="ml-1 inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-300"
            role="status"
            aria-live="polite"
          >
            <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} aria-hidden="true" />
            <span className="hidden sm:inline">{STATUS_LABEL[status]}</span>
            <span className="sr-only">Connection status: {STATUS_LABEL[status]}</span>
          </span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
            className="inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-slate-300 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan"
          >
            {theme === 'dark' ? <IconSun className="h-[18px] w-[18px]" /> : <IconMoon className="h-[18px] w-[18px]" />}
          </button>

          {notifySupported ? (
            <button
              type="button"
              onClick={onToggleNotifications}
              aria-pressed={notifyEnabled}
              aria-label={notifyEnabled ? 'Turn off wicket notifications' : 'Turn on wicket notifications'}
              title={notifyEnabled ? 'Wicket notifications on' : 'Notify me when a wicket falls'}
              className={`inline-flex h-11 w-11 items-center justify-center rounded-2xl border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                notifyEnabled
                  ? 'border-neon-lime/40 bg-neon-lime/10 text-neon-lime'
                  : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              <IconBell className="h-[18px] w-[18px]" />
            </button>
          ) : null}

          {user ? (
            <div className="flex items-center gap-1.5 sm:gap-2">
              <span className="hidden max-w-[9rem] truncate text-xs font-medium text-slate-200 md:inline">
                {user.name}
                {user.role === 'admin' ? (
                  <span className="ml-1 rounded bg-neon-pink/15 px-1 py-0.5 text-[9px] font-bold uppercase text-neon-pink">
                    admin
                  </span>
                ) : null}
              </span>
              <span
                className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-xs font-bold text-neon-cyan md:hidden"
                aria-hidden="true"
              >
                {user.name.slice(0, 1).toUpperCase()}
              </span>
              <button type="button" onClick={onSignOut} className="btn btn-ghost px-3 text-xs">
                Sign out
              </button>
            </div>
          ) : (
            <button type="button" onClick={onSignIn} className="btn btn-primary px-4 text-xs">
              Sign in
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
