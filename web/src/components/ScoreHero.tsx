import { motion } from 'framer-motion';
import type { MatchListItem, MatchState } from '@krikbuzz/shared';
import { formatTimeAgo } from '../lib/format';
import type { ConnectionStatus } from '../lib/liveState';
import { BallChip } from './BallChip';
import { IconBolt, IconPulse, IconUsers } from './icons';

const STATUS_META: Record<ConnectionStatus, { label: string; dot: string; pill: string }> = {
  live: { label: 'Live', dot: 'bg-neon-lime shadow-[0_0_10px_rgba(182,255,59,0.9)]', pill: 'border-neon-lime/40 bg-neon-lime/10 text-neon-lime' },
  connecting: { label: 'Connecting', dot: 'bg-neon-cyan animate-pulse', pill: 'border-neon-cyan/30 bg-neon-cyan/10 text-neon-cyan' },
  reconnecting: { label: 'Reconnecting', dot: 'bg-neon-amber animate-pulse', pill: 'border-neon-amber/40 bg-neon-amber/10 text-neon-amber' },
  offline: { label: 'Offline', dot: 'bg-slate-500', pill: 'border-white/15 bg-white/5 text-slate-300' },
};

function StatBox({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{label}</p>
      <p className={`mt-0.5 font-display text-sm font-bold ${accent ? 'text-neon-cyan' : 'text-slate-100'}`}>{value}</p>
    </div>
  );
}

export interface ScoreHeroProps {
  match: MatchListItem | null;
  live: MatchState | null;
  status: ConnectionStatus;
  connectedFans: number | null;
  latencyMs: number | null;
  lastSeq: number;
  lastBallAt: number | null;
  savedAt: string | null;
}

export function ScoreHero({ match, live, status, connectedFans, latencyMs, lastSeq, lastBallAt, savedAt }: ScoreHeroProps) {
  if (!live) return null;
  const meta = STATUS_META[status];
  const scoreKey = `${live.cycleId}-${live.innings}-${live.runs}-${live.wickets}-${live.legalBalls}-${live.lastBall?.seq ?? 0}`;
  const updatedLabel = lastBallAt ? formatTimeAgo(new Date(lastBallAt).toISOString()) : null;

  return (
    <section className="card relative overflow-hidden" aria-label="Live scorecard">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-24 -top-28 h-64 w-64 rounded-full bg-neon-cyan/15 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-28 -left-20 h-64 w-64 rounded-full bg-neon-lime/[0.07] blur-3xl"
      />
      <div className="relative p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-display text-base font-semibold leading-tight text-white sm:text-lg">
              {match?.title ?? 'Krikbuzz Live'}
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">{match?.venue ?? 'Live T20 match centre'}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-300">
              Cycle {live.cycleNumber}
            </span>
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider ${meta.pill}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} aria-hidden="true" />
              {meta.label}
            </span>
          </div>
        </div>

        <div className="mt-5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-neon-cyan to-sky-500 font-display text-sm font-extrabold text-pitch-950 shadow-[0_0_24px_rgba(34,230,255,0.25)] sm:h-14 sm:w-14 sm:text-base"
              aria-hidden="true"
            >
              {live.battingTeam.short}
            </div>
            <div className="min-w-0">
              <p className="truncate font-display text-base font-semibold text-white sm:text-lg">
                {live.battingTeam.name}
              </p>
              <p className="mt-0.5 text-xs text-slate-400">
                Batting · Innings {live.innings} of 2 · vs {live.bowlingTeam.short}
              </p>
            </div>
          </div>
          <div className="shrink-0 text-right" aria-live="polite" aria-atomic="true">
            <motion.p
              key={scoreKey}
              initial={{ opacity: 0.55, y: 4, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ duration: 0.22, ease: 'easeOut' }}
              className="font-display text-5xl font-bold leading-none tracking-tight text-white sm:text-6xl"
            >
              {live.runs}
              <span className="text-slate-500">/</span>
              <span className="text-neon-lime">{live.wickets}</span>
            </motion.p>
            <p className="mt-1.5 text-xs font-medium text-slate-400">
              {live.overs} overs · CRR <span className="text-slate-200">{live.runRate.toFixed(2)}</span>
            </p>
          </div>
        </div>

        {live.target !== null ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-neon-amber/25 bg-neon-amber/[0.07] px-3 py-2 text-xs text-neon-amber">
            <span className="font-semibold">
              {live.requiredRuns !== null && live.requiredRuns > 0
                ? `Need ${live.requiredRuns} run${live.requiredRuns === 1 ? '' : 's'} from ${live.requiredBalls ?? 0} ball${live.requiredBalls === 1 ? '' : 's'}`
                : 'Target reached'}
            </span>
            {live.requiredRunRate !== null && live.requiredRuns !== null && live.requiredRuns > 0 ? (
              <span className="text-neon-amber/80">Required rate {live.requiredRunRate.toFixed(2)}</span>
            ) : null}
            <span className="text-neon-amber/70">Target {live.target}</span>
          </div>
        ) : null}

        <div className="mt-4 grid grid-cols-3 gap-2">
          <StatBox label="Run rate" value={live.runRate.toFixed(2)} accent />
          <StatBox label="Extras" value={String(live.extras)} />
          <StatBox
            label="Last ball"
            value={live.lastBall ? `#${live.lastBall.seq}` : '—'}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          <span className="inline-flex items-center gap-1.5 text-white">
            <span className="h-1.5 w-1.5 rounded-full bg-neon-lime" aria-hidden="true" />
            <span className="max-w-[10rem] truncate font-semibold sm:max-w-none">{live.striker}*</span>
            <span className="text-slate-500">striker</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-300">
            <span className="h-1.5 w-1.5 rounded-full bg-slate-600" aria-hidden="true" />
            <span className="max-w-[10rem] truncate sm:max-w-none">{live.nonStriker}</span>
            <span className="text-slate-500">non-striker</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-300">
            <IconBolt className="h-3.5 w-3.5 text-neon-pink" />
            <span className="max-w-[10rem] truncate sm:max-w-none">{live.bowler}</span>
            <span className="text-slate-500">bowling</span>
          </span>
        </div>

        <div className="mt-4 flex items-start gap-3">
          <span className="mt-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">This over</span>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Deliveries in the current over">
            {live.thisOver.length > 0 ? (
              live.thisOver.map((ball) => <BallChip key={ball.seq} ball={ball} />)
            ) : (
              <span className="text-xs text-slate-500">New over — first ball coming up.</span>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-white/5 pt-3 text-[11px] text-slate-400">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1" aria-label="Live stream statistics">
            <span className="inline-flex items-center gap-1.5">
              <IconUsers className="h-3.5 w-3.5 text-neon-cyan" />
              <span>{connectedFans === null ? '—' : connectedFans.toLocaleString()} watching</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <IconBolt className="h-3.5 w-3.5 text-neon-lime" />
              <span>{latencyMs === null ? 'Latency —' : `Latency ${latencyMs} ms`}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <IconPulse className="h-3.5 w-3.5 text-neon-pink" />
              <span>Ball #{lastSeq}</span>
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-slate-500">
            {status === 'offline' && savedAt
              ? `Saved scorecard ${formatTimeAgo(savedAt)}`
              : updatedLabel
                ? `Updated ${updatedLabel}`
                : 'Waiting for the next ball'}
          </span>
        </div>
      </div>
    </section>
  );
}
