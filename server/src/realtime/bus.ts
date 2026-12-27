import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { getPool } from '../db/pool';
import type { RealtimeEvent } from './events';

export type EventListener = (event: RealtimeEvent) => void;

export interface EventBus {
  readonly kind: 'memory' | 'redis';
  readonly instanceId: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Deliver locally right away, then fan out to other instances (when backed by Redis). */
  publish(event: RealtimeEvent): Promise<void>;
  subscribe(listener: EventListener): () => void;
}

class ListenerSet {
  private readonly listeners = new Set<EventListener>();

  add(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispatch(event: RealtimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('[bus] listener failed:', error);
      }
    }
  }
}

/** Single-process bus used in tests and when REDIS_URL is not configured. */
export class MemoryEventBus implements EventBus {
  readonly kind = 'memory' as const;
  readonly instanceId = randomUUID();
  private readonly listeners = new ListenerSet();
  private running = false;

  async start(): Promise<void> {
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  subscribe(listener: EventListener): () => void {
    return this.listeners.add(listener);
  }

  async publish(event: RealtimeEvent): Promise<void> {
    // Presence only matters across instances; ignore it in single-process mode.
    if (event.type === 'presence') return;
    this.listeners.dispatch(event);
  }
}

interface Envelope {
  id: string;
  origin: string;
  event: RealtimeEvent;
}

interface OutboxRow {
  id: number;
  event_id: string;
  origin: string;
  event: RealtimeEvent;
}

const REDIS_CONNECT_TIMEOUT_MS = 2000;
const REDIS_RETRY_MAX_MS = 5000;
const OUTBOX_POLL_MS = 300;
const OUTBOX_CLEANUP_MS = 60_000;
const OUTBOX_MAX_AGE = '15 minutes';
const REMOTE_ID_MEMORY = 5000;

/**
 * Redis pub/sub bus for multi-instance fan-out, with a PostgreSQL outbox fallback.
 *
 * Normal path: local listeners get the event immediately, then Redis fans it out to peers.
 * Resilient path: every event is also inserted into `realtime_events`; each instance polls
 * that table and deduplicates by event id, so a Redis outage (including at startup) never
 * stops cross-instance delivery. A single instance with no Redis still starts and serves.
 *
 * `start()` never rejects because of Redis: ioredis keeps reconnecting in the background,
 * and when Redis returns the same bus resumes fast pub/sub fan-out automatically.
 */
export class RedisEventBus implements EventBus {
  readonly kind = 'redis' as const;
  readonly instanceId = randomUUID();
  private readonly listeners = new ListenerSet();
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private started = false;
  private stopping = false;

  private redisErrorLogged = false;
  private outboxErrorLogged = false;
  private outboxCursor: number | null = null;
  private outboxTimer: NodeJS.Timeout | null = null;
  private lastCleanupAt = 0;
  private readonly seenRemoteIds = new Set<string>();
  private readonly seenOrder: string[] = [];

  constructor(
    private readonly url: string,
    private readonly channel = 'krikbuzz:events',
  ) {}

  /** True only when both Redis connections are ready; false means the Postgres fallback is carrying fan-out. */
  get redisReady(): boolean {
    return this.publisher?.status === 'ready' && this.subscriber?.status === 'ready';
  }

  subscribe(listener: EventListener): () => void {
    return this.listeners.add(listener);
  }

  private logRedisError(error: unknown): void {
    if (this.redisErrorLogged) return;
    this.redisErrorLogged = true;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[bus] Redis unavailable (${message}); using Postgres outbox fallback for cross-instance events`);
  }

  private logOutboxError(error: unknown): void {
    if (this.outboxErrorLogged) return;
    this.outboxErrorLogged = true;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[bus] Postgres outbox unavailable (${message}); events remain local only until the database recovers`);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;

    const options = {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
      enableOfflineQueue: false,
      retryStrategy: (times: number) => Math.min(times * 200, REDIS_RETRY_MAX_MS),
    } as const;

    const publisher = new Redis(this.url, options);
    const subscriber = new Redis(this.url, options);
    this.publisher = publisher;
    this.subscriber = subscriber;

    publisher.on('error', (error) => this.logRedisError(error));
    subscriber.on('error', (error) => this.logRedisError(error));
    publisher.on('ready', () => {
      this.redisErrorLogged = false;
    });
    subscriber.on('ready', () => {
      this.redisErrorLogged = false;
      console.log('[bus] Redis connected; fast pub/sub fan-out active');
      // ioredis auto-resubscribes after reconnects, but the first connection may become ready
      // after the initial connect() failed; subscribing here is idempotent and covers both.
      void subscriber.subscribe(this.channel).catch((error) => this.logRedisError(error));
    });
    subscriber.on('message', (channel, message) => {
      if (channel !== this.channel || this.stopping) return;
      try {
        const envelope = JSON.parse(message) as Partial<Envelope>;
        if (
          !envelope ||
          typeof envelope.id !== 'string' ||
          typeof envelope.origin !== 'string' ||
          !envelope.event
        ) {
          return;
        }
        if (envelope.origin === this.instanceId) return;
        this.deliverRemote(envelope.event, envelope.id);
      } catch (error) {
        console.error('[bus] ignoring malformed redis message:', error);
      }
    });

