import { ballAriaLabel, ballLabel, ballTone, type Ball, type BallTone } from '@krikbuzz/shared';

const TONE_CLASSES: Record<BallTone, string> = {
  dot: 'border-white/10 bg-white/5 text-slate-300',
  single: 'border-neon-cyan/30 bg-neon-cyan/10 text-neon-cyan',
  boundary: 'border-neon-lime/40 bg-neon-lime/15 text-neon-lime',
  six: 'border-neon-lime/70 bg-neon-lime/20 text-neon-lime',
  wicket: 'border-neon-pink/50 bg-neon-pink/15 text-neon-pink',
  extra: 'border-neon-amber/40 bg-neon-amber/10 text-neon-amber',
};

export const BALL_TONE_CLASSES = TONE_CLASSES;

export function BallChip({ ball, size = 'md' }: { ball: Ball; size?: 'sm' | 'md' }) {
  const tone = ballTone(ball);
  const sizeClass = size === 'sm' ? 'h-7 min-w-7 px-1.5 text-[11px]' : 'h-8 min-w-8 px-2 text-xs';
  return (
    <span
      className={`inline-flex items-center justify-center rounded-full border font-display font-bold leading-none ${sizeClass} ${TONE_CLASSES[tone]}`}
      aria-label={ballAriaLabel(ball)}
      title={ballAriaLabel(ball)}
    >
      <span aria-hidden="true">{ballLabel(ball)}</span>
    </span>
  );
}
