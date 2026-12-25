import { TEAMS, type ExtraType, type TeamId, type WicketType } from '@krikbuzz/shared';

/**
 * Deterministic guardrails for every AI output.
 *
 * The AI never writes SQL and never computes numbers: it only (a) picks a query type + params
 * and (b) rephrases facts computed by SQL. These guards are the last line of defence:
 *  - every numeric token in AI text must exist in the facts allowlist,
 *  - roster/team names must come from the facts (no invented or rival players),
 *  - ball commentary must not contradict the delivery data (wicket, extras, four/six, run count).
 * Any failed guard means the deterministic template/rules text is used instead.
 */

export const ROSTER_PLAYERS: readonly string[] = [...TEAMS.mum.players, ...TEAMS.che.players];
export const TEAM_NAMES: readonly string[] = (Object.keys(TEAMS) as TeamId[]).map((id) => TEAMS[id].name);

export type GuardResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const NUMBER_TOKEN = /\d+(?:\.\d+)?/g;

/** All numeric tokens in a piece of text, e.g. "162/6 in 20.0" -> ["162", "6", "20.0"]. */
export function extractNumberTokens(text: string): string[] {
  return text.match(NUMBER_TOKEN) ?? [];
}

/** Recursively collect every number mentioned in a JSON-like facts object (numbers and digit strings). */
export function collectNumbers(value: unknown, out: Set<number> = new Set()): Set<number> {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(value);
    return out;
  }
  if (typeof value === 'string') {
    for (const token of extractNumberTokens(value)) out.add(Number(token));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectNumbers(item, out);
  }
  return out;
}

/** True when every numeric token in `text` is numerically present in `allowed`. */
export function numbersAllowed(text: string, allowed: ReadonlySet<number>): boolean {
  return extractNumberTokens(text).every((token) => allowed.has(Number(token)));
}

/** Roster players and team names that literally appear in the given text/facts. */
export function namesInText(text: string): Set<string> {
  const lower = text.toLowerCase();
  const names = new Set<string>();
  for (const name of [...ROSTER_PLAYERS, ...TEAM_NAMES]) {
    if (lower.includes(name.toLowerCase())) names.add(name);
  }
  return names;
}

/** Roster/team names mentioned anywhere in a facts object. */
export function allowedNamesFrom(value: unknown): Set<string> {
  return namesInText(JSON.stringify(value));
}

/** Roster/team names present in `text` that are not in `allowed`. */
export function unknownNames(text: string, allowed: ReadonlySet<string>): string[] {
  const unknown: string[] = [];
  for (const name of namesInText(text)) {
    if (!allowed.has(name)) unknown.push(name);
  }
  return unknown;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function stripWrappingQuotes(text: string): string {
  return text.replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g, '').trim();
}

/** Strip a single ```json ... ``` fence some models wrap around JSON. */
export function stripJsonFence(raw: string): string {
  const text = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  return match ? match[1]!.trim() : text;
}

// ---------------------------------------------------------------------------
// Ball commentary guard
// ---------------------------------------------------------------------------

export interface CommentaryFacts {
  batter: string;
  bowler: string;
  nonStriker?: string | null;
  dismissedBatter?: string | null;
  runsBat: number;
  extraRuns: number;
  totalRuns: number;
  extraType: ExtraType | null;
  wicket: boolean;
  wicketType: WicketType | null;
  over?: number;
  ballInOver?: number;
}

const WICKET_CLAIM = /\b(out|wicket|wickets|caught|lbw|stumped|dismissed)\b/i;
const WICKET_EVIDENCE =
  /\b(out|wicket|wickets|bowled|caught|lbw|stumped|dismissed|trapped|stumps?|timber|gone|keeper)\b/i;
const WIDE_CLAIM = /(?:^|\b)wide\s*(?:called|signalled|signaled|given)\b|^\s*wide\b/i;
const NO_BALL_CLAIM = /\bno[-\s]?ball\b/i;

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/** Explicit run claims like "3 runs", "four runs", "one run" found in commentary. */
export function claimedRunCounts(text: string): number[] {
  const claims: number[] = [];
  const pattern = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+runs?\b/gi;
  for (const match of text.matchAll(pattern)) {
    const token = match[1]!.toLowerCase();
    const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORDS[token];
    if (value !== undefined) claims.push(value);
  }
  return claims;
}

/**
 * Validate an AI-written commentary line against the delivery that produced it.
 * Returns the cleaned line or a reason why it must be discarded (template stays).
 */
