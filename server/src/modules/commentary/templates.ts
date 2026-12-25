import type { CommentarySource, ExtraType, WicketType } from '@krikbuzz/shared';

/** Minimal ball-data-only shape needed to describe a delivery. Never includes outside facts. */
export interface CommentaryBallInput {
  seq: number;
  batter: string;
  bowler: string;
  runsBat: number;
  extraRuns: number;
  totalRuns: number;
  extraType: ExtraType | null;
  wicket: boolean;
  wicketType: WicketType | null;
}

export interface TemplateCommentary {
  text: string;
  source: CommentarySource;
}

function pick<T>(options: readonly T[], seq: number, salt = 0): T {
  return options[(seq + salt) % options.length]!;
}

const WICKET_LINES: Record<WicketType, readonly string[]> = {
  bowled: [
    'OUT! {bowler} knocks over {batter} — the stumps are shattered!',
    'BOWLED! {bowler} finds a way past {batter} and hits the top of off.',
  ],
  caught: [
    'OUT! {batter} goes for the big one off {bowler} and picks out the fielder.',
    'CAUGHT! {bowler} induces the false shot and {batter} has to walk.',
  ],
  lbw: [
    'OUT LBW! {bowler} pins {batter} right in front — the finger goes up.',
    'LBW! {batter} is trapped on the pad by {bowler}.',
  ],
  stumped: [
    'STUMPED! {batter} charges at {bowler}, misses, and the keeper does the rest.',
    'OUT! {batter} is well out of the crease and {bowler} wins the battle.',
  ],
};

const DOT_LINES = [
  'Dot ball — {bowler} keeps {batter} quiet.',
  'No run. {batter} pushes it straight to the fielder off {bowler}.',
  'Tight line from {bowler}, {batter} can only defend.',
  'Dot ball. {bowler} beats the outside edge of {batter}.',
];

const FOUR_LINES = [
  'FOUR! {batter} threads the gap off {bowler} and races to the rope.',
  'CRACK! {batter} pulls {bowler} away to the boundary — four runs.',
  'FOUR! Gorgeous timing from {batter}, pierced the field off {bowler}.',
  'Boundary! {batter} opens the face and beats the sweeper off {bowler}.',
];

const SIX_LINES = [
  'SIX! {batter} launches {bowler} over the ropes — that is huge!',
  'MAXIMUM! {batter} clears the sightscreen off {bowler}.',
  'SIX! Picked up cleanly by {batter} and it sails into the crowd off {bowler}.',
  'Boom! {batter} deposits {bowler} into the stands for six.',
];

/**
 * Deterministic, ball-data-only commentary used immediately on every delivery and as
 * the fallback whenever the AI provider is unavailable or fails a guardrail.
 */
export function templateBallCommentary(ball: CommentaryBallInput): TemplateCommentary {
  const values = { batter: ball.batter, bowler: ball.bowler };
  const fill = (line: string) => line.replace(/\{batter\}/g, values.batter).replace(/\{bowler\}/g, values.bowler);
  let text: string;

  if (ball.wicket && ball.wicketType) {
    const lines = WICKET_LINES[ball.wicketType] ?? WICKET_LINES.bowled;
    text = `${pick(lines, ball.seq)} ${ball.totalRuns > 0 ? `(${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'} completed.)` : ''}`.trim();
  } else if (ball.extraType === 'wide') {
    const wideLines = [
      'Wide! {bowler} drifts down the leg side, {batter} leaves it alone.',
      'Wide called — {bowler} sprays it outside the pitch map.',
      'Too wide from {bowler}, an extra run and a free swing coming.',
    ];
    text = pick(wideLines, ball.seq);
  } else if (ball.extraType === 'noball') {
    if (ball.runsBat === 6) {
      text = `No-ball from {bowler} and {batter} smashes it for SIX! ${ball.totalRuns} runs off the delivery.`;
    } else if (ball.runsBat === 4) {
      text = `No-ball called on {bowler}, and {batter} cashes in with a boundary! ${ball.totalRuns} runs.`;
    } else if (ball.runsBat === 1) {
      text = `No-ball from {bowler}; {batter} clips it for one, so two runs in total.`;
    } else {
      text = `No-ball! {bowler} oversteps and {batter} cannot put it away.`;
    }
  } else if (ball.extraType === 'bye') {
    text = `${ball.extraRuns} bye${ball.extraRuns === 1 ? '' : 's'} — the ball beats everyone off {bowler}.`;
  } else if (ball.extraType === 'legbye') {
    text = `${ball.extraRuns} leg bye${ball.extraRuns === 1 ? '' : 's'} — {batter} misses, {bowler} appeals, the ball runs away.`;
  } else if (ball.runsBat === 0) {
    text = pick(DOT_LINES, ball.seq);
  } else if (ball.runsBat === 4) {
    text = pick(FOUR_LINES, ball.seq);
  } else if (ball.runsBat === 6) {
    text = pick(SIX_LINES, ball.seq);
  } else if (ball.runsBat === 1) {
    const lines = [
      'Single taken by {batter} off {bowler}.',
      '{batter} nudges {bowler} into the gap and takes one.',
      'Quick single! {batter} rotates the strike off {bowler}.',
    ];
    text = pick(lines, ball.seq);
  } else if (ball.runsBat === 2) {
    const lines = [
      'Two runs! {batter} places {bowler} into the deep and comes back for the second.',
      '{batter} works {bowler} into the leg side, comfortable two.',
    ];
    text = pick(lines, ball.seq);
  } else if (ball.runsBat === 3) {
    text = 'Three runs! {batter} finds the gap off {bowler} and they run hard.';
  } else {
    text = `${ball.runsBat} runs off the bat of {batter} from {bowler}'s delivery.`;
  }

  return { text: fill(text), source: 'template' };
}
