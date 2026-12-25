/**
 * Deterministic innings summary + exactly three highlights, built only from SQL facts.
 * Stored and broadcast immediately when an innings ends; an AI upgrade may replace it later.
 */

export interface InningsSummaryFacts {
  cycleNumber: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  extras: number;
  fours: number;
  sixes: number;
  /** Chase target for innings 2, null for innings 1. */
  target: number | null;
  /** Runs needed to win: innings 1 -> runs + 1, innings 2 -> target. */
  chaseTarget: number;
  resultText: string | null;
  topScorer: { player: string; runs: number; ballsFaced: number; fours: number; sixes: number } | null;
  topBowler: { player: string; wickets: number; runsConceded: number; legalBalls: number } | null;
  bestOver: { over: number; runs: number; wickets: number } | null;
  powerplay: { runs: number; wickets: number } | null;
}

export interface TemplateSummary {
  summary: string;
  highlights: [string, string, string];
}

const runs = (n: number) => `${n} ${n === 1 ? 'run' : 'runs'}`;
const fours = (n: number) => `${n} ${n === 1 ? 'four' : 'fours'}`;
const sixes = (n: number) => `${n} ${n === 1 ? 'six' : 'sixes'}`;
const wickets = (n: number) => `${n} ${n === 1 ? 'wicket' : 'wickets'}`;

export function buildTemplateSummary(facts: InningsSummaryFacts): TemplateSummary {
  let summary: string;
  if (facts.innings === 1) {
    summary = `${facts.battingTeam} posted ${facts.runs}/${facts.wickets} in ${facts.overs} overs against ${facts.bowlingTeam}.`;
    if (facts.topScorer) {
      summary += ` ${facts.topScorer.player} led the scoring with ${facts.topScorer.runs} off ${facts.topScorer.ballsFaced} balls.`;
    }
    summary += ` ${facts.bowlingTeam} need ${facts.chaseTarget} to win.`;
  } else {
    summary = `${facts.battingTeam} finished on ${facts.runs}/${facts.wickets} in ${facts.overs} overs chasing ${facts.chaseTarget}.`;
    if (facts.resultText) summary += ` ${facts.resultText}.`;
    if (facts.topScorer) {
      summary += ` ${facts.topScorer.player} top-scored with ${facts.topScorer.runs} off ${facts.topScorer.ballsFaced} balls.`;
    }
  }

  const highlightOne = facts.topScorer
    ? `${facts.topScorer.player} top-scored with ${facts.topScorer.runs} off ${facts.topScorer.ballsFaced} balls, hitting ${fours(facts.topScorer.fours)} and ${sixes(facts.topScorer.sixes)}.`
    : 'No batter posted a notable individual score.';

  let highlightTwo: string;
  if (facts.topBowler && facts.topBowler.wickets > 0) {
    const bowler = facts.topBowler;
    highlightTwo = `${bowler.player} led the bowling with ${bowler.wickets}/${bowler.runsConceded} from ${bowler.legalBalls} balls.`;
  } else if (facts.bestOver) {
    highlightTwo = `Over ${facts.bestOver.over} was the most expensive, conceding ${runs(facts.bestOver.runs)}${
      facts.bestOver.wickets > 0 ? ` while taking ${wickets(facts.bestOver.wickets)}` : ''
    }.`;
  } else {
    highlightTwo = 'Neither side could seize control in the middle overs.';
  }

  const highlightThree =
    facts.powerplay && facts.legalBalls >= 36
      ? `Powerplay: ${facts.powerplay.runs}/${facts.powerplay.wickets} in the first 6 overs.`
      : `The innings featured ${fours(facts.fours)} and ${sixes(facts.sixes)}.`;

  return { summary, highlights: [highlightOne, highlightTwo, highlightThree] };
}