export function guardAiCommentary(raw: string, ball: CommentaryFacts): GuardResult<string> {
  if (/[\r\n]/.test(raw.trim())) return { ok: false, reason: 'multiline commentary' };
  const text = stripWrappingQuotes(collapseWhitespace(raw));
  if (!text) return { ok: false, reason: 'empty commentary' };
  if (text.length > 220) return { ok: false, reason: 'commentary too long' };
  if (/[*#`_>]/.test(text)) return { ok: false, reason: 'markdown characters' };

  const allowedNumbers = new Set<number>([ball.runsBat, ball.extraRuns, ball.totalRuns]);
  if (ball.over !== undefined) allowedNumbers.add(ball.over);
  if (ball.ballInOver !== undefined) allowedNumbers.add(ball.ballInOver);
  if (!numbersAllowed(text, allowedNumbers)) return { ok: false, reason: 'number not present in ball data' };

  const allowedNames = new Set<string>();
  for (const name of [ball.batter, ball.bowler, ball.nonStriker, ball.dismissedBatter]) {
    if (name) allowedNames.add(name);
  }
  const strangers = unknownNames(text, allowedNames);
  if (strangers.length > 0) return { ok: false, reason: `name not in ball data: ${strangers[0]}` };

  if (ball.wicket) {
    if (!WICKET_EVIDENCE.test(text)) return { ok: false, reason: 'wicket ball needs dismissal wording' };
  } else if (WICKET_CLAIM.test(text)) {
    return { ok: false, reason: 'claims a wicket on a non-wicket ball' };
  }

  if (ball.extraType !== 'wide' && WIDE_CLAIM.test(text)) {
    return { ok: false, reason: 'claims a wide on a non-wide delivery' };
  }
  if (ball.extraType !== 'noball' && NO_BALL_CLAIM.test(text)) {
    return { ok: false, reason: 'claims a no-ball on a non-no-ball delivery' };
  }

  if (ball.runsBat < 4 && /\b(four|fours|boundary|boundaries)\b/i.test(text)) {
    return { ok: false, reason: 'claims a four without four runs off the bat' };
  }
  if (ball.runsBat !== 6 && /\b(six|sixes|maximum|maximums)\b/i.test(text)) {
    return { ok: false, reason: 'claims a six without six runs off the bat' };
  }

  const allowedRunClaims = new Set<number>([ball.runsBat, ball.extraRuns, ball.totalRuns]);
  for (const claim of claimedRunCounts(text)) {
    if (!allowedRunClaims.has(claim)) {
      return { ok: false, reason: `claims ${claim} runs but the delivery had ${ball.totalRuns}` };
    }
  }

  return { ok: true, value: text };
}

// ---------------------------------------------------------------------------
// Innings summary guard
// ---------------------------------------------------------------------------

export interface GuardedSummary {
  summary: string;
  highlights: [string, string, string];
}

const summaryShape = {
  summary: (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const text = collapseWhitespace(value);
    return text.length >= 20 && text.length <= 600 ? text : null;
  },
  highlight: (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const text = collapseWhitespace(value);
    return text.length >= 5 && text.length <= 200 ? text : null;
  },
};

/** Validate AI innings summary JSON against the facts and length/shape rules. */
export function guardAiSummary(raw: string, facts: unknown): GuardResult<GuardedSummary> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(raw));
  } catch {
    return { ok: false, reason: 'summary is not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'summary JSON must be an object' };
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'summary' && key !== 'highlights')) {
    return { ok: false, reason: 'summary JSON has unexpected fields' };
  }
  const summary = summaryShape.summary(record.summary);
  if (!summary) return { ok: false, reason: 'summary text missing or wrong length' };
  if (!Array.isArray(record.highlights) || record.highlights.length !== 3) {
    return { ok: false, reason: 'summary must contain exactly 3 highlights' };
  }
  const highlights: string[] = [];
  for (const item of record.highlights) {
    const highlight = summaryShape.highlight(item);
    if (!highlight) return { ok: false, reason: 'highlight missing or wrong length' };
    highlights.push(highlight);
  }

  const allowedNumbers = collectNumbers(facts);
  const allowedNames = allowedNamesFrom(facts);
  const allTexts = [summary, ...highlights];
  for (const text of allTexts) {
    if (!numbersAllowed(text, allowedNumbers)) {
      return { ok: false, reason: 'summary mentions a number not present in the facts' };
    }
    const strangers = unknownNames(text, allowedNames);
    if (strangers.length > 0) {
      return { ok: false, reason: `summary mentions a name not in the facts: ${strangers[0]}` };
    }
  }
  return { ok: true, value: { summary, highlights: [highlights[0]!, highlights[1]!, highlights[2]!] } };
}

// ---------------------------------------------------------------------------
// Ask phrasing guard
// ---------------------------------------------------------------------------

export interface PhrasingGuardContext {
  allowedNumbers: ReadonlySet<number>;
  allowedNames: ReadonlySet<string>;
}

/** Validate an AI-phrased Ask answer: single short answer, allowlisted numbers and names only. */
export function guardAiPhrasing(raw: string, context: PhrasingGuardContext): GuardResult<string> {
  if (/[\r\n]/.test(raw.trim())) return { ok: false, reason: 'multiline answer' };
  const text = stripWrappingQuotes(collapseWhitespace(raw));
  if (!text) return { ok: false, reason: 'empty answer' };
  if (text.length > 500) return { ok: false, reason: 'answer too long' };
  if (/[*#`_>]/.test(text)) return { ok: false, reason: 'markdown characters' };
  if (!numbersAllowed(text, context.allowedNumbers)) {
    return { ok: false, reason: 'answer mentions a number not present in the facts' };
  }
  const strangers = unknownNames(text, context.allowedNames);
  if (strangers.length > 0) return { ok: false, reason: `answer mentions a name not in the facts: ${strangers[0]}` };
  return { ok: true, value: text };
}
