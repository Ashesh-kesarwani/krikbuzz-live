import type { Ball, MatchState } from '@krikbuzz/shared';
import { api } from './api';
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

/** Browser capability check for standards-based Web Push (Chromium/Firefox/installed iOS PWA). */
export function webPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

/** Convert the URL-safe base64 VAPID public key into the bytes PushManager expects. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) {
    output[index] = raw.charCodeAt(index);
  }
  return output;
}

async function serviceWorkerRegistration(timeoutMs = 4000): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => {
        window.setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  }
}

/**
 * Register this browser with the server so wickets also arrive via Web Push when the
 * tab/app is closed. Requires a signed-in fan (the subscription is tied to their account).
 */
export async function syncPushSubscription(token: string | null): Promise<boolean> {
  if (!token || !webPushSupported() || Notification.permission !== 'granted') return false;
  try {
    const key = await api.getPushKey();
    if (!key.enabled || !key.publicKey) return false;
    const registration = await serviceWorkerRegistration();
    if (!registration) return false;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      });
    }
    const json = subscription.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!json.endpoint || !p256dh || !auth) return false;
    await api.subscribePush({ endpoint: json.endpoint, keys: { p256dh, auth } }, token);
    return true;
  } catch {
    // Push is an enhancement: live local notifications keep working if this fails.
    return false;
  }
}

/** Remove the browser push subscription and its server row (fan opted out / signed out). */
export async function disablePushSubscription(token: string | null): Promise<void> {
  if (!webPushSupported()) return;
  try {
    const registration = await serviceWorkerRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return;
    const endpoint = subscription.endpoint;
    if (token) {
      await api.unsubscribePush(endpoint, token).catch(() => undefined);
    }
    await subscription.unsubscribe().catch(() => undefined);
  } catch {
    // ignore
  }
}

function wicketBody(ball: Ball, state: MatchState): string {
  const how = ball.wicketType ? `${ball.wicketType[0]!.toUpperCase()}${ball.wicketType.slice(1)}` : 'Out';
  return `${how} · ${ball.bowler} to ${ball.batter} · ${state.battingTeam.short} ${state.runs}/${state.wickets} (${state.overs})`;
}

/**
 * Best-effort in-tab wicket notification while the app / installed PWA is running.
 * The service worker also receives server Web Push for wickets that happen while the app is closed.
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
