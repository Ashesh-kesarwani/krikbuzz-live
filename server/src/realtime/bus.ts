import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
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
  origin: string;
  event: RealtimeEvent;
}

/**
 * Redis pub/sub bus for multi-instance fan-out.
 * Local listeners get the event immediately; other instances receive it via Redis and
 * ignore their own echo (origin check) so every socket sees exactly one copy.
 */
export class RedisEventBus implements EventBus {
  readonly kind = 'redis' as const;
  readonly instanceId = randomUUID();
  private readonly listeners = new ListenerSet();
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private started = false;

  constructor(
    private readonly url: string,
    private readonly channel = 'krikbuzz:events',
  ) {}

  subscribe(listener: EventListener): () => void {
    return this.listeners.add(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    const options = {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      connectTimeout: 5000,
    } as const;
    const publisher = new Redis(this.url, options);
    const subscriber = new Redis(this.url, options);
    publisher.on('error', (error) => console.error('[bus] redis publisher error:', error.message));
    subscriber.on('error', (error) => console.error('[bus] redis subscriber error:', error.message));
    // ioredis re-subscribes automatically after a reconnect; handle incoming messages here.
    subscriber.on('message', (channel, message) => {
      if (channel !== this.channel) return;
      try {
        const envelope = JSON.parse(message) as Envelope;
        if (!envelope || typeof envelope.origin !== 'string' || !envelope.event) return;
        if (envelope.origin === this.instanceId) return;
        this.listeners.dispatch(envelope.event);
      } catch (error) {
        console.error('[bus] ignoring malformed redis message:', error);
      }
    });
    await Promise.all([publisher.connect(), subscriber.connect()]);
    await subscriber.subscribe(this.channel);
    this.publisher = publisher;
    this.subscriber = subscriber;
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const publisher = this.publisher;
    const subscriber = this.subscriber;
    this.publisher = null;
    this.subscriber = null;
    await Promise.allSettled([
      subscriber?.unsubscribe(this.channel),
      subscriber?.quit(),
      publisher?.quit(),
    ]);
    // If graceful quit did not finish (network down), force sockets closed.
    subscriber?.disconnect();
    publisher?.disconnect();
  }

  async publish(event: RealtimeEvent): Promise<void> {
    // Local delivery is never blocked by Redis.
    if (event.type !== 'presence') this.listeners.dispatch(event);
    if (!this.started || !this.publisher) return;
    const envelope: Envelope = { origin: this.instanceId, event };
    try {
      await this.publisher.publish(this.channel, JSON.stringify(envelope));
    } catch (error) {
      console.error('[bus] redis publish failed (local delivery already happened):', error instanceof Error ? error.message : error);
    }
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
