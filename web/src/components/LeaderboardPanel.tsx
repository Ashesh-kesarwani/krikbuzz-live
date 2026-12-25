import { useState } from 'react';
import type { LeaderboardEntry } from '@krikbuzz/shared';
import type { LeaderboardSnapshot } from '../lib/liveState';
import { EmptyState, SectionCard } from './SectionCard';
import { IconTrophy } from './icons';

export interface LeaderboardPanelProps {
  all: LeaderboardSnapshot | null;
  cycle: LeaderboardSnapshot | null;
  currentUserId?: string;
}

function rankClass(rank: number): string {
  if (rank === 1) return 'border-neon-amber/50 bg-neon-amber/15 text-neon-amber';
  if (rank === 2) return 'border-slate-300/30 bg-slate-300/10 text-slate-200';
  if (rank === 3) return 'border-orange-400/40 bg-orange-400/10 text-orange-300';
  return 'border-white/10 bg-white/5 text-slate-400';
}

function Row({ entry, isMe }: { entry: LeaderboardEntry; isMe: boolean }) {
  return (
    <li
      className={`flex items-center gap-3 rounded-xl border px-3 py-2 ${
        isMe ? 'border-neon-cyan/35 bg-neon-cyan/[0.07]' : 'border-white/5 bg-white/[0.02]'
      }`}
    >
      <span
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border font-display text-xs font-bold ${rankClass(entry.rank)}`}
      >
        {entry.rank}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-white">
          {entry.name}
          {isMe ? (
            <span className="ml-1.5 rounded-full bg-neon-cyan/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-neon-cyan">
              You
            </span>
          ) : null}
        </p>
        <p className="text-[11px] text-slate-500">
          {entry.exactHits} exact · {entry.predictions} {entry.predictions === 1 ? 'pick' : 'picks'}
        </p>
      </div>
      <p className="shrink-0 text-right">
        <span className="font-display text-base font-bold text-neon-lime">{entry.points}</span>
        <span className="ml-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">pts</span>
      </p>
    </li>
  );
}

export function LeaderboardPanel({ all, cycle, currentUserId }: LeaderboardPanelProps) {
  const [tab, setTab] = useState<'cycle' | 'all'>('cycle');
  const active = tab === 'cycle' ? cycle : all;
  const entries = active?.leaderboard ?? [];

  return (
    <SectionCard
      title="Leaderboard"
      subtitle="Exact bucket 10 pts · adjacent bucket 3 pts · miss 0 pts. Updates the moment an over settles."
      icon={<IconTrophy className="h-4 w-4 text-neon-amber" />}
      action={
        <div
          className="inline-flex rounded-lg border border-white/10 bg-pitch-950/60 p-0.5 text-[11px]"
          role="group"
          aria-label="Leaderboard scope"
        >
          {(
            [
              ['cycle', 'This cycle'],
              ['all', 'All-time'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={tab === value}
              onClick={() => setTab(value)}
              className={`rounded-md px-2.5 py-1 font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                tab === value ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      }
    >
      {!active ? (
        <EmptyState>Loading leaderboard…</EmptyState>
      ) : entries.length === 0 ? (
        <EmptyState>
          {tab === 'cycle'
            ? 'No settled picks in this cycle yet. Predict an over to get on the board.'
            : 'No settled picks yet. The all-time table fills up as overs finish.'}
        </EmptyState>
      ) : (
        <ol className="max-h-64 space-y-1.5 overflow-y-auto pr-1" aria-label="Leaderboard standings">
          {entries.map((entry) => (
            <Row key={`${active.scope}-${entry.userId}`} entry={entry} isMe={entry.userId === currentUserId} />
          ))}
        </ol>
      )}
    </SectionCard>
  );
}
