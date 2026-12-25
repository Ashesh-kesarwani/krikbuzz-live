import type { Ball, MatchState } from '@krikbuzz/shared';
import { loadNotificationsEnabled, saveNotificationsEnabled } from './storage';

export type NotificationState = 'unsupported' | 'default' | 'granted' | 'denied';

export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function notificationPermission(): NotificationState {
  if (!notificationsSupported()) return 'unsupported';
  return Notification.permission;
}

/** True only when the fan opted in and the browser has granted permission. */
export function wicketNotificationsActive(): boolean {
  return notificationsSupported() && Notification.permission === 'granted' && loadNotificationsEnabled();
}

export function notificationsPreference(): boolean {
  return loadNotificationsEnabled();
}

export async function requestWicketNotifications(): Promise<NotificationState> {
  if (!notificationsSupported()) return 'unsupported';
  try {
    const permission = await Notification.requestPermission();
    saveNotificationsEnabled(permission === 'granted');
    return permission;
  } catch {
    saveNotificationsEnabled(false);
    return Notification.permission;
  }
}

export function setWicketNotificationsEnabled(enabled: boolean): void {
  saveNotificationsEnabled(enabled && notificationsSupported() && Notification.permission === 'granted');
}

function wicketBody(ball: Ball, state: MatchState): string {
  const how = ball.wicketType ? `${ball.wicketType[0]!.toUpperCase()}${ball.wicketType.slice(1)}` : 'Out';
  return `${how} · ${ball.bowler} to ${ball.batter} · ${state.battingTeam.short} ${state.runs}/${state.wickets} (${state.overs})`;
}

/**
 * Best-effort wicket notification while the app / installed PWA is running.
 * Uses the service worker when one is registered so notifications also work in the background tab.
 */
export async function showWicketNotification(ball: Ball, state: MatchState): Promise<void> {
  if (!ball.wicket || !wicketNotificationsActive()) return;
  const dismissed = ball.dismissedBatter ?? ball.batter;
  const title = `Wicket! ${dismissed} (${state.battingTeam.short})`;
  const options: NotificationOptions = {
    body: wicketBody(ball, state),
    tag: `krikbuzz-wicket-${state.matchId}-${state.cycleId}-${ball.seq}`,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
  };
  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) {
        await registration.showNotification(title, options);
        return;
      }
    }
    new Notification(title, options);
  } catch {
    // Notifications are a convenience; never break the live feed if the browser rejects them.
  }
}
