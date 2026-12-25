import type { Bucket } from './types';

const BUCKET_MIN: Record<Bucket, number> = { '0-5': 0, '6-10': 6, '11+': 11 };

/** Map an over's total runs to its prediction bucket. Throws on non-score input. */
export function bucketForRuns(runs: number): Bucket {
  if (!Number.isInteger(runs) || runs < 0) {
    throw new RangeError(`Over runs must be a non-negative integer, got ${runs}`);
  }
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** Bucket index 0, 1, 2 — used for adjacency checks. */
export function bucketIndex(bucket: Bucket): number {
  return bucket === '0-5' ? 0 : bucket === '6-10' ? 1 : 2;
}

export function isBucket(value: unknown): value is Bucket {
  return value === '0-5' || value === '6-10' || value === '11+';
}

/**
 * 10 points for the exact bucket, 3 for an adjacent bucket, 0 otherwise.
 * Accepts the actual runs directly so settlement never disagrees with scoring.
 */
export function pointsForPrediction(predicted: Bucket, actualRuns: number): 0 | 3 | 10 {
  const actual = bucketForRuns(actualRuns);
  if (predicted === actual) return 10;
  if (Math.abs(bucketIndex(predicted) - bucketIndex(actual)) === 1) return 3;
  return 0;
}

export { BUCKET_MIN };
