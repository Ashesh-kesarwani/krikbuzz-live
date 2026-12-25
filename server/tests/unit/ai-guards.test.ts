import { describe, expect, it } from 'vitest';
import {
  allowedNamesFrom,
  claimedRunCounts,
  collectNumbers,
  extractNumberTokens,
  guardAiCommentary,
  guardAiPhrasing,
  guardAiSummary,
  namesInText,
  numbersAllowed,
  unknownNames,
  type CommentaryFacts,
} from '../../src/modules/ai/guards';

const dotBall: CommentaryFacts = {
  batter: 'Kabir Mehta',
  bowler: 'Praveen Selvam',
  nonStriker: 'Arjun Rane',
  runsBat: 0,
  extraRuns: 0,
  totalRuns: 0,
  extraType: null,
  wicket: false,
  wicketType: null,
  over: 16,
  ballInOver: 2,
};

const fourBall: CommentaryFacts = { ...dotBall, runsBat: 4, totalRuns: 4 };
const sixBall: CommentaryFacts = { ...dotBall, runsBat: 6, totalRuns: 6 };
const wicketBall: CommentaryFacts = {
  ...dotBall,
  wicket: true,
  wicketType: 'caught',
  dismissedBatter: 'Kabir Mehta',
};
const wideBall: CommentaryFacts = { ...dotBall, extraType: 'wide', extraRuns: 1, totalRuns: 1 };
const noBall: CommentaryFacts = { ...dotBall, extraType: 'noball', extraRuns: 1, totalRuns: 1 };

describe('number and name guard helpers', () => {
  it('extracts numeric tokens and compares them numerically', () => {
    expect(extractNumberTokens('162/6 in 20.0 overs (RR 8.10)')).toEqual(['162', '6', '20.0', '8.10']);
    const allowed = new Set([8.1, 162, 6, 20]);
    expect(numbersAllowed('Mumbai are 162/6 after 20 overs at 8.10 an over', allowed)).toBe(true);
    expect(numbersAllowed('Mumbai are 162/6 after 20 overs, 99 to win', allowed)).toBe(false);
  });

  it('collects numbers recursively from numbers, strings and nested structures', () => {
    const numbers = collectNumbers({ runs: 58, overs: '14.3', list: ['2 wkts', { rr: 7.25 }], ok: true });
    expect([...numbers].sort((a, b) => a - b)).toEqual([2, 7.25, 14.3, 58]);
  });

  it('finds roster and team names and reports unknown ones', () => {
    expect([...namesInText('Kabir Mehta plays for Mumbai Mastiffs')].sort()).toEqual([
      'Kabir Mehta',
      'Mumbai Mastiffs',
    ]);
    expect(unknownNames('Kabir Mehta and Praveen Selvam', new Set(['Kabir Mehta']))).toEqual(['Praveen Selvam']);
    expect([...allowedNamesFrom({ player: 'Arjun Rane', team: 'Chennai Chargers' })].sort()).toEqual([
      'Arjun Rane',
      'Chennai Chargers',
    ]);
  });

  it('reads explicit run claims from digits and number words', () => {
    expect(claimedRunCounts('takes two runs, 3 runs added')).toEqual([2, 3]);
    expect(claimedRunCounts('FOUR runs! No run there.')).toEqual([4]);
  });
});

