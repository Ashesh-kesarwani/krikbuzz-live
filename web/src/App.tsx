import { useCallback, useEffect, useRef, useState } from 'react';
import { MotionConfig } from 'framer-motion';
import { api, ApiError } from './lib/api';
import { useLiveMatch } from './hooks/useLiveMatch';
import {
  notificationPermission,
  notificationsSupported,
  requestWicketNotifications,
  setWicketNotificationsEnabled,
  showWicketNotification,
  wicketNotificationsActive,
} from './lib/notifications';
import { clearSession, loadSession, saveSession, type Session } from './lib/storage';
import { AskPanel } from './components/AskPanel';
import { AuthModal, type AuthMode } from './components/AuthModal';
import { ChatPanel } from './components/ChatPanel';
import { CommentaryFeed } from './components/CommentaryFeed';
import { ConnectionBanner } from './components/ConnectionBanner';
import { Header } from './components/Header';
import { LeaderboardPanel } from './components/LeaderboardPanel';
import { PredictionPanel } from './components/PredictionPanel';
import { RecapBanner } from './components/RecapBanner';
import { ScoreHero } from './components/ScoreHero';
import { SummaryCard } from './components/SummaryCard';
import { Spinner } from './components/SectionCard';

function LoadingSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-live="polite">
      <span className="sr-only">Connecting to the live match centre…</span>
      <div className="card space-y-4 p-4 sm:p-6" aria-hidden="true">
        <div className="flex items-center justify-between">
          <div className="h-4 w-44 animate-pulse rounded bg-white/10" />
          <div className="h-6 w-20 animate-pulse rounded-full bg-white/10" />
        </div>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-14 w-14 animate-pulse rounded-2xl bg-white/10" />
            <div className="space-y-2">
              <div className="h-4 w-36 animate-pulse rounded bg-white/10" />
              <div className="h-3 w-28 animate-pulse rounded bg-white/5" />
            </div>
          </div>
          <div className="h-12 w-28 animate-pulse rounded bg-white/10" />
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-14 animate-pulse rounded-xl bg-white/5" />
          ))}
        </div>
      </div>
      <div className="card space-y-3 p-4" aria-hidden="true">
        <div className="h-4 w-36 animate-pulse rounded bg-white/10" />
        <div className="grid grid-cols-3 gap-2">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-16 animate-pulse rounded-xl bg-white/5" />
          ))}
        </div>
      </div>
      <p className="flex items-center justify-center gap-2 pt-2 text-xs text-slate-500">
        <Spinner className="h-3.5 w-3.5" /> Loading the live match centre…
      </p>
    </div>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [notifySupported] = useState<boolean>(() => notificationsSupported());
  const [notifyEnabled, setNotifyEnabled] = useState<boolean>(() => wicketNotificationsActive());

  const handleUnauthorized = useCallback(() => {
    clearSession();
    setSession(null);
  }, []);

  const stream = useLiveMatch({ token: session?.token ?? null, onUnauthorized: handleUnauthorized });
  const { state } = stream;
  const offline = state.status === 'offline';

  // Restore and validate a persisted session once on load.
  useEffect(() => {
    const stored = loadSession();
    if (!stored) return;
    let cancelled = false;
    api
      .me(stored.token)
      .then(({ user }) => {
        if (cancelled) return;
        const same =
          user.id === stored.user.id &&
          user.email === stored.user.email &&
          user.name === stored.user.name &&
          user.role === stored.user.role;
        if (!same) {
          const next: Session = { token: stored.token, user };
          saveSession(next);
          setSession(next);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          clearSession();
          setSession(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the tab title in sync with the live score (handy when pinned / in a mobile tab).
  const live = state.live;
  useEffect(() => {
    if (!live) return;
    document.title = `${live.battingTeam.short} ${live.runs}/${live.wickets} (${live.overs}) · Krikbuzz Live`;
  }, [live]);

  // Wicket notifications: fire once per new live ball when the fan opted in.
  const prevBallSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!state.hydrated) return;
    const currentLive = state.live;
    const lastBall = currentLive?.lastBall ?? null;
    const seq = lastBall?.seq ?? 0;
    const previous = prevBallSeqRef.current;
    prevBallSeqRef.current = seq;
    if (previous === null || seq <= previous) return;
    if (lastBall?.wicket && currentLive && notifyEnabled) {
      void showWicketNotification(lastBall, currentLive);
    }
  }, [state.hydrated, state.live, notifyEnabled]);

  async function handleToggleNotifications(): Promise<void> {
    if (!notifySupported) return;
    if (notifyEnabled) {
      setWicketNotificationsEnabled(false);
      setNotifyEnabled(false);
      return;
    }
    const permission = notificationPermission();
    if (permission === 'granted') {
      setWicketNotificationsEnabled(true);
      setNotifyEnabled(true);
      return;
    }
    if (permission === 'denied') return;
    const result = await requestWicketNotifications();
    setNotifyEnabled(result === 'granted');
  }

  function handleAuthSuccess(next: Session): void {
    saveSession(next);
    setSession(next);
    setAuthMode(null);
  }

  function handleSignOut(): void {
    clearSession();
    setSession(null);
  }

  const openAuth = useCallback(() => setAuthMode('login'), []);

  const header = (
    <Header
      user={session?.user ?? null}
      status={state.status}
      notifySupported={notifySupported}
      notifyEnabled={notifyEnabled}
      onToggleNotifications={() => void handleToggleNotifications()}
      onSignIn={openAuth}
      onSignOut={handleSignOut}
    />
  );

  if (!state.hydrated) {
    const failed = Boolean(state.error) || state.status === 'offline';
    return (
      <MotionConfig reducedMotion="user">
        <div className="min-h-screen">
          {header}
          <main className="mx-auto max-w-3xl space-y-4 px-4 pb-16 pt-4">
            <ConnectionBanner status={state.status} savedAt={state.savedAt} onRetry={stream.reconnectNow} />
            {failed ? (
              <section className="card card-pad py-10 text-center" role="alert">
                <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-neon-cyan">Krikbuzz Live</p>
                <h1 className="mt-2 font-display text-2xl font-bold text-white">Match centre unavailable</h1>
                <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-slate-400">
                  {state.status === 'offline'
                    ? "You're offline and this device has no saved scorecard yet. Reconnect once and the latest scorecard will be stored for offline use."
                    : (state.error ?? 'We could not load the live match right now. Please try again.')}
                </p>
                <button type="button" onClick={stream.reconnectNow} className="btn btn-primary mt-5">
                  Try again
                </button>
              </section>
            ) : (
              <LoadingSkeleton />
            )}
          </main>
        </div>
      </MotionConfig>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-screen">
        {header}
        <main className="mx-auto max-w-6xl space-y-4 px-4 pb-16 pt-4">
          <ConnectionBanner status={state.status} savedAt={state.savedAt} onRetry={stream.reconnectNow} />
          {state.wsError ? (
            <p role="alert" className="rounded-xl border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-pink-200">
              Live stream error: {state.wsError}
            </p>
          ) : null}
          {state.recap ? <RecapBanner recap={state.recap} onDismiss={stream.dismissRecap} /> : null}

          <ScoreHero
            match={state.match}
            live={state.live}
            status={state.status}
            connectedFans={state.connectedFans}
            latencyMs={state.latencyMs}
            lastSeq={state.lastSeq}
            lastBallAt={state.lastBallAt}
            savedAt={state.savedAt}
          />

          <PredictionPanel
            live={state.live}
            myPredictions={state.myPredictions}
            settlement={state.settlement}
            token={session?.token ?? null}
            offline={offline}
            onRequireAuth={openAuth}
            onUnauthorized={handleUnauthorized}
            refreshPredictions={stream.refreshPredictions}
          />

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] lg:items-start">
            <div className="space-y-4">
              <CommentaryFeed balls={state.balls} />
              <AskPanel offline={offline} />
              <SummaryCard summaries={state.summaries} />
            </div>
            <div className="space-y-4">
              <LeaderboardPanel
                all={state.leaderboardAll}
                cycle={state.leaderboardCycle}
                currentUserId={session?.user.id}
              />
              <ChatPanel
                messages={state.chat}
                user={session?.user ?? null}
                token={session?.token ?? null}
                offline={offline}
                onRequireAuth={openAuth}
                onUnauthorized={handleUnauthorized}
                onMessageSent={stream.addChatMessage}
              />
            </div>
          </div>

          <footer className="pt-2 text-center text-[10px] leading-relaxed text-slate-600">
            Krikbuzz Live · Demo T20 loops forever, one ball every 2.5s · AI commentary and summaries stay grounded in
            the ball-by-ball data.
          </footer>
        </main>
        {authMode ? (
          <AuthModal initialMode={authMode} onClose={() => setAuthMode(null)} onSuccess={handleAuthSuccess} />
        ) : null}
      </div>
    </MotionConfig>
  );
}
