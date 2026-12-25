import { useCallback, useEffect, useReducer, useRef } from 'react';
import { DEMO_MATCH_ID, type ChatMessage, type WsServerEvent } from '@krikbuzz/shared';
import { api, ApiError, buildWsUrl, errorMessage } from '../lib/api';
import { createInitialLiveState, liveReducer, type LiveState } from '../lib/liveState';
import { loadOfflineSnapshot, saveOfflineSnapshot } from '../lib/storage';

export interface UseLiveMatchOptions {
  token: string | null;
  onUnauthorized?: () => void;
  matchId?: string;
}

export interface UseLiveMatchResult {
  state: LiveState;
  dismissRecap: () => void;
  refreshPredictions: () => Promise<void>;
  addChatMessage: (message: ChatMessage) => void;
  reconnectNow: () => void;
}

const PING_INTERVAL_MS = 5000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8000;

/**
 * Connects a browser tab to one live match:
 *  - REST bootstrap for match, chat and leaderboard snapshots
 *  - WebSocket stream with since=lastSeq on every reconnect (server replays missed balls)
 *  - presence stats + latency pings (ping/pong)
 *  - offline scorecard persistence in localStorage
 *
 * All event reduction happens in the pure `liveReducer`, so this hook only deals with I/O.
 */
export function useLiveMatch(options: UseLiveMatchOptions): UseLiveMatchResult {
  const matchId = options.matchId ?? DEMO_MATCH_ID;
  const [state, dispatch] = useReducer(liveReducer, undefined, createInitialLiveState);
  const [reconnectTick, bumpReconnectTick] = useReducer((value: number) => value + 1, 0);
  const [bootstrapTick, bumpBootstrapTick] = useReducer((value: number) => value + 1, 0);

  const stateRef = useRef<LiveState>(state);
  const tokenRef = useRef<string | null>(options.token);
  const lastSeqRef = useRef(state.lastSeq);
  const unauthorizedRef = useRef(options.onUnauthorized);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    tokenRef.current = options.token;
  }, [options.token]);
  useEffect(() => {
    lastSeqRef.current = state.lastSeq;
  }, [state.lastSeq]);
  useEffect(() => {
    unauthorizedRef.current = options.onUnauthorized;
  }, [options.onUnauthorized]);

  // ------------------------------------------------------------ initial REST bootstrap
  useEffect(() => {
    let cancelled = false;
    async function loadInitial(): Promise<void> {
      dispatch({ type: 'error', message: null });
      const [matchResult, chatResult, allResult, cycleResult] = await Promise.allSettled([
        api.getMatch(matchId),
        api.getChat(matchId),
        api.getLeaderboard(matchId, 'all'),
        api.getLeaderboard(matchId, 'cycle'),
      ]);
      if (cancelled) return;

      if (matchResult.status === 'fulfilled') {
        dispatch({ type: 'hydrate', match: matchResult.value.match });
      } else {
        const cached = loadOfflineSnapshot();
        if (cached) dispatch({ type: 'offline_snapshot', snapshot: cached });
        else dispatch({ type: 'error', message: errorMessage(matchResult.reason) });
      }
      if (chatResult.status === 'fulfilled') {
        dispatch({ type: 'chat_snapshot', messages: chatResult.value.messages });
      }
      if (allResult.status === 'fulfilled') {
        dispatch({ type: 'leaderboard_snapshot', board: allResult.value });
      }
      if (cycleResult.status === 'fulfilled') {
        dispatch({ type: 'leaderboard_snapshot', board: cycleResult.value });
      }
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, [matchId, bootstrapTick]);

  // ------------------------------------------------------------ WebSocket + reconnect
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let attempt = 0;
    let hasConnected = false;

    const refreshAux = (): void => {
      void Promise.allSettled([
        api.getMatch(matchId).then((result) => {
          if (!disposed) dispatch({ type: 'hydrate', match: result.match });
        }),
        api.getChat(matchId).then((result) => {
          if (!disposed) dispatch({ type: 'chat_snapshot', messages: result.messages });
        }),
        api.getLeaderboard(matchId, 'all').then((result) => {
          if (!disposed) dispatch({ type: 'leaderboard_snapshot', board: result });
        }),
        api.getLeaderboard(matchId, 'cycle').then((result) => {
          if (!disposed) dispatch({ type: 'leaderboard_snapshot', board: result });
        }),
      ]);
    };

    const clearReconnectTimer = (): void => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (): void => {
      if (disposed || reconnectTimer !== null) return;
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 4));
      const jitter = Math.floor(Math.random() * 250);
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay + jitter);
    };

    const sendPing = (activeSocket: WebSocket): void => {
      if (activeSocket.readyState !== WebSocket.OPEN) return;
      try {
        activeSocket.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      } catch {
        // The close handler takes care of reconnecting.
      }
    };

    const connect = (): void => {
      if (disposed) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        dispatch({ type: 'connection', status: 'offline' });
        return;
      }

      let nextSocket: WebSocket;
      try {
        nextSocket = new WebSocket(buildWsUrl(matchId, lastSeqRef.current));
      } catch {
        dispatch({ type: 'socket_closed' });
        scheduleReconnect();
        return;
      }
      socket = nextSocket;

      nextSocket.onopen = () => {
        if (disposed) {
          nextSocket.close();
          return;
        }
        const reconnect = hasConnected || lastSeqRef.current > 0;
        hasConnected = true;
        attempt = 0;
        dispatch({ type: 'socket_open', reconnect });
        try {
          nextSocket.send(JSON.stringify({ type: 'subscribe_stats' }));
        } catch {
          // ignore: close handler will reconnect
        }
        sendPing(nextSocket);
        pingTimer = setInterval(() => sendPing(nextSocket), PING_INTERVAL_MS);
      };

      nextSocket.onmessage = (messageEvent) => {
        if (disposed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(messageEvent.data));
        } catch {
          return;
        }
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof (parsed as { type?: unknown }).type !== 'string'
        ) {
          return;
        }
        const event = parsed as WsServerEvent;
        dispatch({ type: 'ws', event });
        if (event.type === 'resumed') refreshAux();
      };

      nextSocket.onerror = () => {
        // Browsers follow an error with a close event; reconnect is handled there.
      };

      nextSocket.onclose = () => {
        if (disposed || socket !== nextSocket) return;
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        socket = null;
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        dispatch({ type: 'socket_closed', offline });
        if (!offline) scheduleReconnect();
      };
    };

    const handleOnline = (): void => {
      if (disposed) return;
      clearReconnectTimer();
      if (socket && socket.readyState <= WebSocket.OPEN) {
        // Already connecting or connected; make sure state reflects we're back.
        if (stateRef.current.status === 'offline') dispatch({ type: 'connection', status: 'reconnecting' });
        return;
      }
      attempt = 0;
      dispatch({ type: 'connection', status: 'reconnecting' });
      connect();
    };

    const handleOffline = (): void => {
      if (disposed) return;
      dispatch({ type: 'connection', status: 'offline' });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    connect();

    return () => {
      disposed = true;
      clearReconnectTimer();
      if (pingTimer !== null) clearInterval(pingTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close(1000, 'leaving');
        } catch {
          // ignore
        }
        socket = null;
      }
    };
  }, [matchId, reconnectTick]);

  // ------------------------------------------------------------ predictions for the signed-in fan
  const refreshPredictions = useCallback(async (): Promise<void> => {
    const token = tokenRef.current;
    if (!token) {
      dispatch({
        type: 'predictions_snapshot',
        snapshot: { cycleId: stateRef.current.live?.cycleId ?? 0, predictions: [] },
      });
      return;
    }
    try {
      const result = await api.getMyPredictions(matchId, token);
      dispatch({ type: 'predictions_snapshot', snapshot: result });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) unauthorizedRef.current?.();
    }
  }, [matchId]);

  const cycleId = state.live?.cycleId;
  const settlement = state.settlement;
  useEffect(() => {
    void refreshPredictions();
  }, [refreshPredictions, options.token, cycleId, settlement]);

  // ------------------------------------------------------------ offline scorecard cache
  useEffect(() => {
    if (!state.hydrated || !state.match || !state.live) return;
    const savedAt = state.status === 'offline' && state.savedAt ? state.savedAt : new Date().toISOString();
    saveOfflineSnapshot({
      savedAt,
      lastSeq: state.lastSeq,
      match: { ...state.match, state: state.live, summaries: state.summaries },
      summaries: state.summaries,
      balls: state.balls.slice(-40),
      leaderboardAll: state.leaderboardAll,
      leaderboardCycle: state.leaderboardCycle,
      chat: state.chat.slice(-30),
    });
  }, [
    state.hydrated,
    state.match,
    state.live,
    state.summaries,
    state.balls,
    state.lastSeq,
    state.status,
    state.savedAt,
    state.leaderboardAll,
    state.leaderboardCycle,
    state.chat,
  ]);

  const dismissRecap = useCallback(() => dispatch({ type: 'dismiss_recap' }), []);
  const addChatMessage = useCallback(
    (message: ChatMessage) => dispatch({ type: 'chat_message', message }),
    [],
  );
  const reconnectNow = useCallback(() => {
    bumpReconnectTick();
    bumpBootstrapTick();
  }, []);

  return { state, dismissRecap, refreshPredictions, addChatMessage, reconnectNow };
}
