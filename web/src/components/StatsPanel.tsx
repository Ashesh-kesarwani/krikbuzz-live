import { useEffect, useMemo, useState } from 'react';
import { DEMO_MATCH_ID, formatOvers, runRateOf, type Ball, type MatchState } from '@krikbuzz/shared';
import { api } from '../lib/api';
import { EmptyState, SectionCard, Spinner } from './SectionCard';
import { IconChart } from './icons';

interface OverPoint {
  over: number;
  runs: number;
  cumulativeRuns: number;
  cumulativeBalls: number;
  runRate: number;
}

interface BatterRow {
  name: string;
  runs: number;
  balls: number;
  strikeRate: number;
  fours: number;
  sixes: number;
}

interface BowlerRow {
  name: string;
  balls: number;
  runs: number;
  wickets: number;
  economy: number;
}

interface InningsStats {
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: number;
  overPoints: OverPoint[];
  batters: BatterRow[];
  bowlers: BowlerRow[];
}

function computeInnings(balls: Ball[]): InningsStats {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let extras = 0;

  const overRuns = new Map<number, number>();
  const overBalls = new Map<number, number>();
  const batters = new Map<string, BatterRow>();
  const bowlers = new Map<string, BowlerRow>();

  for (const ball of balls) {
    runs += ball.totalRuns;
    extras += ball.extraRuns;
    if (ball.wicket) wickets += 1;
    if (ball.legal) legalBalls += 1;

    overRuns.set(ball.over, (overRuns.get(ball.over) ?? 0) + ball.totalRuns);
    overBalls.set(ball.over, (overBalls.get(ball.over) ?? 0) + (ball.legal ? 1 : 0));

    const batter = batters.get(ball.batter) ?? {
      name: ball.batter,
      runs: 0,
      balls: 0,
      strikeRate: 0,
      fours: 0,
      sixes: 0,
    };
    batter.runs += ball.runsBat;
    if (ball.legal || ball.extraType === 'noball') batter.balls += 1;
    if (!ball.extraType && ball.runsBat === 4) batter.fours += 1;
    if (!ball.extraType && ball.runsBat === 6) batter.sixes += 1;
    batter.strikeRate = batter.balls > 0 ? Math.round((batter.runs / batter.balls) * 1000) / 10 : 0;
    batters.set(ball.batter, batter);

    const bowler = bowlers.get(ball.bowler) ?? { name: ball.bowler, balls: 0, runs: 0, wickets: 0, economy: 0 };
    bowler.runs += ball.totalRuns;
    if (ball.legal) bowler.balls += 1;
    if (ball.wicket) bowler.wickets += 1;
    bowler.economy = bowler.balls > 0 ? Math.round(((bowler.runs * 6) / bowler.balls) * 100) / 100 : 0;
    bowlers.set(ball.bowler, bowler);
  }

  let cumulativeRuns = 0;
  let cumulativeBalls = 0;
  const overNumbers = Array.from(overRuns.keys()).sort((a, b) => a - b);
  const overPoints: OverPoint[] = overNumbers.map((over) => {
    cumulativeRuns += overRuns.get(over) ?? 0;
    cumulativeBalls += overBalls.get(over) ?? 0;
    return {
      over,
      runs: overRuns.get(over) ?? 0,
      cumulativeRuns,
      cumulativeBalls,
      runRate: runRateOf(cumulativeRuns, cumulativeBalls),
    };
  });

  return {
    runs,
    wickets,
    legalBalls,
    extras,
    overPoints,
    batters: Array.from(batters.values())
      .sort((a, b) => b.runs - a.runs || b.strikeRate - a.strikeRate)
      .slice(0, 5),
    bowlers: Array.from(bowlers.values())
      .sort((a, b) => b.wickets - a.wickets || a.economy - b.economy)
      .slice(0, 5),
  };
}

