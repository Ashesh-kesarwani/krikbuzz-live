import type { Ball, ChatMessage, InningsSummary, LeaderboardEntry, MatchListItem, PublicUser } from '@krikbuzz/shared';

export interface Session {
  token: string;
  user: PublicUser;
}

export interface StoredLeaderboard {
  scope: 'all' | 'cycle';
  cycleId: number;
  leaderboard: LeaderboardEntry[];
}

/** Last known scorecard kept for offline / flaky-network visits. */
export interface OfflineSnapshot {
  savedAt: string;
  lastSeq: number;
  match: MatchListItem | null;
  summaries: InningsSummary[];
  balls: Ball[];
  leaderboardAll?: StoredLeaderboard | null;
  leaderboardCycle?: StoredLeaderboard | null;
  chat?: ChatMessage[];
}

const SESSION_KEY = 'krikbuzz:session:v1';
const SNAPSHOT_KEY = 'krikbuzz:offline-scorecard:v1';
const NOTIFY_KEY = 'krikbuzz:notifications:v1';

function readJson(key: string): unknown {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be full or blocked (private mode); the app still works without persistence.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function loadSession(): Session | null {
  const raw = readJson(SESSION_KEY);
  if (!isRecord(raw) || typeof raw.token !== 'string' || !isRecord(raw.user)) return null;
  const user = raw.user;
  if (
    typeof user.id !== 'string' ||
    typeof user.email !== 'string' ||
    typeof user.name !== 'string' ||
    (user.role !== 'fan' && user.role !== 'admin')
  ) {
    return null;
  }
  return { token: raw.token, user: user as unknown as PublicUser };
}

export function saveSession(session: Session): void {
  writeJson(SESSION_KEY, session);
}

export function clearSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export function loadOfflineSnapshot(): OfflineSnapshot | null {
  const raw = readJson(SNAPSHOT_KEY);
  if (!isRecord(raw)) return null;
  if (typeof raw.savedAt !== 'string') return null;
  const match = isRecord(raw.match) ? (raw.match as unknown as MatchListItem) : null;
  if (!isRecord(match) || !isRecord(match.state)) return null;
  return {
    savedAt: raw.savedAt,
    lastSeq: typeof raw.lastSeq === 'number' && Number.isFinite(raw.lastSeq) ? raw.lastSeq : 0,
    match,
    summaries: Array.isArray(raw.summaries) ? (raw.summaries as InningsSummary[]) : [],
    balls: Array.isArray(raw.balls) ? (raw.balls as Ball[]) : [],
    leaderboardAll: isRecord(raw.leaderboardAll)
      ? (raw.leaderboardAll as unknown as OfflineSnapshot['leaderboardAll'])
      : null,
    leaderboardCycle: isRecord(raw.leaderboardCycle)
      ? (raw.leaderboardCycle as unknown as OfflineSnapshot['leaderboardCycle'])
      : null,
    chat: Array.isArray(raw.chat) ? (raw.chat as ChatMessage[]) : undefined,
  };
}

export function saveOfflineSnapshot(snapshot: OfflineSnapshot): void {
  writeJson(SNAPSHOT_KEY, snapshot);
}

export function loadNotificationsEnabled(): boolean {
  return readJson(NOTIFY_KEY) === true;
}

export function saveNotificationsEnabled(enabled: boolean): void {
  writeJson(NOTIFY_KEY, enabled);
}
