import { useCallback, useEffect, useRef, useState, type ComponentType, type SVGProps } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'framer-motion';
import { api, ApiError } from './lib/api';
import { useLiveMatch } from './hooks/useLiveMatch';
import { useTheme } from './lib/theme';
import {
  disablePushSubscription,
  notificationPermission,
  notificationsSupported,
  requestWicketNotifications,
  setWicketNotificationsEnabled,
  showWicketNotification,
  syncPushSubscription,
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
import { StatsPanel } from './components/StatsPanel';
import { SummaryCard } from './components/SummaryCard';
import { Spinner } from './components/SectionCard';
import { WelcomeScreen } from './components/WelcomeScreen';
import {
  IconArrowRight,
  IconChart,
  IconChat,
  IconHome,
  IconQuestion,
  IconSparkles,
  IconTarget,
} from './components/icons';

type Screen = 'home' | 'predict' | 'ask' | 'stats' | 'chat';

interface NavItem {
  id: Screen;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'home', label: 'Home', icon: IconHome },
  { id: 'predict', label: 'Predict', icon: IconTarget },
  { id: 'ask', label: 'Ask', icon: IconQuestion },
  { id: 'stats', label: 'Stats', icon: IconChart },
  { id: 'chat', label: 'Chat', icon: IconChat },
];

const WELCOME_KEY = 'krikbuzz:welcome-seen:v1';

function welcomeAlreadySeen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(WELCOME_KEY) === '1';
  } catch {
    return false;
  }
}

function LoadingSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-live="polite">
      <span className="sr-only">Connecting to the live match centre…</span>
      <div className="card space-y-4 p-4 sm:p-6" aria-hidden="true">
        <div className="flex items-center justify-between">
          <div className="h-4 w-44 animate-pulse rounded bg-white/10" />
          <div className="h-6 w-20 animate-pulse rounded-full bg-white/10" />
        </div>
        <div className="flex items-center gap-3">
          <div className="h-14 w-14 animate-pulse rounded-2xl bg-white/10" />
          <div className="space-y-2">
            <div className="h-4 w-36 animate-pulse rounded bg-white/10" />
            <div className="h-3 w-28 animate-pulse rounded bg-white/5" />
          </div>
        </div>
        <div className="flex items-end justify-between gap-4">
          <div className="h-12 w-36 animate-pulse rounded bg-white/10" />
          <div className="h-20 w-24 animate-pulse rounded-t-full bg-white/5" />
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-16 animate-pulse rounded-2xl bg-white/5" />
          ))}
        </div>
      </div>
      <div className="card space-y-3 p-4" aria-hidden="true">
        <div className="h-4 w-36 animate-pulse rounded bg-white/10" />
        <div className="grid grid-cols-3 gap-2">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-16 animate-pulse rounded-2xl bg-white/5" />
          ))}
        </div>
      </div>
      <p className="flex items-center justify-center gap-2 pt-2 text-xs text-slate-500">
        <Spinner className="h-3.5 w-3.5" /> Loading the live match centre…
      </p>
    </div>
  );
}

