import { useEffect, useState } from 'react';
import { DEMO_MATCH_ID, type Bucket, type MatchState, type Prediction } from '@krikbuzz/shared';
import { api, ApiError } from '../lib/api';
import { BUCKET_HINTS, BUCKET_LABELS, BUCKET_POINTS } from '../lib/format';
import type { PredictionsSnapshot, SettlementInfo } from '../lib/liveState';
import { EmptyState, SectionCard, Spinner } from './SectionCard';
import { IconTarget } from './icons';

const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

export interface PredictionPanelProps {
  matchId?: string;
  live: MatchState | null;
  myPredictions: PredictionsSnapshot | null;
  settlement: SettlementInfo | null;
  token: string | null;
  offline: boolean;
  onRequireAuth: () => void;
  onUnauthorized: () => void;
  refreshPredictions: () => Promise<void>;
}

function pointsBadge(points: number | null) {
  if (points === null) return { label: 'Pending', className: 'border border-white/10 bg-white/5 text-slate-400' };
  if (points === 10) return { label: '+10 pts', className: 'border border-neon-lime/40 bg-neon-lime/15 text-neon-lime' };
  if (points === 3) return { label: '+3 pts', className: 'border border-neon-cyan/40 bg-neon-cyan/10 text-neon-cyan' };
  return { label: '+0 pts', className: 'border border-white/10 bg-white/5 text-slate-400' };
}

function predictionFor(
  predictions: Prediction[] | undefined,
  match: { cycleId: number; innings: number; over: number },
): Prediction | undefined {
  return predictions?.find(
    (item) => item.cycleId === match.cycleId && item.innings === match.innings && item.over === match.over,
  );
}

