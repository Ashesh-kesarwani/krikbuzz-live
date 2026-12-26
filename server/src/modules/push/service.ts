import webpush from 'web-push';
import { env } from '../../config/env';
import { getPool } from '../../db/pool';
import type { Ball, MatchState } from '@krikbuzz/shared';

export interface BrowserPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface StoredPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WicketPushInput {
  matchId: string;
  ball: Ball;
  state: MatchState;
}

export interface WicketPushPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  data: {
    kind: 'wicket';
    matchId: string;
    cycleId: number;
    seq: number;
    url: string;
  };
}

/** Minimal surface the realtime publisher depends on (easy to stub in tests). */
export interface PushNotifier {
  readonly enabled: boolean;
  readonly publicKey: string;
  notifyWicket(input: WicketPushInput): Promise<PushSendSummary>;
}

export interface PushSendSummary {
  sent: number;
  removed: number;
  failed: number;
  skipped: boolean;
}

export type PushSender = (
  subscription: BrowserPushSubscription,
  payload: string,
  options: { TTL: number; urgency: 'high' | 'normal' | 'low'; vapidDetails?: { subject: string; publicKey: string; privateKey: string } },
) => Promise<unknown>;

export interface PushServiceOptions {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
  logger?: (message: string) => void;
  /** Inject for tests; defaults to web-push sendNotification. */
  sender?: PushSender;
  /** Inject for tests; defaults to the push_subscriptions table. */
  loadSubscriptions?: () => Promise<StoredPushSubscription[]>;
  deleteSubscription?: (endpoint: string) => Promise<void>;
}

/** Build a compact, grounded notification from a wicket delivery. */
export function buildWicketPushPayload({ matchId, ball, state }: WicketPushInput): WicketPushPayload {
  const dismissed = ball.dismissedBatter ?? ball.batter;
  const how = ball.wicketType ? ` (${ball.wicketType})` : '';
  const title = `WICKET! ${dismissed}${how}`;
  const body = `${state.battingTeam.short} ${state.runs}/${state.wickets} after ${state.overs} overs · ${ball.bowler} to ${ball.batter}`;
  const url = `/?match=${encodeURIComponent(matchId)}&ball=${ball.seq}`;
  return {
    title,
    body,
    tag: `wicket-${matchId}-${ball.seq}`,
    url,
    data: {
      kind: 'wicket',
      matchId,
      cycleId: ball.cycleId,
      seq: ball.seq,
      url,
    },
  };
}

async function defaultLoadSubscriptions(): Promise<StoredPushSubscription[]> {
  const result = await getPool().query<StoredPushSubscription>(
    'SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY id ASC',
  );
  return result.rows;
}

async function defaultDeleteSubscription(endpoint: string): Promise<void> {
  await getPool().query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
}

function statusCodeOf(error: unknown): number | null {
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const value = (error as { statusCode?: unknown }).statusCode;
    return typeof value === 'number' ? value : null;
  }
  return null;
}

export class PushService implements PushNotifier {
  readonly enabled: boolean;
  readonly publicKey: string;
  private readonly privateKey: string;
  private readonly subject: string;
  private readonly logger: (message: string) => void;
  private readonly sender: PushSender;
  private readonly loadSubscriptions: () => Promise<StoredPushSubscription[]>;
  private readonly deleteSubscription: (endpoint: string) => Promise<void>;

  constructor(options: PushServiceOptions = {}) {
    this.publicKey = options.publicKey ?? '';
    this.privateKey = options.privateKey ?? '';
    this.subject = options.subject ?? 'mailto:admin@krikbuzz.local';
    this.enabled = this.publicKey.length > 0 && this.privateKey.length > 0;
    this.logger = options.logger ?? ((message) => console.warn(message));
    this.loadSubscriptions = options.loadSubscriptions ?? defaultLoadSubscriptions;
    this.deleteSubscription = options.deleteSubscription ?? defaultDeleteSubscription;
    this.sender =
      options.sender ??
      ((subscription, payload, sendOptions) =>
        webpush.sendNotification(subscription, payload, sendOptions));
  }

  /** Fan out one wicket notification to every stored browser subscription. Never throws. */
  async notifyWicket(input: WicketPushInput): Promise<PushSendSummary> {
    const skipped: PushSendSummary = { sent: 0, removed: 0, failed: 0, skipped: true };
    if (!this.enabled) return skipped;

    let subscriptions: StoredPushSubscription[];
    try {
      subscriptions = await this.loadSubscriptions();
    } catch (error) {
      this.logger(`[push] could not load subscriptions: ${error instanceof Error ? error.message : String(error)}`);
      return { ...skipped, skipped: false, failed: 1 };
    }
    if (subscriptions.length === 0) return { ...skipped, skipped: false };

    const payload = JSON.stringify(buildWicketPushPayload(input));
    const sendOptions: {
      TTL: number;
      urgency: 'high';
      vapidDetails?: { subject: string; publicKey: string; privateKey: string };
    } = { TTL: 300, urgency: 'high' };
    if (this.enabled) {
      sendOptions.vapidDetails = {
        subject: this.subject,
        publicKey: this.publicKey,
        privateKey: this.privateKey,
      };
    }

    let sent = 0;
    let removed = 0;
    let failed = 0;
    await Promise.all(
      subscriptions.map(async (row) => {
        try {
          await this.sender(
            { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
            payload,
            sendOptions,
          );
          sent += 1;
        } catch (error) {
          const status = statusCodeOf(error);
          if (status === 404 || status === 410) {
            // The browser unsubscribed or the endpoint expired — clean it up.
            try {
              await this.deleteSubscription(row.endpoint);
              removed += 1;
            } catch (deleteError) {
              failed += 1;
              this.logger(
                `[push] failed to delete expired subscription: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
              );
            }
            return;
          }
          failed += 1;
          this.logger(`[push] send failed (${status ?? 'network'}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    );
    return { sent, removed, failed, skipped: false };
  }
}

let defaultService: PushService | null = null;

/** Process-wide push service configured from VAPID env vars (disabled when absent). */
export function getDefaultPushService(): PushService {
  if (!defaultService) {
    defaultService = new PushService({
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
      subject: env.VAPID_SUBJECT,
    });
  }
  return defaultService;
}