function SidebarNav({ screen, onSelect }: { screen: Screen; onSelect: (screen: Screen) => void }) {
  return (
    <nav aria-label="Desktop sections" className="mt-5 flex flex-col gap-1.5">
      {NAV_ITEMS.map((item) => {
        const active = screen === item.id;
        const Icon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            aria-current={active ? 'page' : undefined}
            className={`flex min-h-[48px] w-full items-center gap-3 rounded-2xl px-3.5 py-2.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
              active
                ? 'grad-bg text-white shadow-[0_14px_30px_-16px_rgba(124,92,255,0.95)]'
                : 'text-slate-400 hover:bg-white/5 hover:text-white'
            }`}
          >
            <Icon className="h-5 w-5" />
            {item.label}
            {active ? <span className="ml-auto h-1.5 w-1.5 rounded-full bg-white/90" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </nav>
  );
}

function BottomNav({ screen, onSelect }: { screen: Screen; onSelect: (screen: Screen) => void }) {
  return (
    <nav
      aria-label="Primary"
      className="bottom-nav fixed inset-x-0 bottom-0 z-40 border-t border-white/[0.08] bg-pitch-950/85 backdrop-blur-2xl lg:hidden"
    >
      <ul className="mx-auto flex max-w-lg items-end justify-around px-2 pt-1.5">
        {NAV_ITEMS.map((item) => {
          const active = screen === item.id;
          const raised = item.id === 'ask';
          const Icon = item.icon;
          return (
            <li key={item.id} className="flex-1">
              <button
                type="button"
                onClick={() => onSelect(item.id)}
                aria-current={active ? 'page' : undefined}
                aria-label={`${item.label} screen`}
                className={`flex min-h-[56px] w-full flex-col items-center justify-center gap-0.5 rounded-2xl px-1 pb-1 pt-1.5 text-[10px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan ${
                  active ? 'text-white' : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {raised ? (
                  <span
                    className={`grad-bg -mt-7 flex h-14 w-14 items-center justify-center rounded-full text-white shadow-[0_16px_34px_-12px_rgba(124,92,255,0.95)] ring-4 ring-pitch-950 ${
                      active ? 'scale-105' : ''
                    }`}
                  >
                    <Icon className="h-6 w-6" />
                  </span>
                ) : (
                  <Icon className={`h-5 w-5 ${active ? 'text-neon-cyan' : ''}`} />
                )}
                <span className={raised ? 'mt-0.5' : ''}>{item.label}</span>
                <span
                  aria-hidden="true"
                  className={`mt-0.5 h-1 w-5 rounded-full grad-bg transition-opacity ${active && !raised ? 'opacity-100' : 'opacity-0'}`}
                />
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function SignInGate({
  title,
  description,
  actionLabel,
  onSignIn,
}: {
  title: string;
  description: string;
  actionLabel: string;
  onSignIn: () => void;
}) {
  return (
    <section
      className="card card-pad mx-auto max-w-md py-10 text-center"
      aria-labelledby="signin-gate-title"
    >
      <span
        className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-neon-cyan/10 text-neon-cyan"
        aria-hidden="true"
      >
        <IconSparkles className="h-6 w-6" />
      </span>
      <h2 id="signin-gate-title" className="mt-3 font-display text-xl font-bold text-white">
        {title}
      </h2>
      <p className="mx-auto mt-2 max-w-xs text-xs leading-relaxed text-slate-400">{description}</p>
      <button type="button" onClick={onSignIn} className="btn btn-primary mt-5">
        {actionLabel}
      </button>
    </section>
  );
}

function NextOverPromo({ onOpen }: { onOpen: () => void }) {
  return (
    <section className="card card-pad relative overflow-hidden">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-10 -top-12 h-40 w-40 rounded-full bg-neon-lime/20 blur-3xl"
      />
      <div className="relative">
        <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-neon-lime">Predictions open</p>
        <h2 className="mt-1 font-display text-xl font-semibold text-white sm:text-2xl">
          Call the next over. <span className="grad-text">10 / 3 / 0 pts.</span>
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-slate-400">
          Pick the run range for the upcoming over before it starts. Exact bucket earns 10 points, an adjacent
          bucket earns 3, anything else 0. One pick per over, locked by the server.
        </p>
        <button type="button" onClick={onOpen} className="btn btn-primary mt-4 w-full sm:w-auto">
          Open predictions
          <IconArrowRight className="h-4 w-4" />
        </button>
      </div>
    </section>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [notifySupported] = useState<boolean>(() => notificationsSupported());
  const [notifyEnabled, setNotifyEnabled] = useState<boolean>(() => wicketNotificationsActive());
  const [screen, setScreen] = useState<Screen>('home');
  const [showWelcome, setShowWelcome] = useState<boolean>(() => !welcomeAlreadySeen());
  const { theme, toggleTheme } = useTheme();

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

  // Once signed in with notifications allowed, register this browser for server Web Push.
  useEffect(() => {
    if (!notifyEnabled || !session?.token) return;
    void syncPushSubscription(session.token);
  }, [notifyEnabled, session?.token]);

  async function handleToggleNotifications(): Promise<void> {
    if (!notifySupported) return;
    if (notifyEnabled) {
      setWicketNotificationsEnabled(false);
      setNotifyEnabled(false);
      void disablePushSubscription(session?.token ?? null);
      return;
    }
    const permission = notificationPermission();
    if (permission === 'granted') {
      setWicketNotificationsEnabled(true);
      setNotifyEnabled(true);
      void syncPushSubscription(session?.token ?? null);
      return;
    }
    if (permission === 'denied') return;
    const result = await requestWicketNotifications();
    setNotifyEnabled(result === 'granted');
    if (result === 'granted') void syncPushSubscription(session?.token ?? null);
  }

  const handleAuthSuccess = useCallback((next: Session): void => {
    saveSession(next);
    setSession(next);
    setAuthMode(null);
  }, []);

  const closeAuth = useCallback(() => setAuthMode(null), []);

  function handleSignOut(): void {
    const token = session?.token ?? null;
    void disablePushSubscription(token);
    clearSession();
    setSession(null);
  }

  function handleEnter(): void {
    try {
      window.localStorage.setItem(WELCOME_KEY, '1');
    } catch {
      // Ignore storage failures; the welcome just closes for this tab.
    }
    setShowWelcome(false);
  }

  const openAuth = useCallback(() => setAuthMode('login'), []);
  const selectScreen = useCallback((next: Screen) => {
    setScreen(next);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const header = (
    <Header
      user={session?.user ?? null}
      status={state.status}
      notifySupported={notifySupported}
      notifyEnabled={notifyEnabled}
      theme={theme}
      onToggleTheme={toggleTheme}
      onToggleNotifications={() => void handleToggleNotifications()}
      onSignIn={openAuth}
      onSignOut={handleSignOut}
    />
  );

  if (!state.hydrated) {
    const failed = Boolean(state.error) || state.status === 'offline';
    return (
      <MotionConfig reducedMotion="user">
        <div className="app-shell">
          {showWelcome ? <WelcomeScreen onEnter={handleEnter} /> : null}
          {header}
          <main className="mx-auto w-full max-w-3xl space-y-4 px-4 pb-16 pt-4">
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

  const liveBoard = (
    <LeaderboardPanel
      all={state.leaderboardAll}
      cycle={state.leaderboardCycle}
      currentUserId={session?.user.id}
    />
  );

  const predictionPanel = (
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
  );

  const askPanel = <AskPanel offline={offline} />;
  const chatPanel = (
    <ChatPanel
      messages={state.chat}
      user={session?.user ?? null}
      token={session?.token ?? null}
      offline={offline}
      onRequireAuth={openAuth}
      onUnauthorized={handleUnauthorized}
      onMessageSent={stream.addChatMessage}
    />
  );

  let activeScreen: JSX.Element;
  if (screen === 'predict') {
    activeScreen = (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <IconTarget className="h-5 w-5 text-neon-lime" />
          <h1 className="font-display text-2xl font-semibold tracking-wide text-white">Predict</h1>
        </div>
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] xl:items-start">
          {predictionPanel}
          {liveBoard}
        </div>
      </div>
    );
  } else if (screen === 'ask') {
    activeScreen = (
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex items-center gap-2">
          <IconSparkles className="h-5 w-5 text-neon-cyan" />
          <h1 className="font-display text-2xl font-semibold tracking-wide text-white">Ask the match</h1>
        </div>
        {session ? (
          askPanel
        ) : (
          <SignInGate
            title="Sign in to ask the match"
            description="Guests can follow the live score for free. Sign in to ask grounded questions with proof from the ball-by-ball data."
            actionLabel="Sign in to ask"
            onSignIn={openAuth}
          />
        )}
      </div>
    );
  } else if (screen === 'stats') {
    activeScreen = (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <IconChart className="h-5 w-5 text-neon-cyan" />
          <h1 className="font-display text-2xl font-semibold tracking-wide text-white">Live stats</h1>
        </div>
        <StatsPanel live={state.live} balls={state.balls} offline={offline} />
        <SummaryCard summaries={state.summaries} />
      </div>
    );
  } else if (screen === 'chat') {
    activeScreen = (
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex items-center gap-2">
          <IconChat className="h-5 w-5 text-neon-pink" />
          <h1 className="font-display text-2xl font-semibold tracking-wide text-white">Fan chat</h1>
        </div>
        {chatPanel}
      </div>
    );
  } else {
    activeScreen = (
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] xl:items-start">
        <div className="space-y-4">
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
          <CommentaryFeed balls={state.balls} />
        </div>
        <div className="space-y-4">
          <NextOverPromo onOpen={() => selectScreen('predict')} />
          <SummaryCard summaries={state.summaries} />
        </div>
      </div>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div className="app-shell">
        {showWelcome ? <WelcomeScreen onEnter={handleEnter} /> : null}

        <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-white/[0.06] bg-pitch-950/65 px-4 pb-6 pt-6 backdrop-blur-2xl lg:flex">
          <p className="px-3 font-display text-[11px] font-semibold uppercase tracking-[0.22em] text-slate-500">
            Match centre
          </p>
          <SidebarNav screen={screen} onSelect={selectScreen} />
          <div className="mt-auto rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3.5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-neon-cyan">Always live</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Demo T20 loops forever, one ball every 2.5 seconds.
            </p>
          </div>
        </aside>

        <div className="lg:pl-60">
          {header}
          <main className="mx-auto w-full max-w-6xl space-y-4 px-4 pb-28 pt-4 sm:px-6 lg:px-8 lg:pb-14">
            <ConnectionBanner status={state.status} savedAt={state.savedAt} onRetry={stream.reconnectNow} />
            {state.wsError ? (
              <p role="alert" className="rounded-2xl border border-neon-pink/30 bg-neon-pink/10 px-3 py-2 text-xs text-neon-pink">
                Live stream error: {state.wsError}
              </p>
            ) : null}
            {state.recap ? <RecapBanner recap={state.recap} onDismiss={stream.dismissRecap} /> : null}

            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={screen}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.22, ease: 'easeOut' }}
              >
                {activeScreen}
              </motion.div>
            </AnimatePresence>

            <footer className="pt-2 text-center text-[10px] leading-relaxed text-slate-500">
              Krikbuzz Live · Demo T20 loops forever, one ball every 2.5s · AI commentary and summaries stay
              grounded in the ball-by-ball data.
            </footer>
          </main>
        </div>

        <BottomNav screen={screen} onSelect={selectScreen} />

        {authMode ? (
          <AuthModal initialMode={authMode} onClose={closeAuth} onSuccess={handleAuthSuccess} />
        ) : null}
      </div>
    </MotionConfig>
  );
}
