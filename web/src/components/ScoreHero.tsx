import { motion } from 'framer-motion';
import type { MatchListItem, MatchState } from '@krikbuzz/shared';
import { formatTimeAgo } from '../lib/format';
import type { ConnectionStatus } from '../lib/liveState';
import { BallChip } from './BallChip';
import { IconBolt, IconPulse, IconUsers } from './icons';

const STATUS_META: Record<ConnectionStatus, { label: string; dot: string; pill: string }> = {
  live: {
    label: 'Live',
    dot: 'bg-neon-lime shadow-[0_0_10px_rgba(255,138,61,0.9)]',
    pill: 'border-neon-lime/40 bg-neon-lime/10 text-neon-lime',
  },
  connecting: {
    label: 'Connecting',
    dot: 'bg-neon-cyan animate-pulse',
    pill: 'border-neon-cyan/30 bg-neon-cyan/10 text-neon-cyan',
  },
  reconnecting: {
    label: 'Reconnecting',
    dot: 'bg-neon-amber animate-pulse',
    pill: 'border-neon-amber/40 bg-neon-amber/10 text-neon-amber',
  },
  offline: { label: 'Offline', dot: 'bg-slate-500', pill: 'border-white/15 bg-white/5 text-slate-300' },
};

const GAUGE_MAX_RATE = 14; // runs per over — roughly a par T20 scoring ceiling

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Semicircle run-rate gauge drawn with a gradient arc; fills relative to 14 RPO. */
function RunRateGauge({ runRate, targetRate }: { runRate: number; targetRate: number | null }) {
  const fraction = clamp(runRate / GAUGE_MAX_RATE, 0, 1);
  const percent = Math.round(fraction * 100);
  const targetFraction = targetRate === null ? null : clamp(targetRate / GAUGE_MAX_RATE, 0, 1);
  return (
    <div
      className="relative w-[108px] shrink-0 sm:w-[142px]"
      role="img"
      aria-label={`Current run rate ${runRate.toFixed(2)} runs per over, ${percent}% of the 14 run-rate gauge`}
    >
      <svg viewBox="0 0 200 116" className="h-auto w-full overflow-visible" aria-hidden="true">
        <defs>
          <linearGradient id="runRateGrad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="rgb(var(--c-violet))" />
            <stop offset="55%" stopColor="#b45cff" />
            <stop offset="100%" stopColor="rgb(var(--c-orange))" />
          </linearGradient>
        </defs>
        <path
          d="M 18 100 A 82 82 0 0 1 182 100"
          fill="none"
          stroke="rgb(var(--card-border) / 0.12)"
          strokeWidth="16"
          strokeLinecap="round"
        />
        <path
          d="M 18 100 A 82 82 0 0 1 182 100"
          fill="none"
          stroke="url(#runRateGrad)"
          strokeWidth="16"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray={`${Math.max(percent, 2)} 100`}
        />
        {targetFraction !== null ? (
          <g transform={`rotate(${-90 + targetFraction * 180} 100 100)`}>
            <line x1="100" y1="12" x2="100" y2="24" stroke="rgb(var(--c-ink))" strokeWidth="3" strokeLinecap="round" />
          </g>
        ) : null}
        <text
          x="100"
          y="82"
          textAnchor="middle"
          className="fill-white font-display"
          style={{ fontSize: '38px', fontWeight: 700 }}
        >
          {runRate.toFixed(2)}
        </text>
        <text
          x="100"
          y="102"
          textAnchor="middle"
          style={{ fontSize: '14px', fill: 'rgb(var(--c-muted))', fontWeight: 600, letterSpacing: '0.08em' }}
        >
          RUN RATE
        </text>
      </svg>
      {targetRate !== null ? (
        <p className="mt-1 text-center text-[10px] font-medium text-slate-500">Tick = required {targetRate.toFixed(2)}</p>
      ) : null}
    </div>
  );
}

function StatBox({ label, value, hint, accent = false }: { label: string; value: string; hint?: string; accent?: boolean }) {
  return (
    <div className="glass-soft min-w-0 rounded-2xl px-3 py-2.5">
      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">{label}</p>
      <p className={`mt-0.5 truncate font-display text-lg font-bold leading-tight ${accent ? 'grad-text' : 'text-white'}`}>
        {value}
      </p>
      {hint ? <p className="mt-0.5 truncate text-[10px] text-slate-500">{hint}</p> : null}
    </div>
  );
}

