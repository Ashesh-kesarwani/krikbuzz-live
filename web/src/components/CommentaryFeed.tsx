import { motion } from 'framer-motion';
import type { Ball } from '@krikbuzz/shared';
import { ballTone } from '@krikbuzz/shared';
import { ballSummaryLine, sourceLabel, sourceTone } from '../lib/format';
import { BallChip } from './BallChip';
import { EmptyState, SectionCard } from './SectionCard';
import { IconChat } from './icons';

function commentaryTone(ball: Ball): string {
  const tone = ballTone(ball);
  if (tone === 'wicket') return 'border-l-neon-pink/70 bg-neon-pink/[0.04]';
  if (tone === 'six' || tone === 'boundary') return 'border-l-neon-lime/60 bg-neon-lime/[0.03]';
  return 'border-l-white/10';
}

function SourceBadge({ source }: { source: Ball['commentarySource'] }) {
  if (!source) return null;
  return (
    <span className={`badge ${sourceTone(source)}`} title={source === 'ai' ? 'AI-generated from this ball’s data' : 'Deterministic template commentary'}>
      {sourceLabel(source)}
    </span>
  );
}

function LatestBall({ ball }: { ball: Ball }) {
  return (
    <div
      className={`rounded-2xl border border-white/10 border-l-4 bg-pitch-950/60 p-3.5 ${commentaryTone(ball)}`}
      aria-live="polite"
      aria-atomic="true"
      aria-label={`Latest delivery: over ${ball.over}.${ball.ballInOver}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <BallChip ball={ball} />
        <span className="font-mono text-xs text-slate-400">
          Over {ball.over}.{ball.ballInOver}
          {!ball.legal ? ' · extra' : ''}
        </span>
        <span className="text-xs text-slate-500">
          {ball.batter} vs {ball.bowler}
        </span>
        <span className="ml-auto">
          <SourceBadge source={ball.commentarySource} />
        </span>
      </div>
      <p className="mt-2 font-display text-base font-medium leading-snug text-white sm:text-lg">
        {ball.commentary ?? ballSummaryLine(ball)}
      </p>
      <p className="mt-1 text-[11px] text-slate-500">Ball #{ball.seq}</p>
    </div>
  );
}

function FeedItem({ ball }: { ball: Ball }) {
  return (
    <motion.li
      layout="position"
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: 'easeOut' }}
      className={`rounded-xl border border-white/5 border-l-2 bg-white/[0.02] px-3 py-2 ${commentaryTone(ball)}`}
    >
      <div className="flex items-center gap-2">
        <BallChip ball={ball} size="sm" />
        <span className="font-mono text-[11px] text-slate-400">
          {ball.over}.{ball.ballInOver}
        </span>
        <span className="truncate text-[11px] text-slate-500">
          {ball.batter} vs {ball.bowler}
        </span>
        <span className="ml-auto shrink-0">
          <SourceBadge source={ball.commentarySource} />
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-slate-200">
        {ball.commentary ?? ballSummaryLine(ball)}
      </p>
    </motion.li>
  );
}

export function CommentaryFeed({ balls }: { balls: Ball[] }) {
  const latest = balls[balls.length - 1];
  const history = balls.slice(-41, -1).reverse();

  return (
    <SectionCard
      title="Ball-by-ball"
      subtitle="Every delivery lands instantly as a template line, then upgrades in place when AI commentary passes the guardrails."
      icon={<IconChat className="h-4 w-4 text-neon-cyan" />}
      action={
        <span className="badge border border-white/10 bg-white/5 text-slate-400">
          {balls.length} recent
        </span>
      }
    >
      {latest ? (
        <>
          <LatestBall ball={latest} />
          {history.length > 0 ? (
            <ul className="mt-3 max-h-[24rem] space-y-2 overflow-y-auto pr-1" aria-label="Earlier deliveries">
              {history.map((ball) => (
                <FeedItem key={ball.seq} ball={ball} />
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <EmptyState>Waiting for the first ball. Commentary will appear here automatically.</EmptyState>
      )}
    </SectionCard>
  );
}