export function PredictionPanel({
  matchId = DEMO_MATCH_ID,
  live,
  myPredictions,
  settlement,
  token,
  offline,
  onRequireAuth,
  onUnauthorized,
  refreshPredictions,
}: PredictionPanelProps) {
  const target = live?.nextPrediction ?? null;
  const targetKey = target && live ? `${live.cycleId}-${target.innings}-${target.over}` : 'none';
  const [selected, setSelected] = useState<Bucket | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelected(null);
    setError(null);
  }, [targetKey]);

  const predictions = myPredictions?.predictions;
  const existing =
    target && live
      ? predictionFor(predictions, { cycleId: live.cycleId, innings: target.innings, over: target.over })
      : undefined;

  const settledPick = settlement
    ? predictionFor(predictions, {
        cycleId: settlement.cycleId,
        innings: settlement.innings,
        over: settlement.over,
      })
    : undefined;

  async function handleSubmit(): Promise<void> {
    if (!token) {
      onRequireAuth();
      return;
    }
    if (!live || !target || !selected || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.createPrediction(
        matchId,
        { innings: target.innings, over: target.over, bucket: selected },
        token,
      );
      setSelected(null);
      await refreshPredictions();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onUnauthorized();
          return;
        }
        if (err.status === 409) void refreshPredictions();
        if (err.code === 'OVER_LOCKED') setError('That over has already started — predictions are locked.');
        else if (err.code === 'PREDICTION_NOT_OPEN') setError('That over is not open for predictions yet.');
        else if (err.code === 'PREDICTIONS_CLOSED') setError('Predictions are closed for this innings.');
        else if (err.code === 'PREDICTION_EXISTS') setError('You have already predicted this over.');
        else setError(err.message);
      } else {
        setError('Network error — your pick was not saved. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  const picks = predictions ? [...predictions].reverse() : [];

  return (
    <SectionCard
      title="Predict the over"
      subtitle="Call the run range for the next over. Exact bucket = 10 pts, adjacent = 3 pts, otherwise 0. One pick per over, locked when that over starts."
      icon={<IconTarget className="h-4 w-4 text-neon-lime" />}
      action={
        token && myPredictions ? (
          <span className="badge border border-white/10 bg-white/5 text-slate-400">{picks.length} picks</span>
        ) : null
      }
    >
      {!live ? (
        <EmptyState>Loading match state…</EmptyState>
      ) : (
        <div className="space-y-4">
          {settlement ? (
            <div
              role="status"
              className="rounded-xl border border-neon-cyan/20 bg-neon-cyan/[0.05] px-3 py-2 text-xs text-slate-200"
            >
              <span className="font-semibold text-neon-cyan">Over {settlement.over} settled:</span>{' '}
              {settlement.runs} {settlement.runs === 1 ? 'run' : 'runs'} ({BUCKET_LABELS[settlement.bucket]}).
              {settledPick ? (
                settledPick.points !== null ? (
                  <>
                    {' '}
                    Your pick ({BUCKET_LABELS[settledPick.bucket]}) earned{' '}
                    <span className="font-semibold text-neon-lime">{settledPick.points} pts</span>.
                  </>
                ) : (
                  ' Settling your pick…'
                )
              ) : token ? (
                ' You had no pick on this over.'
              ) : null}
            </div>
          ) : null}

          {target ? (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-display text-sm font-semibold text-white">
                  Next up: Innings {target.innings} · Over {target.over}
                </p>
                <span className="text-[11px] text-slate-400">Locks when over {target.over} begins</span>
              </div>

              {existing ? (
                <div className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-neon-lime/30 bg-neon-lime/[0.08] px-3.5 py-3">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-neon-lime">Your locked pick</p>
                    <p className="mt-0.5 font-display text-xl font-bold text-white">
                      {BUCKET_LABELS[existing.bucket]}
                    </p>
                  </div>
                  <span className={`badge ${pointsBadge(existing.points).className}`}>
                    {pointsBadge(existing.points).label}
                  </span>
                </div>
              ) : (
                <>
                  <div className="mt-3 grid grid-cols-3 gap-2" role="group" aria-label="Predicted run range">
                    {BUCKETS.map((bucket) => {
                      const active = selected === bucket;
                      return (
                        <button
                          key={bucket}
                          type="button"
                          aria-pressed={active}
                          disabled={submitting || offline}
                          onClick={() => {
                            setSelected(bucket);
                            setError(null);
                          }}
                          title={BUCKET_POINTS[bucket]}
                          className={`min-h-[84px] rounded-2xl border px-2 py-3 text-center transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan focus-visible:ring-offset-2 focus-visible:ring-offset-pitch-900 disabled:cursor-not-allowed disabled:opacity-50 ${
                            active
                              ? 'grad-bg border-transparent text-white shadow-[0_16px_32px_-16px_rgba(124,92,255,0.95)]'
                              : 'border-white/10 bg-white/[0.03] text-slate-200 hover:border-neon-cyan/40 hover:bg-white/[0.06]'
                          }`}
                        >
                          <span className="block font-display text-base font-bold tracking-wide sm:text-lg">{BUCKET_LABELS[bucket]}</span>
                          <span className={`mt-1 block text-[10px] font-semibold uppercase tracking-wider ${active ? 'text-white/85' : 'text-slate-400'}`}>
                            {BUCKET_HINTS[bucket]}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2 text-[11px] text-slate-500">
                    {selected ? BUCKET_POINTS[selected] : 'Pick a range to see its points.'}
                  </p>
                </>
              )}

              {!existing ? (
                <button
                  type="button"
                  onClick={() => {
                    if (!token) onRequireAuth();
                    else void handleSubmit();
                  }}
                  disabled={token ? submitting || !selected || offline : false}
                  className="btn btn-primary mt-3 w-full"
                >
                  {submitting ? <Spinner /> : null}
                  {!token
                    ? 'Sign in to lock your pick'
                    : offline
                      ? 'Offline — predictions unavailable'
                      : submitting
                        ? 'Locking pick…'
                        : selected
                          ? `Lock pick · ${BUCKET_LABELS[selected]}`
                          : 'Choose a range above'}
                </button>
              ) : null}
              {!token && !existing && !offline ? (
                <p className="mt-2 text-center text-[11px] text-slate-500">
                  Sign in to compete on the live leaderboard.
                </p>
              ) : null}
              {error ? (
                <p role="alert" className="mt-2 rounded-lg border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-neon-pink">
                  {error}
                </p>
              ) : null}
            </div>
          ) : (
            <EmptyState>No over is open for predictions right now. The next window opens after the innings break.</EmptyState>
          )}

          <div className="border-t border-white/5 pt-3">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">My picks this cycle</h3>
            {!token ? (
              <p className="mt-2 text-xs text-slate-400">
                Sign in to save picks, earn points and appear on the live leaderboard.
              </p>
            ) : !myPredictions ? (
              <p className="mt-2 text-xs text-slate-500">Loading your picks…</p>
            ) : picks.length === 0 ? (
              <div className="mt-2">
                <EmptyState>No picks yet this cycle. Choose a range for the next over above.</EmptyState>
              </div>
            ) : (
              <ul className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1" aria-label="My predictions this cycle">
                {picks.map((prediction) => {
                  const badge = pointsBadge(prediction.points);
                  return (
                    <li
                      key={prediction.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-1.5 text-xs"
                    >
                      <span className="text-slate-300">
                        Inn {prediction.innings} · Over {prediction.over} ·{' '}
                        <span className="font-semibold text-white">{BUCKET_LABELS[prediction.bucket]}</span>
                      </span>
                      <span className={`badge ${badge.className}`}>{badge.label}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </SectionCard>
  );
}