    // Set up the durable fallback first: its cursor must be captured before we start receiving.
    try {
      await this.initOutbox();
    } catch (error) {
      this.outboxCursor = null;
      this.logOutboxError(error);
    }
    this.scheduleOutboxPoll(this.outboxCursor === null ? 1000 : OUTBOX_POLL_MS);

    // Never let an unavailable Redis fail startup: connect in the background and fall back.
    const connectTask = Promise.allSettled([publisher.connect(), subscriber.connect()]);
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutTask = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), REDIS_CONNECT_TIMEOUT_MS + 500);
      timeoutHandle.unref?.();
    });
    await Promise.race([connectTask, timeoutTask]);
    if (timeoutHandle) clearTimeout(timeoutHandle);

    // If the subscriber connected before its ready listener registered the subscription, do it now.
    if (subscriber.status === 'ready') {
      try {
        await subscriber.subscribe(this.channel);
      } catch (error) {
        this.logRedisError(error);
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.stopping = true;
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = null;
    const publisher = this.publisher;
    const subscriber = this.subscriber;
    this.publisher = null;
    this.subscriber = null;
    // Disconnect immediately: Redis removes a vanished subscriber on its own, and this avoids
    // hanging shutdown when the connection is currently down/reconnecting.
    try {
      subscriber?.disconnect();
    } catch {
      // ignore
    }
    try {
      publisher?.disconnect();
    } catch {
      // ignore
    }
  }

  async publish(event: RealtimeEvent): Promise<void> {
    // Local delivery is never blocked by Redis or Postgres.
    if (event.type !== 'presence') this.listeners.dispatch(event);

    const eventId = randomUUID();
    let stored = false;
    try {
      await getPool().query(
        `INSERT INTO realtime_events (event_id, channel, origin, event)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [eventId, this.channel, this.instanceId, JSON.stringify(event)],
      );
      stored = true;
      this.outboxErrorLogged = false;
    } catch (error) {
      this.logOutboxError(error);
    }

    if (!this.publisher || this.publisher.status !== 'ready') return;
    const envelope: Envelope = { id: eventId, origin: this.instanceId, event };
    try {
      await this.publisher.publish(this.channel, JSON.stringify(envelope));
      this.redisErrorLogged = false;
      // `stored` is intentionally not required for Redis delivery; it only tells readers of this
      // code that the DB fallback was attempted even when the Redis publish succeeds.
      void stored;
    } catch (error) {
      this.logRedisError(error);
    }
  }

  // ---------------------------------------------------------------- Postgres outbox fallback

  private async initOutbox(): Promise<void> {
    const result = await getPool().query<{ max_id: number | null }>(
      'SELECT COALESCE(MAX(id), 0) AS max_id FROM realtime_events',
    );
    this.outboxCursor = Number(result.rows[0]?.max_id ?? 0);
  }

  private scheduleOutboxPoll(delayMs: number): void {
    if (this.stopping) return;
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null;
      void this.pollOutboxOnce().finally(() => {
        if (!this.stopping) this.scheduleOutboxPoll(this.outboxCursor === null ? 1000 : OUTBOX_POLL_MS);
      });
    }, delayMs);
    this.outboxTimer.unref?.();
  }

  private async pollOutboxOnce(): Promise<void> {
    if (this.stopping) return;
    try {
      if (this.outboxCursor === null) {
        await this.initOutbox();
      }
      const cursor = this.outboxCursor ?? 0;
      const result = await getPool().query<OutboxRow>(
        `SELECT id, event_id, origin, event
           FROM realtime_events
          WHERE channel = $1 AND id > $2
          ORDER BY id ASC
          LIMIT 200`,
        [this.channel, cursor],
      );
      if (this.stopping) return;
      this.outboxErrorLogged = false;
      for (const row of result.rows) {
        const id = Number(row.id);
        if (id > (this.outboxCursor ?? 0)) this.outboxCursor = id;
        if (row.origin === this.instanceId) continue;
        this.deliverRemote(row.event, row.event_id);
      }
      if (Date.now() - this.lastCleanupAt >= OUTBOX_CLEANUP_MS) {
        this.lastCleanupAt = Date.now();
        void this.cleanupOutbox();
      }
    } catch (error) {
      this.logOutboxError(error);
    }
  }

  private async cleanupOutbox(): Promise<void> {
    try {
      await getPool().query(`DELETE FROM realtime_events WHERE created_at < now() - interval '${OUTBOX_MAX_AGE}'`);
    } catch (error) {
      this.logOutboxError(error);
    }
  }

  private deliverRemote(event: RealtimeEvent, eventId: string): void {
    if (this.seenRemoteIds.has(eventId)) return;
    this.seenRemoteIds.add(eventId);
    this.seenOrder.push(eventId);
    while (this.seenOrder.length > REMOTE_ID_MEMORY) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenRemoteIds.delete(oldest);
    }
    this.listeners.dispatch(event);
  }
}

export function createEventBus(options?: { redisUrl?: string; channel?: string }): EventBus {
  const redisUrl = options?.redisUrl ?? process.env.REDIS_URL;
  if (!redisUrl) return new MemoryEventBus();
  return new RedisEventBus(redisUrl, options?.channel ?? process.env.REDIS_CHANNEL ?? 'krikbuzz:events');
}

// Lazily-created fallback bus for tests / single-process usage of createApp().
let fallbackBus: EventBus | null = null;
export function getFallbackBus(): EventBus {
  if (!fallbackBus) fallbackBus = new MemoryEventBus();
  return fallbackBus;
}
