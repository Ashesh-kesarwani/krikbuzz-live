import { formatOvers, type Ball, type Bucket, type CommentarySource, type WsBallEvent } from '@krikbuzz/shared';

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatTimeAgo(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

export function oversWithMax(legalBalls: number, oversPerInnings: number): string {
  return `${formatOvers(legalBalls)} / ${oversPerInnings}`;
}

export const BUCKET_LABELS: Record<Bucket, string> = {
  '0-5': '0–5 runs',
  '6-10': '6–10 runs',
  '11+': '11+ runs',
};

export const BUCKET_HINTS: Record<Bucket, string> = {
  '0-5': 'Tight over',
  '6-10': 'Steady scoring',
  '11+': 'Big over',
};

export const BUCKET_POINTS: Record<Bucket, string> = {
  '0-5': '10 pts exact · 3 pts if 6–10',
  '6-10': '10 pts exact · 3 pts if 0–5 or 11+',
  '11+': '10 pts exact · 3 pts if 6–10',
};

export function sourceLabel(source: CommentarySource | string): string {
  if (source === 'ai') return 'AI';
  if (source === 'template') return 'Auto';
  return 'Rules';
}

export function sourceTone(source: CommentarySource | string): string {
  if (source === 'ai') return 'bg-neon-cyan/15 text-neon-cyan border border-neon-cyan/30';
  if (source === 'template') return 'bg-white/5 text-slate-300 border border-white/10';
  return 'bg-neon-lime/10 text-neon-lime border border-neon-lime/30';
}

export function ballSummaryLine(ball: Pick<Ball, 'batter' | 'bowler' | 'runsBat' | 'extraRuns' | 'extraType' | 'wicket' | 'wicketType' | 'dismissedBatter'>): string {
  if (ball.wicket) {
    const who = ball.dismissedBatter ?? ball.batter;
    const how = ball.wicketType ? ` ${ball.wicketType}` : '';
    return `${who} out${how} (bowler ${ball.bowler})`;
  }
  if (ball.extraType === 'wide') return `Wide, ${ball.runsBat + ball.extraRuns} run${ball.runsBat + ball.extraRuns === 1 ? '' : 's'} to ${ball.batter}`;
  if (ball.extraType === 'noball') {
    return `No-ball${ball.runsBat > 0 ? ` + ${ball.runsBat} off the bat` : ''} to ${ball.batter}`;
  }
  if (ball.extraType === 'bye') return `${ball.extraRuns} bye${ball.extraRuns === 1 ? '' : 's'} to ${ball.batter}`;
  if (ball.extraType === 'legbye') return `${ball.extraRuns} leg bye${ball.extraRuns === 1 ? '' : 's'} to ${ball.batter}`;
  if (ball.runsBat === 0) return `Dot ball to ${ball.batter} from ${ball.bowler}`;
  return `${ball.runsBat} run${ball.runsBat === 1 ? '' : 's'} to ${ball.batter} off ${ball.bowler}`;
}

export function ballFromWire(event: WsBallEvent): Ball {
  return {
    seq: event.seq,
    matchId: event.matchId,
    cycleId: event.cycleId,
    cycleNumber: event.cycleNumber,
    innings: event.innings,
    over: event.over,
    ballInOver: event.ballInOver,
    legal: event.legal,
    batter: event.batter,
    nonStriker: event.nonStriker,
    bowler: event.bowler,
    runsBat: event.runsBat,
    extraRuns: event.extraRuns,
    totalRuns: event.totalRuns,
    extraType: event.extraType,
    wicket: event.wicket,
    wicketType: event.wicketType,
    dismissedBatter: event.dismissedBatter,
    commentary: event.commentary,
    commentarySource: event.commentarySource,
    createdAt: event.createdAt,
  };
}
