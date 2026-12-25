import type { Ball } from './types';

/** Convert legal balls to cricket overs display (e.g. 14 overs + 3 balls => "14.3"). */
export function formatOvers(legalBalls: number): string {
  const safe = Math.max(0, Math.floor(legalBalls));
  return `${Math.floor(safe / 6)}.${safe % 6}`;
}

/** Current run rate, rounded to two decimals. Display helper only. */
export function runRateOf(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Math.round(((runs * 6) / legalBalls) * 100) / 100;
}

/** Required run rate for a chase, or null when there are no balls left. */
export function requiredRunRateOf(runsNeeded: number, ballsLeft: number): number | null {
  if (ballsLeft <= 0) return null;
  return Math.round(((runsNeeded * 6) / ballsLeft) * 100) / 100;
}

type BallLabelInput = Pick<
  Ball,
  'wicket' | 'extraType' | 'runsBat' | 'extraRuns' | 'legal' | 'totalRuns'
>;

/** Short chip label: "4", "6", "W", "wd", "nb+1", "1lb", "0"... */
export function ballLabel(ball: BallLabelInput): string {
  if (ball.wicket) return 'W';
  if (ball.extraType === 'wide') return 'wd';
  if (ball.extraType === 'noball') return ball.runsBat > 0 ? `nb+${ball.runsBat}` : 'nb';
  if (ball.extraType === 'bye') return `${ball.extraRuns}b`;
  if (ball.extraType === 'legbye') return `${ball.extraRuns}lb`;
  return String(ball.runsBat);
}

/** Human sentence for screen readers and proof chips. */
export function ballAriaLabel(ball: BallLabelInput & { over?: number; ballInOver?: number }): string {
  const where =
    ball.over !== undefined && ball.ballInOver !== undefined
      ? `Over ${ball.over}, ball ${ball.ballInOver}: `
      : '';
  if (ball.wicket) return `${where}WICKET, ${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'} on the ball`;
  if (ball.extraType === 'wide') return `${where}Wide, ${ball.totalRuns} extra run${ball.totalRuns === 1 ? '' : 's'}`;
  if (ball.extraType === 'noball') {
    const bat = ball.runsBat > 0 ? ` plus ${ball.runsBat} off the bat` : '';
    return `${where}No-ball, ${ball.extraRuns} extra run${ball.extraRuns === 1 ? '' : 's'}${bat}`;
  }
  if (ball.extraType === 'bye') return `${where}${ball.extraRuns} bye${ball.extraRuns === 1 ? '' : 's'}`;
  if (ball.extraType === 'legbye') return `${where}${ball.extraRuns} leg bye${ball.extraRuns === 1 ? '' : 's'}`;
  if (ball.runsBat === 0) return `${where}Dot ball`;
  if (ball.runsBat === 4) return `${where}FOUR runs`;
  if (ball.runsBat === 6) return `${where}SIX runs`;
  return `${where}${ball.runsBat} run${ball.runsBat === 1 ? '' : 's'}`;
}

export type BallTone = 'dot' | 'single' | 'boundary' | 'six' | 'wicket' | 'extra';

export function ballTone(ball: BallLabelInput): BallTone {
  if (ball.wicket) return 'wicket';
  if (ball.extraType) return 'extra';
  if (ball.runsBat === 6) return 'six';
  if (ball.runsBat === 4) return 'boundary';
  if (ball.runsBat === 0) return 'dot';
  return 'single';
}

export function isBoundary(ball: Pick<Ball, 'runsBat' | 'extraType'>): boolean {
  return !ball.extraType && (ball.runsBat === 4 || ball.runsBat === 6);
}