function ballMoment(ball: MatchState['lastBall']): { key: string; label: string; className: string; ring: string } | null {
  if (!ball) return null;
  if (ball.wicket) {
    return {
      key: 'wicket',
      label: ball.wicketType ? `WICKET · ${ball.wicketType.toUpperCase()}` : 'WICKET',
      className: 'border-neon-pink/50 bg-neon-pink/15 text-neon-pink moment-wicket',
      ring: 'border-neon-pink/60',
    };
  }
  if (ball.totalRuns >= 6) {
    return {
      key: 'six',
      label: 'SIX!',
      className: 'border-neon-lime/60 bg-neon-lime/15 text-neon-lime moment-six',
      ring: 'border-neon-lime/70',
    };
  }
  if (ball.totalRuns >= 4) {
    return {
      key: 'four',
      label: 'FOUR!',
      className: 'border-neon-cyan/50 bg-neon-cyan/15 text-neon-cyan moment-four',
      ring: 'border-neon-cyan/60',
    };
  }
  return null;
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
  const moment = ballMoment(live.lastBall);

  return (
    <section className="card relative overflow-hidden" aria-label="Live scorecard">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-24 -top-28 h-72 w-72 rounded-full bg-neon-cyan/20 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-28 -left-24 h-72 w-72 rounded-full bg-neon-lime/10 blur-3xl"
      />
      <div className="relative p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-display text-lg font-semibold leading-tight tracking-wide text-white sm:text-xl">
              {match?.title ?? 'Krikbuzz Live'}
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">{match?.venue ?? 'Live T20 match centre'}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-300">
              Cycle {live.cycleNumber}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider ${meta.pill}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} aria-hidden="true" />
              {meta.label}
            </span>
          </div>
        </div>

        <div className="mt-5 flex items-center gap-3">
          <div
            className="grad-bg flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl font-display text-sm font-bold text-white shadow-[0_12px_28px_-12px_rgba(124,92,255,0.9)] sm:h-14 sm:w-14 sm:text-base"
            aria-hidden="true"
          >
            {live.battingTeam.short}
          </div>
          <div className="min-w-0">
            <p className="truncate font-display text-base font-semibold tracking-wide text-white sm:text-xl">
              {live.battingTeam.name}
            </p>
            <p className="mt-0.5 text-xs text-slate-400">
              Batting · Innings {live.innings} of 2 · vs {live.bowlingTeam.short}
            </p>
          </div>
        </div>

        <div className="mt-4 flex items-end justify-between gap-3 sm:gap-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {moment ? (
                <span
                  key={`${moment.key}-${live.lastBall?.seq ?? 0}`}
                  className={`rise-in inline-flex items-center rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.14em] ${moment.className}`}
                >
                  {moment.label}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500">
                <IconBolt className="h-3.5 w-3.5 text-neon-cyan" />
                Live score
              </span>
            </div>
            <div className="relative mt-1 inline-block" aria-live="polite" aria-atomic="true">
              {moment ? (
                <span
                  key={`ring-${live.lastBall?.seq ?? 0}`}
                  aria-hidden="true"
                  className={`moment-ring pointer-events-none absolute -inset-3 rounded-3xl border-2 ${moment.ring}`}
                />
              ) : null}
              <motion.p
                key={scoreKey}
                initial={{ opacity: 0.55, y: 6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.24, ease: 'easeOut' }}
                className="relative font-display text-5xl font-bold leading-none tracking-tight text-white sm:text-7xl"
              >
                {live.runs}
                <span className="text-slate-500">/</span>
                <span className="grad-text">{live.wickets}</span>
              </motion.p>
            </div>
            <p className="mt-2 text-xs font-medium text-slate-400 sm:text-sm">
              {live.overs} overs <span className="text-slate-600">·</span> CRR{' '}
              <span className="text-white">{live.runRate.toFixed(2)}</span>
            </p>
          </div>
          <RunRateGauge runRate={live.runRate} targetRate={live.requiredRunRate} />
        </div>

        {live.target !== null ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-neon-amber/25 bg-neon-amber/[0.07] px-3 py-2 text-xs text-neon-amber">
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
          <StatBox label="Run rate" value={live.runRate.toFixed(2)} hint="runs per over" accent />
          <StatBox label="Extras" value={String(live.extras)} hint="this innings" />
          <StatBox
            label="Last ball"
            value={live.lastBall ? `#${live.lastBall.seq}` : '—'}
            hint={live.lastBall ? `over ${live.lastBall.over}.${live.lastBall.ballInOver}` : 'waiting'}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-white">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neon-lime" aria-hidden="true" />
            <span className="max-w-[9rem] truncate font-semibold sm:max-w-none">{live.striker}*</span>
            <span className="text-slate-500">striker</span>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5 text-slate-300">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-600" aria-hidden="true" />
            <span className="max-w-[9rem] truncate sm:max-w-none">{live.nonStriker}</span>
            <span className="text-slate-500">non-striker</span>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5 text-slate-300">
            <IconBolt className="h-3.5 w-3.5 shrink-0 text-neon-cyan" />
            <span className="max-w-[9rem] truncate sm:max-w-none">{live.bowler}</span>
            <span className="text-slate-500">bowling</span>
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-start gap-2 sm:gap-3">
          <span className="mt-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">This over</span>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Deliveries in the current over">
            {live.thisOver.length > 0 ? (
              live.thisOver.map((ball) => <BallChip key={ball.seq} ball={ball} />)
            ) : (
              <span className="mt-1 text-xs text-slate-500">New over — first ball coming up.</span>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-white/[0.06] pt-3 text-[11px] text-slate-400">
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