function RunRateChart({ points }: { points: OverPoint[] }) {
  const width = 640;
  const height = 230;
  const padLeft = 42;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 34;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const rates = points.map((point) => point.runRate);
  const maxY = Math.max(6, Math.ceil(Math.max(...rates, 0) / 2) * 2 + 2);
  const minY = 0;

  const xOf = (index: number): number =>
    points.length <= 1 ? padLeft + innerW / 2 : padLeft + (index / (points.length - 1)) * innerW;
  const yOf = (value: number): number =>
    padTop + innerH - ((value - minY) / (maxY - minY)) * innerH;

  const line = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'} ${xOf(index).toFixed(1)} ${yOf(point.runRate).toFixed(1)}`)
    .join(' ');
  const area = `${line} L ${xOf(points.length - 1).toFixed(1)} ${(padTop + innerH).toFixed(1)} L ${xOf(0).toFixed(1)} ${(padTop + innerH).toFixed(1)} Z`;
  const ticks = [0, maxY / 2, maxY];
  const labelStep = Math.max(1, Math.ceil(points.length / 8));

  return (
    <div className="w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Run rate by over chart: ${points.length} overs, peaking at ${Math.max(...rates).toFixed(2)} runs per over`}
        className="h-auto w-full"
      >
        <defs>
          <linearGradient id="statsArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(var(--c-violet))" stopOpacity="0.38" />
            <stop offset="100%" stopColor="rgb(var(--c-orange))" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="statsLine" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="rgb(var(--c-violet))" />
            <stop offset="100%" stopColor="rgb(var(--c-orange))" />
          </linearGradient>
        </defs>

        {ticks.map((tick) => {
          const y = yOf(tick);
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="rgb(var(--c-ink))"
                strokeOpacity="0.08"
                strokeDasharray="4 6"
              />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="11" fill="rgb(var(--c-muted))">
                {tick.toFixed(0)}
              </text>
            </g>
          );
        })}

        <path d={area} fill="url(#statsArea)" />
        <path d={line} fill="none" stroke="url(#statsLine)" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />

        {points.map((point, index) => {
          const showLabel = index % labelStep === 0 || index === points.length - 1;
          return (
            <g key={point.over}>
              {points.length <= 24 ? (
                <circle cx={xOf(index)} cy={yOf(point.runRate)} r="3.2" fill="rgb(var(--c-orange))" stroke="rgb(var(--bg))" strokeWidth="1.5" />
              ) : null}
              {showLabel ? (
                <text x={xOf(index)} y={height - 12} textAnchor="middle" fontSize="11" fill="rgb(var(--c-muted))">
                  {point.over}
                </text>
              ) : null}
            </g>
          );
        })}
        <text x={width - padRight} y={height - 12} textAnchor="end" fontSize="10" fill="rgb(var(--c-muted))">
          over
        </text>
      </svg>
    </div>
  );
}

export interface StatsPanelProps {
  matchId?: string;
  live: MatchState | null;
  /** Recent balls already in client state — used as a fallback when offline / fetch fails. */
  balls: Ball[];
  offline: boolean;
}

/**
 * Live stats screen. Reads the full current cycle from the real
 * `GET /api/matches/:id/balls?since=...` endpoint and derives every number locally.
 */