describe('guardAiCommentary', () => {
  it('accepts clean ball-data-only lines and normalises whitespace/quotes', () => {
    expect(guardAiCommentary('  "Dot ball — Praveen Selvam beats Kabir Mehta\'s outside edge."  ', dotBall)).toEqual({
      ok: true,
      value: "Dot ball — Praveen Selvam beats Kabir Mehta's outside edge.",
    });
    expect(guardAiCommentary('FOUR! Kabir Mehta threads the gap off Praveen Selvam.', fourBall).ok).toBe(true);
    expect(guardAiCommentary('SIX! Kabir Mehta launches Praveen Selvam into the stands.', sixBall).ok).toBe(true);
    expect(guardAiCommentary('OUT! Kabir Mehta is caught off Praveen Selvam.', wicketBall).ok).toBe(true);
    expect(guardAiCommentary('Wide! Praveen Selvam sprays it down the leg side.', wideBall).ok).toBe(true);
    expect(guardAiCommentary('No-ball! Praveen Selvam oversteps and one run is taken.', noBall).ok).toBe(true);
    // Mentioning the non-striker and using numbers from the ball data is fine.
    expect(guardAiCommentary('Kabir Mehta pushes to cover, Arjun Rane wants the single.', dotBall).ok).toBe(true);
    expect(guardAiCommentary('Kabir Mehta takes 1 run off Praveen Selvam.', { ...dotBall, runsBat: 1, totalRuns: 1 }).ok).toBe(
      true,
    );
  });

  it('rejects empty, multi-line, overlong or markdown output', () => {
    expect(guardAiCommentary('   ', dotBall)).toMatchObject({ ok: false, reason: 'empty commentary' });
    expect(guardAiCommentary('Line one\nLine two', dotBall)).toMatchObject({ ok: false, reason: 'multiline commentary' });
    expect(guardAiCommentary('x'.repeat(221), dotBall)).toMatchObject({ ok: false, reason: 'commentary too long' });
    expect(guardAiCommentary('**Dot ball** from Praveen Selvam', dotBall)).toMatchObject({
      ok: false,
      reason: 'markdown characters',
    });
  });

  it('rejects numbers that are not in the ball data', () => {
    expect(guardAiCommentary('Kabir Mehta is scoring at 7.5 an over.', dotBall)).toMatchObject({
      ok: false,
      reason: 'number not present in ball data',
    });
    // 16 is the over number, so it passes the numeric allowlist, but claiming 16 runs contradicts the dot ball.
    expect(guardAiCommentary('Kabir Mehta takes 16 runs off Praveen Selvam.', dotBall)).toMatchObject({
      ok: false,
      reason: 'claims 16 runs but the delivery had 0',
    });
    // 2 is in the ball-data allowlist (ball in over), but claiming "2 runs" contradicts the four.
    expect(guardAiCommentary('Kabir Mehta gets 2 runs off Praveen Selvam.', fourBall)).toMatchObject({
      ok: false,
      reason: 'claims 2 runs but the delivery had 4',
    });
  });

  it('rejects players or teams that are not part of the delivery data', () => {
    const withoutNonStriker = { ...dotBall, nonStriker: undefined };
    expect(guardAiCommentary('Kabir Mehta pushes it, Rohan Iyer fields.', withoutNonStriker)).toMatchObject({
      ok: false,
      reason: 'name not in ball data: Rohan Iyer',
    });
    expect(guardAiCommentary('Kabir Mehta defends for the Mumbai Mastiffs.', dotBall)).toMatchObject({
      ok: false,
      reason: 'name not in ball data: Mumbai Mastiffs',
    });
  });

  it('rejects contradictions about wickets, extras and boundaries', () => {
    expect(guardAiCommentary('OUT! Kabir Mehta is caught behind off Praveen Selvam.', dotBall)).toMatchObject({
      ok: false,
      reason: 'claims a wicket on a non-wicket ball',
    });
    expect(guardAiCommentary('Kabir Mehta misses a straight one from Praveen Selvam.', wicketBall)).toMatchObject({
      ok: false,
      reason: 'wicket ball needs dismissal wording',
    });
    expect(guardAiCommentary('Wide called — Praveen Selvam sprays it down leg.', dotBall)).toMatchObject({
      ok: false,
      reason: 'claims a wide on a non-wide delivery',
    });
    expect(guardAiCommentary('No-ball! Praveen Selvam oversteps.', wideBall)).toMatchObject({
      ok: false,
      reason: 'claims a no-ball on a non-no-ball delivery',
    });
    expect(guardAiCommentary('FOUR! Kabir Mehta clips it away.', { ...dotBall, runsBat: 3, totalRuns: 3 })).toMatchObject({
      ok: false,
      reason: 'claims a four without four runs off the bat',
    });
    expect(guardAiCommentary('SIX! Kabir Mehta lofts it over long-on.', fourBall)).toMatchObject({
      ok: false,
      reason: 'claims a six without six runs off the bat',
    });
  });
});

