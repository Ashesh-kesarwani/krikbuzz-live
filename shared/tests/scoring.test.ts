import { describe, expect, it } from 'vitest';
import {
  ballAriaLabel,
  ballLabel,
  ballTone,
  bucketForRuns,
  bucketIndex,
  formatOvers,
  isBucket,
  pointsForPrediction,
  requiredRunRateOf,
  runRateOf,
  TEAMS,
  TEAM_IDS,
  battingFirstTeam,
  bowlingTeamFor,
} from '../src';

describe('prediction buckets', () => {
  it('maps over totals to 0-5, 6-10 and 11+', () => {
    expect([0, 1, 5].map(bucketForRuns)).toEqual(['0-5', '0-5', '0-5']);
    expect([6, 8, 10].map(bucketForRuns)).toEqual(['6-10', '6-10', '6-10']);
    expect([11, 17, 36].map(bucketForRuns)).toEqual(['11+', '11+', '11+']);
  });

  it('rejects impossible over totals', () => {
    expect(() => bucketForRuns(-1)).toThrow(RangeError);
    expect(() => bucketForRuns(4.5)).toThrow(RangeError);
    expect(() => bucketForRuns(Number.NaN)).toThrow(RangeError);
  });

  it('gives 10 for exact, 3 for adjacent and 0 otherwise', () => {
    expect(pointsForPrediction('0-5', 3)).toBe(10);
    expect(pointsForPrediction('0-5', 7)).toBe(3);
    expect(pointsForPrediction('0-5', 14)).toBe(0);

    expect(pointsForPrediction('6-10', 10)).toBe(10);
    expect(pointsForPrediction('6-10', 5)).toBe(3);
    expect(pointsForPrediction('6-10', 11)).toBe(3);

    expect(pointsForPrediction('11+', 11)).toBe(10);
    expect(pointsForPrediction('11+', 6)).toBe(3);
    expect(pointsForPrediction('11+', 0)).toBe(0);
  });

  it('exposes bucket helpers', () => {
    expect(bucketIndex('0-5')).toBe(0);
    expect(bucketIndex('6-10')).toBe(1);
    expect(bucketIndex('11+')).toBe(2);
    expect(isBucket('6-10')).toBe(true);
    expect(isBucket('12+')).toBe(false);
  });
});

describe('cricket formatting', () => {
  it('formats legal balls as overs', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(87)).toBe('14.3');
    expect(formatOvers(120)).toBe('20.0');
  });

  it('computes run rates safely', () => {
    expect(runRateOf(0, 0)).toBe(0);
    expect(runRateOf(100, 60)).toBe(10);
    expect(runRateOf(150, 100)).toBe(9);
    expect(requiredRunRateOf(30, 18)).toBe(10);
    expect(requiredRunRateOf(10, 0)).toBeNull();
  });

  const base = {
    wicket: false,
    extraType: null,
    runsBat: 0,
    extraRuns: 0,
    legal: true,
    totalRuns: 0,
  } as const;

  it('builds chip labels for every delivery type', () => {
    expect(ballLabel(base)).toBe('0');
    expect(ballLabel({ ...base, runsBat: 4, totalRuns: 4 })).toBe('4');
    expect(ballLabel({ ...base, runsBat: 6, totalRuns: 6 })).toBe('6');
    expect(ballLabel({ ...base, wicket: true, totalRuns: 0 })).toBe('W');
    expect(ballLabel({ ...base, legal: false, extraType: 'wide', extraRuns: 1, totalRuns: 1 })).toBe('wd');
    expect(
      ballLabel({ ...base, legal: false, extraType: 'noball', runsBat: 4, extraRuns: 1, totalRuns: 5 }),
    ).toBe('nb+4');
    expect(ballLabel({ ...base, extraType: 'legbye', extraRuns: 1, totalRuns: 1 })).toBe('1lb');
    expect(ballLabel({ ...base, extraType: 'bye', extraRuns: 2, totalRuns: 2 })).toBe('2b');
  });

  it('classifies tones for the UI', () => {
    expect(ballTone({ ...base, runsBat: 4, totalRuns: 4 })).toBe('boundary');
    expect(ballTone({ ...base, runsBat: 6, totalRuns: 6 })).toBe('six');
    expect(ballTone({ ...base, runsBat: 1, totalRuns: 1 })).toBe('single');
    expect(ballTone(base)).toBe('dot');
    expect(ballTone({ ...base, wicket: true })).toBe('wicket');
    expect(ballTone({ ...base, extraType: 'wide', extraRuns: 1, totalRuns: 1 })).toBe('extra');
  });

  it('builds readable aria labels', () => {
    expect(ballAriaLabel({ ...base, runsBat: 6, totalRuns: 6, over: 3, ballInOver: 2 })).toBe(
      'Over 3, ball 2: SIX runs',
    );
    expect(ballAriaLabel({ ...base, wicket: true })).toBe('WICKET, 0 runs on the ball');
    expect(ballAriaLabel({ ...base, legal: false, extraType: 'wide', extraRuns: 1, totalRuns: 1 })).toBe(
      'Wide, 1 extra run',
    );
  });
});

describe('teams', () => {
  it('has two 11-player squads with five bowlers each', () => {
    expect(TEAM_IDS).toHaveLength(2);
    for (const id of TEAM_IDS) {
      const team = TEAMS[id];
      expect(team.players).toHaveLength(11);
      expect(team.bowlers).toHaveLength(5);
      for (const bowler of team.bowlers) expect(team.players).toContain(bowler);
    }
  });

  it('alternates first-batting team by cycle and returns the opponent', () => {
    expect(battingFirstTeam(1)).toBe('mum');
    expect(battingFirstTeam(2)).toBe('che');
    expect(bowlingTeamFor('mum')).toBe('che');
    expect(bowlingTeamFor('che')).toBe('mum');
  });
});
