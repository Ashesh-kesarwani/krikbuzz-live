import { describe, expect, it } from 'vitest';
import {
  BAT_PROBABILITY,
  EXTRA_PROBABILITY,
  createSeededRng,
  planDelivery,
} from '../../src/modules/simulator/delivery';
import { templateBallCommentary } from '../../src/modules/commentary/templates';

function sequence(...values: number[]) {
  let index = 0;
  return () => {
    if (index >= values.length) throw new Error('RNG exhausted');
    return values[index++]!;
  };
}

describe('planDelivery', () => {
  it('classifies wide from the first roll', () => {
    const plan = planDelivery(() => 0.01);
    expect(plan).toEqual({ runsBat: 0, extraRuns: 1, extraType: 'wide', wicket: false, wicketType: null });
  });

  it('never allows a wicket on a no-ball and adds exactly one penalty run', () => {
    // first roll => no-ball band; second roll 0.1 => 0 off the bat
    const plan = planDelivery(sequence(0.04, 0.1));
    expect(plan.extraType).toBe('noball');
    expect(plan.extraRuns).toBe(1);
    expect(plan.runsBat).toBe(0);
    expect(plan.wicket).toBe(false);
    expect(plan.wicketType).toBeNull();
  });

  it('maps legal bat outcomes at every boundary', () => {
    const p = BAT_PROBABILITY;
    const expectBat = (batRoll: number, runsBat: number, wicket = false) => {
      // First roll 0.5 lands in the bat band; second roll is the conditional bat outcome.
      const plan = planDelivery(sequence(0.5, batRoll, 0.1));
      expect(plan.extraType).toBeNull();
      expect(plan.extraRuns).toBe(0);
      expect(plan.runsBat).toBe(runsBat);
      expect(plan.wicket).toBe(wicket);
      expect(plan.wicketType === null).toBe(!wicket);
    };
    expectBat(0.01, 0);
    expectBat(p.dot + 0.01, 1);
    expectBat(p.dot + p.one + 0.01, 2);
    expectBat(p.dot + p.one + p.two + 0.005, 3);
    expectBat(p.dot + p.one + p.two + p.three + 0.01, 4);
    expectBat(p.dot + p.one + p.two + p.three + p.four + 0.01, 6);
    expectBat(0.99, 0, true);
  });

  it('keeps probability weights valid', () => {
    const sum = Object.values(BAT_PROBABILITY).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
    expect(EXTRA_PROBABILITY.wide + EXTRA_PROBABILITY.noball + EXTRA_PROBABILITY.legalExtra).toBeLessThan(0.1);
  });

  it('maintains cricket invariants over 20,000 seeded deliveries', () => {
    const rng = createSeededRng(2026);
    const counts = {
      wide: 0,
      noball: 0,
      legbye: 0,
      bye: 0,
      legalBat: 0,
      wicket: 0,
      four: 0,
      six: 0,
    };
    for (let i = 0; i < 20_000; i += 1) {
      const plan = planDelivery(rng);
      const legal = plan.extraType !== 'wide' && plan.extraType !== 'noball';
      if (plan.extraType === 'wide') {
        counts.wide += 1;
        expect(plan.runsBat).toBe(0);
        expect(plan.extraRuns).toBe(1);
        expect(plan.wicket).toBe(false);
      } else if (plan.extraType === 'noball') {
        counts.noball += 1;
        expect(plan.extraRuns).toBe(1);
        expect([0, 1, 4, 6]).toContain(plan.runsBat);
        expect(plan.wicket).toBe(false);
        expect(plan.wicketType).toBeNull();
      } else if (plan.extraType === 'bye' || plan.extraType === 'legbye') {
        counts[plan.extraType] += 1;
        expect(legal).toBe(true);
        expect(plan.runsBat).toBe(0);
        expect([1, 2]).toContain(plan.extraRuns);
        expect(plan.wicket).toBe(false);
      } else {
        counts.legalBat += 1;
        expect(legal).toBe(true);
        expect(plan.extraRuns).toBe(0);
        expect([0, 1, 2, 3, 4, 6]).toContain(plan.runsBat);
        if (plan.wicket) {
          counts.wicket += 1;
          expect(plan.runsBat).toBe(0);
          expect(['bowled', 'caught', 'lbw', 'stumped']).toContain(plan.wicketType);
          expect(plan.extraRuns).toBe(0);
        } else {
          expect(plan.wicketType).toBeNull();
        }
        if (plan.runsBat === 4) counts.four += 1;
        if (plan.runsBat === 6) counts.six += 1;
      }
    }
    // All outcome families should occur with sensible rough frequencies.
    expect(counts.wide).toBeGreaterThan(500);
    expect(counts.wide).toBeLessThan(900);
    expect(counts.noball).toBeGreaterThan(150);
    expect(counts.wicket).toBeGreaterThan(600);
    expect(counts.four).toBeGreaterThan(1500);
    expect(counts.six).toBeGreaterThan(700);
    expect(counts.legbye).toBeGreaterThan(150);
    expect(counts.bye).toBeGreaterThan(40);
  });
});

describe('template commentary', () => {
  const base = {
    seq: 1,
    batter: 'Arjun Rane',
    bowler: 'Praveen Selvam',
    runsBat: 0,
    extraRuns: 0,
    totalRuns: 0,
    extraType: null,
    wicket: false,
    wicketType: null,
  } as const;

  it('describes every delivery type from ball data only', () => {
    expect(templateBallCommentary({ ...base, runsBat: 4, totalRuns: 4 }).text).toMatch(/FOUR|four|Boundary/i);
    expect(templateBallCommentary({ ...base, runsBat: 4, totalRuns: 4 }).text).toContain('Arjun Rane');
    expect(templateBallCommentary({ ...base, runsBat: 6, totalRuns: 6 }).text).toMatch(/SIX|MAXIMUM/i);
    expect(templateBallCommentary({ ...base, runsBat: 1, totalRuns: 1 }).text).toContain('Arjun Rane');
  });

  it('describes wides, no-balls and wickets accurately', () => {
    const wide = templateBallCommentary({ ...base, extraType: 'wide', extraRuns: 1, totalRuns: 1 });
    expect(wide.text).toMatch(/Wide/i);
    expect(wide.source).toBe('template');

    const noBall = templateBallCommentary({
      ...base,
      extraType: 'noball',
      runsBat: 6,
      extraRuns: 1,
      totalRuns: 7,
    });
    expect(noBall.text).toMatch(/No-ball/i);
    expect(noBall.text).toContain('SIX');
    expect(noBall.text).toContain('7 runs');

    const wicket = templateBallCommentary({
      ...base,
      wicket: true,
      wicketType: 'bowled',
    });
    expect(wicket.text).toMatch(/OUT|BOWLED/);
    expect(wicket.text).toContain('Praveen Selvam');
    expect(wicket.text).toContain('Arjun Rane');
  });

  it('is deterministic for a given seq', () => {
    const input = { ...base, runsBat: 4, totalRuns: 4, seq: 7 };
    expect(templateBallCommentary(input)).toEqual(templateBallCommentary(input));
  });
});
