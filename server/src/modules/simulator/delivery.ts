import type { ExtraType, WicketType } from '@krikbuzz/shared';

export type Rng = () => number;

export interface DeliveryPlan {
  runsBat: number;
  extraRuns: number;
  extraType: ExtraType | null;
  wicket: boolean;
  wicketType: WicketType | null;
}

export interface DeliveryContext {
  seq: number;
  innings: 1 | 2;
  overNo: number;
  ballInOver: number;
  legalBalls: number;
  runs: number;
  wickets: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  target: number | null;
  oversPerInnings: number;
}

export type DeliveryPlanner = (context: DeliveryContext) => DeliveryPlan;

export const EXTRA_PROBABILITY = {
  wide: 0.035,
  noball: 0.012,
  legalExtra: 0.016,
} as const;

/** Dot, 1, 2, 3, 4, 6 and wicket probabilities on a normal legal delivery (sum = 1). */
export const BAT_PROBABILITY = {
  dot: 0.365,
  one: 0.335,
  two: 0.09,
  three: 0.01,
  four: 0.105,
  six: 0.05,
  wicket: 0.045,
} as const;

export function legalFromPlan(plan: DeliveryPlan): boolean {
  return plan.extraType !== 'wide' && plan.extraType !== 'noball';
}

export function makePlan(partial: Partial<DeliveryPlan> = {}): DeliveryPlan {
  const extraType = partial.extraType ?? null;
  const wicket = extraType === null || extraType === 'bye' || extraType === 'legbye' ? (partial.wicket ?? false) : false;
  return {
    runsBat: partial.runsBat ?? 0,
    extraRuns: partial.extraRuns ?? (extraType === 'wide' || extraType === 'noball' ? 1 : 0),
    extraType,
    wicket,
    wicketType: wicket ? (partial.wicketType ?? 'caught') : null,
  };
}

function chooseWicketType(r: number): WicketType {
  if (r < 0.55) return 'caught';
  if (r < 0.77) return 'bowled';
  if (r < 0.9) return 'lbw';
  return 'stumped';
}

function chooseNoBallBatRuns(r: number): number {
  if (r < 0.55) return 0;
  if (r < 0.8) return 1;
  if (r < 0.95) return 4;
  return 6;
}

/** Pure delivery generator: all outcomes, extras, wicket types and strike maths flow from here. */
export function planDelivery(rng: Rng = Math.random): DeliveryPlan {
  const roll = rng();
  const wideCut = EXTRA_PROBABILITY.wide;
  const noBallCut = wideCut + EXTRA_PROBABILITY.noball;
  const legalExtraCut = noBallCut + EXTRA_PROBABILITY.legalExtra;

  if (roll < wideCut) {
    return { runsBat: 0, extraRuns: 1, extraType: 'wide', wicket: false, wicketType: null };
  }
  if (roll < noBallCut) {
    return {
      runsBat: chooseNoBallBatRuns(rng()),
      extraRuns: 1,
      extraType: 'noball',
      wicket: false,
      wicketType: null,
    };
  }
  if (roll < legalExtraCut) {
    const kindRoll = rng();
    // Byes and leg-byes are legal deliveries: they count towards the over and ball faced.
    const extraType: ExtraType = kindRoll < 0.65 ? 'legbye' : 'bye';
    const runs = kindRoll % 0.65 < 0.45 ? 1 : 2;
    return { runsBat: 0, extraRuns: runs, extraType, wicket: false, wicketType: null };
  }

  const batRoll = rng();
  const p = BAT_PROBABILITY;
  const c1 = p.dot;
  const c2 = c1 + p.one;
  const c3 = c2 + p.two;
  const c4 = c3 + p.three;
  const c5 = c4 + p.four;
  const c6 = c5 + p.six;

  if (batRoll < c1) return { runsBat: 0, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  if (batRoll < c2) return { runsBat: 1, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  if (batRoll < c3) return { runsBat: 2, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  if (batRoll < c4) return { runsBat: 3, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  if (batRoll < c5) return { runsBat: 4, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  if (batRoll < c6) return { runsBat: 6, extraRuns: 0, extraType: null, wicket: false, wicketType: null };
  return {
    runsBat: 0,
    extraRuns: 0,
    extraType: null,
    wicket: true,
    wicketType: chooseWicketType(rng()),
  };
}

/** Deterministic RNG (mulberry32) for reproducible simulations and tests. */
export function createSeededRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