export function StatsPanel({ matchId = DEMO_MATCH_ID, live, balls, offline }: StatsPanelProps) {
  const [fetched, setFetched] = useState<Ball[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [innings, setInnings] = useState<1 | 2>(() => live?.innings ?? 1);

  const cycleId = live?.cycleId ?? null;
  const cursor = live?.lastBall?.seq ?? live?.legalBalls ?? 0;

  useEffect(() => {
    if (!cycleId) return;
    let cancelled = false;
    const since = Math.max(0, cursor - 450);
    setLoading(true);
    api
      .getBalls(matchId, since)
      .then((result) => {
        if (cancelled) return;
        setFetched(result.balls);
        setError(null);
      })
      .catch(() => {
        if (cancelled) return;
        setError('Live stats could not refresh — showing the deliveries already on this device.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [matchId, cycleId, cursor, offline]);

  useEffect(() => {
    if (live) setInnings(live.innings);
  }, [live?.cycleId, live?.innings]);

  const cycleBalls = useMemo(() => {
    if (!cycleId) return [];
    const source = fetched && fetched.length > 0 ? fetched : balls;
    return source.filter((ball) => ball.cycleId === cycleId);
  }, [fetched, balls, cycleId]);

  const availableInnings = useMemo(() => {
    const set = new Set<1 | 2>();
    for (const ball of cycleBalls) set.add(ball.innings);
    if (live) set.add(live.innings);
    return Array.from(set).sort((a, b) => a - b);
  }, [cycleBalls, live]);

  const selectedBalls = useMemo(() => cycleBalls.filter((ball) => ball.innings === innings), [cycleBalls, innings]);
  const stats = useMemo(() => computeInnings(selectedBalls), [selectedBalls]);

  const currentTotals = live && innings === live.innings;

  return (
    <div className="space-y-4">
      <SectionCard
        title="Run-rate chart"
        subtitle="Cumulative run rate at the end of every over in this innings, straight from the ball-by-ball API."
        icon={<IconChart className="h-4 w-4 text-neon-cyan" />}
        action={
          <div
            className="inline-flex rounded-2xl border border-white/10 bg-pitch-950/50 p-1"
            role="group"
            aria-label="Innings for stats"
          >
            {availableInnings.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={innings === value}
                onClick={() => setInnings(value)}
                className={`min-h-[44px] rounded-xl px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                  innings === value ? 'grad-bg text-white shadow-[0_8px_20px_-10px_rgba(124,92,255,0.9)]' : 'text-slate-400 hover:text-white'
                }`}
              >
                Innings {value}
              </button>
            ))}
          </div>
        }
      >
        {error ? (
          <p role="status" className="mb-3 rounded-xl border border-neon-amber/25 bg-neon-amber/[0.07] px-3 py-2 text-xs text-neon-amber">
            {error}
          </p>
        ) : null}

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="glass-soft rounded-2xl px-3 py-2.5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Score</p>
            <p className="mt-0.5 font-display text-xl font-bold text-white">
              {currentTotals && live ? `${live.runs}/${live.wickets}` : `${stats.runs}/${stats.wickets}`}
            </p>
          </div>
          <div className="glass-soft rounded-2xl px-3 py-2.5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Overs</p>
            <p className="mt-0.5 font-display text-xl font-bold text-white">
              {currentTotals && live ? live.overs : formatOvers(stats.legalBalls)}
            </p>
          </div>
          <div className="glass-soft rounded-2xl px-3 py-2.5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Run rate</p>
            <p className="grad-text mt-0.5 font-display text-xl font-bold">
              {(currentTotals && live ? live.runRate : runRateOf(stats.runs, stats.legalBalls)).toFixed(2)}
            </p>
          </div>
          <div className="glass-soft rounded-2xl px-3 py-2.5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Extras</p>
            <p className="mt-0.5 font-display text-xl font-bold text-white">
              {currentTotals && live ? live.extras : stats.extras}
            </p>
          </div>
        </div>

        <div className="mt-4">
          {loading && !fetched ? (
            <div className="flex h-48 items-center justify-center gap-2 text-xs text-slate-400" role="status">
              <Spinner className="h-4 w-4" /> Loading ball-by-ball stats…
            </div>
          ) : stats.overPoints.length === 0 ? (
            <EmptyState>
              {selectedBalls.length === 0 && innings === 2
                ? 'Innings 2 has not started yet. The chart appears after the first over.'
                : 'The run-rate chart appears once the first over is bowled.'}
            </EmptyState>
          ) : (
            <RunRateChart points={stats.overPoints} />
          )}
        </div>
        {loading && fetched ? (
          <p className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-slate-500" role="status">
            <Spinner className="h-3 w-3" /> Refreshing after the latest ball…
          </p>
        ) : null}
      </SectionCard>

      <div className="grid gap-4 md:grid-cols-2">
        <SectionCard
          title="Top batters"
          subtitle="Most runs in this innings — computed from real deliveries."
          icon={<span className="font-display text-sm font-bold text-neon-lime">🏏</span>}
        >
          {stats.batters.length === 0 ? (
            <EmptyState>No batting data yet for this innings.</EmptyState>
          ) : (
            <ol className="space-y-2" aria-label="Top batters">
              {stats.batters.map((row, index) => (
                <li key={row.name} className="glass-soft flex items-center gap-3 rounded-2xl px-3 py-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 font-display text-xs font-bold text-slate-300">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-white">{row.name}</p>
                    <p className="text-[11px] text-slate-500">
                      {row.balls} balls · SR {row.strikeRate.toFixed(1)} · {row.fours}×4 · {row.sixes}×6
                    </p>
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className="grad-bg h-full rounded-full"
                        style={{ width: `${Math.max(4, (row.runs / Math.max(stats.batters[0]!.runs, 1)) * 100)}%` }}
                      />
                    </div>
                  </div>
                  <p className="shrink-0 text-right">
                    <span className="font-display text-xl font-bold text-white">{row.runs}</span>
                    <span className="ml-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">runs</span>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </SectionCard>

        <SectionCard
          title="Top bowlers"
          subtitle="Wickets first, then economy — straight from the same live deliveries."
          icon={<span className="font-display text-sm font-bold text-neon-pink">⚡</span>}
        >
          {stats.bowlers.length === 0 ? (
            <EmptyState>No bowling data yet for this innings.</EmptyState>
          ) : (
            <ol className="space-y-2" aria-label="Top bowlers">
              {stats.bowlers.map((row, index) => (
                <li key={row.name} className="glass-soft flex items-center gap-3 rounded-2xl px-3 py-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 font-display text-xs font-bold text-slate-300">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-white">{row.name}</p>
                    <p className="text-[11px] text-slate-500">
                      {formatOvers(row.balls)} overs · {row.runs} runs · Econ {row.economy.toFixed(2)}
                    </p>
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className="grad-bg h-full rounded-full"
                        style={{
                          width: `${Math.max(4, (row.wickets / Math.max(stats.bowlers[0]!.wickets || 1, 1)) * 100)}%`,
                        }}
                      />
                    </div>
                  </div>
                  <p className="shrink-0 text-right">
                    <span className="font-display text-xl font-bold text-white">{row.wickets}</span>
                    <span className="ml-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      {row.wickets === 1 ? 'wkt' : 'wkts'}
                    </span>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </SectionCard>
      </div>
    </div>
  );
}
