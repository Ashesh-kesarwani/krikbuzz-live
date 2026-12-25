/**
 * Tiny in-memory fixed-window per-key limiter for the public Ask endpoint.
 *
 * Each process enforces its own window (the Ask endpoint is public and read-only, so exact
 * global coordination is not worth a Redis round-trip). Keys are pruned when the map fills so
 * one-off IPs cannot grow memory without bound.
 */

export interface FixedWindowLimiterOptions {
  max: number;
  windowMs: number;
  now?: () => number;
  /** Upper bound on tracked keys before stale/oldest entries are dropped. */
  maxKeys?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Whole seconds until the current window resets (0 when allowed). */
  retryAfterSeconds: number;
  remaining: number;
}

interface WindowEntry {
  windowStart: number;
  count: number;
}

export class FixedWindowRateLimiter {
  private readonly entries = new Map<string, WindowEntry>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: FixedWindowLimiterOptions) {
    this.max = options.max;
    this.windowMs = options.windowMs;
    this.now = options.now ?? (() => Date.now());
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  check(key: string): RateLimitDecision {
    const now = this.now();
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const existing = this.entries.get(key);

    if (!existing || existing.windowStart !== windowStart) {
      if (!existing && this.entries.size >= this.maxKeys) this.makeRoom(windowStart);
      this.entries.set(key, { windowStart, count: 1 });
      return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, this.max - 1) };
    }

    if (existing.count >= this.max) {
      const retryAfterMs = windowStart + this.windowMs - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)), remaining: 0 };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0, remaining: this.max - existing.count };
  }

  get size(): number {
    return this.entries.size;
  }

  private makeRoom(currentWindowStart: number): void {
    // Drop entries from older windows first.
    for (const [key, entry] of this.entries) {
      if (entry.windowStart < currentWindowStart) this.entries.delete(key);
    }
    // Still full of live keys: evict the oldest insertions (Map preserves insertion order).
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