describe('guardAiSummary', () => {
  const facts = {
    cycleNumber: 1,
    innings: 1,
    battingTeam: 'Mumbai Mastiffs',
    bowlingTeam: 'Chennai Chargers',
    runs: 162,
    wickets: 6,
    overs: '20.0',
    extras: 9,
    fours: 14,
    sixes: 6,
    resultText: null,
    topScorer: { player: 'Kabir Mehta', runs: 58, ballsFaced: 41, fours: 5, sixes: 3 },
    topBowler: { player: 'Praveen Selvam', wickets: 3, runsConceded: 24, legalBalls: 24 },
  };
  const goodSummary = {
    summary:
      'Mumbai Mastiffs posted 162/6 in 20 overs against Chennai Chargers, with Kabir Mehta making 58 off 41 balls.',
    highlights: [
      'Kabir Mehta top-scored with 58 off 41 balls, hitting 5 fours and 3 sixes.',
      'Praveen Selvam led the bowling with 3/24 from 24 balls.',
      'The innings featured 14 fours and 6 sixes.',
    ],
  };

  it('accepts valid JSON (including fenced JSON) and collapses whitespace', () => {
    const result = guardAiSummary(JSON.stringify(goodSummary), facts);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.highlights).toHaveLength(3);
      expect(result.value.summary).toContain('162/6');
    }
    const fenced = guardAiSummary('```json\n' + JSON.stringify(goodSummary) + '\n```', facts);
    expect(fenced.ok).toBe(true);
  });

  it('rejects wrong shape: invalid JSON, missing fields, wrong highlight count, extra fields, bad lengths', () => {
    expect(guardAiSummary('not json', facts)).toMatchObject({ ok: false, reason: 'summary is not valid JSON' });
    expect(guardAiSummary(JSON.stringify([goodSummary]), facts)).toMatchObject({
      ok: false,
      reason: 'summary JSON must be an object',
    });
    expect(guardAiSummary(JSON.stringify({ ...goodSummary, extra: 1 }), facts)).toMatchObject({
      ok: false,
      reason: 'summary JSON has unexpected fields',
    });
    expect(guardAiSummary(JSON.stringify({ ...goodSummary, highlights: goodSummary.highlights.slice(0, 2) }), facts)).toMatchObject({
      ok: false,
      reason: 'summary must contain exactly 3 highlights',
    });
    expect(guardAiSummary(JSON.stringify({ ...goodSummary, summary: 'Too short.' }), facts)).toMatchObject({
      ok: false,
      reason: 'summary text missing or wrong length',
    });
    expect(
      guardAiSummary(JSON.stringify({ ...goodSummary, highlights: [goodSummary.highlights[0], 'ok!!', goodSummary.highlights[2]] }), facts),
    ).toMatchObject({ ok: false, reason: 'highlight missing or wrong length' });
  });

  it('rejects hallucinated numbers and names, but allows facts-derived ones', () => {
    const extraNumber = guardAiSummary(
      JSON.stringify({ ...goodSummary, summary: goodSummary.summary + ' They will chase 250 easily.' }),
      facts,
    );
    expect(extraNumber).toMatchObject({ ok: false, reason: 'summary mentions a number not present in the facts' });

    const extraName = guardAiSummary(
      JSON.stringify({
        ...goodSummary,
        highlights: [goodSummary.highlights[0], 'Arjun Rane took 3 catches.', goodSummary.highlights[2]],
      }),
      facts,
    );
    expect(extraName).toMatchObject({ ok: false, reason: 'summary mentions a name not in the facts: Arjun Rane' });

    const rosterNameNotInFacts = guardAiSummary(
      JSON.stringify({ ...goodSummary, highlights: [goodSummary.highlights[0], 'Arjun Rane bowled well.', goodSummary.highlights[2]] }),
      facts,
    );
    expect(rosterNameNotInFacts).toMatchObject({
      ok: false,
      reason: 'summary mentions a name not in the facts: Arjun Rane',
    });
  });
});

describe('guardAiPhrasing', () => {
  const context = {
    allowedNumbers: new Set([162, 6, 20, 8.1, 163]),
    allowedNames: new Set(['Mumbai Mastiffs', 'Chennai Chargers']),
  };

  it('accepts grounded single-line answers', () => {
    expect(guardAiPhrasing('Mumbai Mastiffs are 162/6 after 20 overs (run rate 8.10).', context)).toEqual({
      ok: true,
      value: 'Mumbai Mastiffs are 162/6 after 20 overs (run rate 8.10).',
    });
  });

  it('rejects ungrounded numbers, names, multiline answers and markdown', () => {
    expect(guardAiPhrasing('They need 50 runs from 12 balls.', context)).toMatchObject({
      ok: false,
      reason: 'answer mentions a number not present in the facts',
    });
    expect(guardAiPhrasing('Arjun Rane is 162/6.', context)).toMatchObject({
      ok: false,
      reason: 'answer mentions a name not in the facts: Arjun Rane',
    });
    expect(guardAiPhrasing('Line one\nLine two', context)).toMatchObject({ ok: false, reason: 'multiline answer' });
    expect(guardAiPhrasing('**Answer**: 162/6', context)).toMatchObject({ ok: false, reason: 'markdown characters' });
    expect(guardAiPhrasing('   ', context)).toMatchObject({ ok: false, reason: 'empty answer' });
  });
});
