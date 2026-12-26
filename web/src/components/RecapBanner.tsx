import type { RecapState } from '../lib/liveState';
import { ballSummaryLine } from '../lib/format';
import { BallChip } from './BallChip';
import { IconClose } from './icons';

export function RecapBanner({ recap, onDismiss }: { recap: RecapState; onDismiss: () => void }) {
  return (
    <section
      className="card border-neon-amber/25 bg-neon-amber/[0.06] p-4"
      aria-label="What you missed while reconnecting"
      role="status"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-sm font-bold uppercase tracking-[0.16em] text-neon-amber">
            What you missed
          </h2>
          <p className="mt-1 text-xs text-slate-300">
            You were away for {recap.missed} {recap.missed === 1 ? 'ball' : 'balls'}. Here is what happened while you
            were reconnecting.
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="btn-ghost inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan"
          aria-label="Dismiss missed balls recap"
        >
          <IconClose className="h-4 w-4" />
        </button>
      </div>
      {recap.balls.length > 0 ? (
        <ul className="mt-3 space-y-1.5">
          {recap.balls.map((ball) => (
            <li key={ball.seq} className="flex items-start gap-2 text-xs text-slate-200">
              <BallChip ball={ball} size="sm" />
              <span className="mt-1 shrink-0 font-mono text-[11px] text-slate-400">
                {ball.over}.{ball.ballInOver}
              </span>
              <span className="leading-relaxed">{ballSummaryLine(ball)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {recap.missed > recap.balls.length && recap.balls.length > 0 ? (
        <p className="mt-2 text-[11px] text-slate-500">
          Showing the last {recap.balls.length} of {recap.missed} missed deliveries — the full history is in the feed
          below.
        </p>
      ) : null}
    </section>
  );
}
