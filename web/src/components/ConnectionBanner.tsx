import { formatClock } from '../lib/format';
import type { ConnectionStatus } from '../lib/liveState';
import { Spinner } from './SectionCard';

export function ConnectionBanner({
  status,
  savedAt,
  onRetry,
}: {
  status: ConnectionStatus;
  savedAt: string | null;
  onRetry: () => void;
}) {
  if (status === 'live' || status === 'connecting') return null;

  if (status === 'offline') {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-slate-300"
      >
        <span>
          <span className="font-semibold text-white">You&apos;re offline.</span>{' '}
          {savedAt
            ? `Showing the scorecard saved at ${formatClock(savedAt)}. Live balls will resume automatically.`
            : 'Live action will resume automatically when your connection returns.'}
        </span>
      </div>
    );
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-neon-amber/25 bg-neon-amber/[0.07] px-3 py-2 text-xs text-neon-amber"
    >
      <span className="inline-flex items-center gap-2">
        <Spinner className="h-3.5 w-3.5" />
        Connection lost — reconnecting and catching up on missed balls…
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="min-h-[44px] rounded-xl border border-neon-amber/30 bg-neon-amber/10 px-3 py-1 font-semibold text-neon-amber hover:bg-neon-amber/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-amber"
      >
        Retry now
      </button>
    </div>
  );
}
