import { describe, expect, it } from 'vitest';
import { buildCommentaryPrompt, COMMENTARY_SYSTEM_PROMPT } from '../../src/modules/commentary/service';
import { buildTemplateSummary, type InningsSummaryFacts } from '../../src/modules/summaries/templates';
import type { Ball } from '@krikbuzz/shared';

function facts(overrides: Partial<InningsSummaryFacts> = {}): InningsSummaryFacts {
  return {
    cycleNumber: 1,
    innings: 1,
    battingTeam: 'Mumbai Mastiffs',
    bowlingTeam: 'Chennai Chargers',
    runs: 182,
    wickets: 6,
    overs: '20.0',
    legalBalls: 120,
    extras: 9,
    fours: 15,
    sixes: 8,
    target: null,
    chaseTarget: 183,
    resultText: null,
    topScorer: { player: 'Arjun Rane', runs: 78, ballsFaced: 49, fours: 7, sixes: 3 },
    topBowler: { player: 'Praveen Selvam', wickets: 3, runsConceded: 31, legalBalls: 24 },
    bestOver: { over: 18, runs: 19, wickets: 0 },
    powerplay: { runs: 54, wickets: 2 },
    ...overrides,
  };
}

describe('deterministic innings summary templates', () => {
  it('builds a first-innings summary and exactly three highlights from facts', () => {
    const result = buildTemplateSummary(facts());
    expect(result.summary).toBe(
      'Mumbai Mastiffs posted 182/6 in 20.0 overs against Chennai Chargers. Arjun Rane led the scoring with 78 off 49 balls. Chennai Chargers need 183 to win.',
    );
    expect(result.highlights).toEqual([
      'Arjun Rane top-scored with 78 off 49 balls, hitting 7 fours and 3 sixes.',
      'Praveen Selvam led the bowling with 3/31 from 24 balls.',
      'Powerplay: 54/2 in the first 6 overs.',
    ]);
    expect(result.highlights).toHaveLength(3);
  });

  it('builds a chase summary with result text and singular/plural wording', () => {
    const result = buildTemplateSummary(
      facts({
        innings: 2,
        battingTeam: 'Chennai Chargers',
        bowlingTeam: 'Mumbai Mastiffs',
        runs: 176,
        wickets: 9,
        target: 183,
        chaseTarget: 183,
        fours: 14,
        sixes: 1,
        resultText: 'Mumbai Mastiffs won by 6 runs',
        topScorer: { player: 'Kabir Mehta', runs: 61, ballsFaced: 44, fours: 5, sixes: 0 },
        topBowler: { player: 'Rohan Iyer', wickets: 0, runsConceded: 28, legalBalls: 24 },
        bestOver: { over: 12, runs: 1, wickets: 1 },
        powerplay: { runs: 40, wickets: 1 },
      }),
    );
    expect(result.summary).toBe(
      'Chennai Chargers finished on 176/9 in 20.0 overs chasing 183. Mumbai Mastiffs won by 6 runs. Kabir Mehta top-scored with 61 off 44 balls.',
    );
    expect(result.highlights).toEqual([
      'Kabir Mehta top-scored with 61 off 44 balls, hitting 5 fours and 0 sixes.',
      'Over 12 was the most expensive, conceding 1 run while taking 1 wicket.',
      'Powerplay: 40/1 in the first 6 overs.',
    ]);
  });

  it('falls back cleanly when the innings has no batter, bowler or powerplay data', () => {
    const first = buildTemplateSummary(
      facts({
        runs: 0,
        wickets: 10,
        overs: '0.0',
        legalBalls: 0,
        fours: 0,
        sixes: 0,
        topScorer: null,
        topBowler: null,
        bestOver: null,
        powerplay: null,
        chaseTarget: 1,
      }),
    );
    expect(first.summary).toBe(
      'Mumbai Mastiffs posted 0/10 in 0.0 overs against Chennai Chargers. Chennai Chargers need 1 to win.',
    );
    expect(first.highlights).toEqual([
      'No batter posted a notable individual score.',
      'Neither side could seize control in the middle overs.',
      'The innings featured 0 fours and 0 sixes.',
    ]);

    // Short innings (< 36 legal balls) never claim a powerplay stat; zero-wicket bowler falls back to best over.
    const short = buildTemplateSummary(
      facts({
        legalBalls: 10,
        overs: '1.4',
        fours: 0,
        sixes: 0,
        topBowler: { player: 'Praveen Selvam', wickets: 0, runsConceded: 12, legalBalls: 6 },
        bestOver: { over: 1, runs: 12, wickets: 0 },
        powerplay: { runs: 12, wickets: 0 },
      }),
    );
    expect(short.highlights[1]).toBe('Over 1 was the most expensive, conceding 12 runs.');
    expect(short.highlights[2]).toBe('The innings featured 0 fours and 0 sixes.');
  });
});

describe('commentary prompt payload', () => {
  it('sends only ball data and no match state, teams or history', () => {
    const ball: Ball = {
      matchId: 'demo',
      cycleId: 1,
      cycleNumber: 1,
      seq: 7,
      innings: 1,
      over: 2,
      ballInOver: 1,
      legal: true,
      batter: 'Arjun Rane',
      nonStriker: 'Kabir Mehta',
      bowler: 'Dinesh Raj',
      runsBat: 0,
      extraRuns: 0,
      totalRuns: 0,
      extraType: null,
      wicket: false,
      wicketType: null,
      dismissedBatter: null,
      commentary: 'Dot ball.',
      commentarySource: 'template',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const prompt = buildCommentaryPrompt(ball);
    expect(prompt.system).toBe(COMMENTARY_SYSTEM_PROMPT);
    const payload = JSON.parse(prompt.user) as Record<string, unknown>;
    expect(payload).toMatchObject({
      innings: 1,
      over: 2,
      ballInOver: 1,
      legal: true,
      batter: 'Arjun Rane',
      bowler: 'Dinesh Raj',
      runsBat: 0,
      extraRuns: 0,
      totalRuns: 0,
      extraType: null,
      wicket: false,
      wicketType: null,
      dismissedBatter: null,
    });
    // Non-striker, teams, targets, score and prior commentary are not part of the commentary prompt.
    expect(payload).not.toHaveProperty('nonStriker');
    expect(payload).not.toHaveProperty('commentary');
    expect(prompt.user).not.toContain('Kabir Mehta');
    expect(prompt.user).not.toContain('Mumbai');
  });
});
