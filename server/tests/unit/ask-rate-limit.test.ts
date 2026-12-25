import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter } from '../../src/modules/ask/rateLimit';

describe('FixedWindowRateLimiter', () => {
  it('allows up to max requests per window and then reports Retry-After', () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({ max: 3, windowMs: 10_000, now: () => now });

    expect(limiter.check('1.1.1.1')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 2 });
    expect(limiter.check('1.1.1.1')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 1 });
    expect(limiter.check('1.1.1.1')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 0 });

    // 1_000_000 is exactly on a window boundary; 5s in -> 5s until reset.
    now += 5000;
    expect(limiter.check('1.1.1.1')).toEqual({ allowed: false, retryAfterSeconds: 5, remaining: 0 });

    // Different keys have independent windows.
    expect(limiter.check('2.2.2.2')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 2 });

    // Next window resets the count; sub-second remainders round up to 1 second.
    now = 1_010_000 + 9_700;
    expect(limiter.check('1.1.1.1')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 2 });
    expect(limiter.check('1.1.1.1')).toMatchObject({ allowed: true });
    expect(limiter.check('1.1.1.1')).toMatchObject({ allowed: true });
    expect(limiter.check('1.1.1.1')).toEqual({ allowed: false, retryAfterSeconds: 1, remaining: 0 });
  });

  it('prunes stale keys and evicts the oldest keys when full so memory stays bounded', () => {
    let now = 0;
    const limiter = new FixedWindowRateLimiter({ max: 5, windowMs: 1000, now: () => now, maxKeys: 3 });

    limiter.check('a');
    limiter.check('b');
    limiter.check('c');
    expect(limiter.size).toBe(3);

    // Advancing into a new window marks a/b/c stale; adding d prunes them first.
    now = 1000;
    expect(limiter.check('d')).toMatchObject({ allowed: true });
    expect(limiter.size).toBe(1);

    // Fill the limit again within the same window; adding another key evicts the oldest.
    limiter.check('e');
    limiter.check('f');
    expect(limiter.size).toBe(3);
    limiter.check('g');
    expect(limiter.size).toBe(3);
    // 'd' was evicted oldest, so its count restarts (fresh key).
    expect(limiter.check('d')).toEqual({ allowed: true, retryAfterSeconds: 0, remaining: 4 });
  });
});
