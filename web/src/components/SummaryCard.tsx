import { motion } from 'framer-motion';
import type { InningsSummary } from '@krikbuzz/shared';
import { sourceLabel, sourceTone } from '../lib/format';
import { EmptyState, SectionCard } from './SectionCard';
import { IconSparkles } from './icons';

export function SummaryCard({ summaries }: { summaries: InningsSummary[] }) {
  const visible = [...summaries].sort((a, b) => b.cycleId - a.cycleId || b.innings - a.innings).slice(0, 4);

  return (
    <SectionCard
      title="Innings summaries"
      subtitle="Stored instantly with three key highlights when an innings ends, then upgraded by AI only if every number and name checks out."
      icon={<IconSparkles className="h-4 w-4 text-neon-cyan" />}
    >
      {visible.length === 0 ? (
        <EmptyState>Innings summaries appear here as soon as an innings ends.</EmptyState>
      ) : (
        <div className="space-y-3">
          {visible.map((summary) => (
            <motion.article
              key={`${summary.cycleId}-${summary.innings}`}
              layout="position"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, ease: 'easeOut' }}
              className="rounded-2xl border border-white/10 bg-pitch-950/50 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-display text-xs font-bold uppercase tracking-[0.15em] text-slate-300">
                  Cycle {summary.cycleNumber ?? summary.cycleId} · Innings {summary.innings}
                </h3>
                <span className={`badge ${sourceTone(summary.source)}`}>
                  {sourceLabel(summary.source)}
                </span>
              </div>
              <p className="mt-2 text-sm leading-relaxed text-white">{summary.summary}</p>
              <ul className="mt-3 space-y-1.5" aria-label="Innings highlights">
                {summary.highlights.map((highlight, index) => (
                  <li key={index} className="flex items-start gap-2 text-xs leading-relaxed text-slate-300">
                    <span
                      className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-neon-cyan/10 text-[9px] font-bold text-neon-cyan"
                      aria-hidden="true"
                    >
                      {index + 1}
                    </span>
                    <span>{highlight}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[10px] text-slate-500">
                {summary.source === 'ai' ? 'AI-phrased from verified innings facts.' : 'Deterministic summary from verified innings facts.'}
              </p>
            </motion.article>
          ))}
        </div>
      )}
    </SectionCard>
  );
}
