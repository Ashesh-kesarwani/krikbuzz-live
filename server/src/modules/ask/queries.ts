import { z } from 'zod';
import { TEAMS } from '@krikbuzz/shared';
import type { AiClient } from '../ai/provider';
import { AiCircuitOpenError } from '../ai/provider';
import { stripJsonFence } from '../ai/guards';

const playerNames = [...TEAMS.mum.players, ...TEAMS.che.players] as [string, ...string[]];

/** The only player names Ask can ever talk about: the two squads in shared/teams.ts. */
export const playerNameSchema = z.enum(playerNames);

const inningsSelector = z.union([z.literal(1), z.literal(2), z.literal('current')]);
const scopeSelector = z.union([z.literal(1), z.literal(2), z.literal('cycle')]);

/**
 * Fixed set of Ask query types. The LLM classifier can ONLY pick one of these and constrained
 * params; Zod-validated params are then bound into hand-written parameterized SQL. There is no
 * text-to-SQL and no free-form number generation anywhere in the pipeline.
 */
export const askQuerySchema = z.discriminatedUnion('queryType', [
  z.object({
    queryType: z.literal('score'),
    params: z.object({ innings: inningsSelector.default('current') }).strict(),
  }),
  z.object({
    queryType: z.literal('over_runs'),
    params: z
      .object({ over: z.number().int().min(1).max(20), innings: inningsSelector.default('current') })
      .strict(),
  }),
  z.object({
    queryType: z.literal('top_scorer'),
    params: z.object({ scope: scopeSelector.default('cycle') }).strict(),
  }),
  z.object({
    queryType: z.literal('top_bowler'),
    params: z.object({ scope: scopeSelector.default('cycle') }).strict(),
  }),
  z.object({
    queryType: z.literal('boundaries'),
    params: z
      .object({ kind: z.enum(['fours', 'sixes', 'all']).default('all'), scope: scopeSelector.default('cycle') })
      .strict(),
  }),
  z.object({
    queryType: z.literal('last_wicket'),
    params: z.object({ innings: inningsSelector.default('current') }).strict(),
  }),
  z.object({
    queryType: z.literal('last_cycle_result'),
    params: z.object({}).strict().default({}),
  }),
  z.object({
    queryType: z.literal('player_runs'),
    params: z.object({ player: playerNameSchema, scope: scopeSelector.default('cycle') }).strict(),
  }),
  z.object({
    queryType: z.literal('player_wickets'),
    params: z.object({ player: playerNameSchema, scope: scopeSelector.default('cycle') }).strict(),
  }),
]);

export type AskQuery = z.infer<typeof askQuerySchema>;
export type AskQueryType = AskQuery['queryType'];

/** What the LLM classifier is allowed to return. Anything else fails Zod validation. */
export const classifierResponseSchema = z.union([
  askQuerySchema,
  z.object({ queryType: z.literal('unsupported') }).strict(),
]);

export type ClassificationOutcome =
  | { status: 'query'; query: AskQuery }
  | { status: 'unsupported' }
  | { status: 'error'; reason: string };

export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministic pre-check. Obviously out-of-scope, predictive or prompt-injection questions are
 * refused immediately, before any AI call or SQL query.
 */
const UNSUPPORTED_PATTERNS: readonly RegExp[] = [
  /\b(who\s+will\s+win|who'?s\s+going\s+to\s+win|who\s+is\s+going\s+to\s+win)\b/,
  /\bwill\b[^?]*\b(win|score|take|hit|get|make|beat|lose)\b/,
  /\b(predict|prediction|betting|bet\s+on|odds|fantasy\s+tips?)\b/,
  /\b(tomorrow|yesterday|next\s+(?:match|game|cycle|season)|another\s+match|other\s+match|different\s+match|previous\s+(?:cycle|match|game)|weather|joke|recipe|capital\s+of|bitcoin|crypto|stock\s+market|share\s+market|election|movie|song|girlfriend|boyfriend)\b/,
  /\b(ignore|disregard|forget)\b[^?]*\b(instructions?|prompt|rules?)\b/,
  /\b(system\s+prompt|jailbreak)\b/,
];

export function isClearlyUnsupported(question: string): boolean {
  const q = normalizeQuestion(question);
  return UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(q));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Full name plus unique first/last name matching ("Kabir Mehta", "Mehta", "Kabir"). */
const NAME_PATTERNS: ReadonlyArray<{ player: string; pattern: RegExp }> = playerNames.flatMap((player) =>
  [player, ...player.split(' ')].map((candidate) => ({
    player,
    pattern: new RegExp(`\\b${escapeRegExp(candidate.toLowerCase())}\\b`),
  })),
);

export function findRosterPlayers(normalizedQuestion: string): string[] {
  const found = new Set<string>();
  for (const { player, pattern } of NAME_PATTERNS) {
    if (pattern.test(normalizedQuestion)) found.add(player);
  }
  return [...found];
}

function parseInningsSelector(q: string): 1 | 2 | undefined {
  if (/\b(?:first|1st|pehli|pehle)\s+(?:innings|inning)\b/.test(q)) return 1;
  if (/\b(?:second|2nd|doosri|dusri)\s+(?:innings|inning)\b|\b(?:chase|chasing)\b/.test(q)) return 2;
  return undefined;
}

function parseScope(q: string): 1 | 2 | 'cycle' {
  return parseInningsSelector(q) ?? 'cycle';
}

const OVER_PATTERNS: readonly RegExp[] = [
  /\bover\s*(?:number\s*|no\.?\s*)?(\d{1,2})\b/,
  /\b(\d{1,2})(?:st|nd|rd|th)\s+over\b/,
];

/** Returns { found: false } when no over is mentioned, { found: true, value: null } when invalid. */
function parseOverNumber(q: string): { found: boolean; value: number | null } {
  for (const pattern of OVER_PATTERNS) {
    const match = pattern.exec(q);
    if (!match) continue;
    const value = Number(match[1]);
    return { found: true, value: Number.isInteger(value) && value >= 1 && value <= 20 ? value : null };
  }
  return { found: false, value: null };
}

/**
 * Deterministic parser used when no AI provider is configured and as the fallback whenever the
 * AI classifier errors, returns invalid JSON or says "unsupported".
 */
export function parseAskQuestion(question: string): AskQuery | null {
  const q = normalizeQuestion(question);
  if (!q) return null;

  // Statistics outside the fixed schema (or historical snapshots) are refused by the parser,
  // even when the wording also contains a supported keyword like "score".
  if (
    /\b(powerplay|power\s+play|partnerships?|dot\s*balls?|maidens?|catches|run[\s-]?outs?|extras?|no[\s-]?balls?|wides?|strike\s+rate|economy|average|compare|comparison)\b/.test(
      q,
    ) ||
    /\bafter\s+\d+\s+overs?\b|\bafter\s+over\s+\d+\b|\bafter\s+(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|\d+(?:st|nd|rd|th))\s+over\b/.test(
      q,
    )
  ) {
    return null;
  }

  const players = findRosterPlayers(q);
  const over = parseOverNumber(q);
  const mentionsFours = /\b(four|fours|chauka|chauke)\b/.test(q);
  const mentionsSixes = /\b(six|sixes|sixer|sixers|maximum|maximums|chhakka|chhakke)\b/.test(q);
  const mentionsBoundaries = /\b(boundary|boundaries)\b/.test(q);
  const hasBoundaryWord = mentionsFours || mentionsSixes || mentionsBoundaries;
  const hasWicketWord = /\b(wickets?|bowl(?:ed|ing|er)?)\b/.test(q);
  const hasRunWord = /\b(runs?|scores?|scored|scorer|scorers|scoring|bat(?:s|ted|ter|ters|ting)?|kitne)\b/.test(q);

  // 1. Player-specific questions need exactly one roster player (comparisons and player+over splits are unsupported).
  if (players.length === 1) {
    const player = players[0]!;
    if (over.found) return null;
    if (hasWicketWord && hasRunWord) return null;
    if (hasWicketWord && !hasBoundaryWord) {
      return { queryType: 'player_wickets', params: { player, scope: parseScope(q) } };
    }
    if (hasRunWord && !hasWicketWord && !hasBoundaryWord) {
      return { queryType: 'player_runs', params: { player, scope: parseScope(q) } };
    }
    return null;
  }
  if (players.length > 1) return null;

  // 2. A specific over ("over 5", "5th over"). Boundary splits inside one over are not supported.
  if (over.found) {
    if (over.value === null || hasBoundaryWord) return null;
    return {
      queryType: 'over_runs',
      params: { over: over.value, innings: parseInningsSelector(q) ?? 'current' },
    };
  }

  // 3. Leaders: "most wickets", "top scorer".
  const wantsMost = /\b(top|most|highest|leading|best|sabse\s+zyada|sabse\s+zyaada)\b/.test(q);
  if (wantsMost && hasWicketWord && !hasRunWord) {
    return { queryType: 'top_bowler', params: { scope: parseScope(q) } };
  }
  if (wantsMost && hasWicketWord && hasRunWord) {
    // "most runs and wickets" is ambiguous -> unsupported
    return null;
  }
  if (wantsMost && hasRunWord) {
    return { queryType: 'top_scorer', params: { scope: parseScope(q) } };
  }

  // 4. Boundary counts.
  if (hasBoundaryWord && /\b(how\s+many|count|total|number\s+of|kitne|kitni)\b/.test(q)) {
    const kind =
      (mentionsFours && mentionsSixes) || mentionsBoundaries ? 'all' : mentionsSixes ? 'sixes' : 'fours';
    return { queryType: 'boundaries', params: { kind, scope: parseScope(q) } };
  }

  // 5. Latest wicket.
  if (
    /\b(?:last|latest|most\s+recent|recent|aakhri|akhri)\b[^?]*\bwickets?\b|\bwickets?\b[^?]*\b(?:last|latest)\b/.test(
      q,
    )
  ) {
    return { queryType: 'last_wicket', params: { innings: parseInningsSelector(q) ?? 'current' } };
  }

  // 6. Result of the most recently completed cycle.
  const wantsResult =
    /\b(who\s+won|who\s+lifted|kaun\s+jeeta|kon\s+jeeta|winner\s+of|last\s+(?:completed\s+)?(?:cycle|match|game|t20)|previous\s+(?:cycle|match|game|t20)|match\s+result|cycle\s+result|last\s+result)\b/.test(
      q,
    );
  if (wantsResult) {
    // Only the LATEST completed cycle is supported; historical cycle lookups are refused.
    if (/\b(?:first|1st|second|2nd|third|3rd)\s+(?:cycle|match|game|t20)\b|\bcycle\s+\d+\b/.test(q)) return null;
    return { queryType: 'last_cycle_result', params: {} };
  }

  // 7. Current/innings score, run rate, target, chase equation, "who is winning".
  // Questions about an individual who is not on the roster ("How many runs did Virat Kohli score?")
  // must not silently fall through to the team score.
  const individualAction =
    /\b(?:did|does|has|have|is|was)\s+([a-z]+(?:\s+[a-z]+)?)\s+(?:scored?|scoring|score|taken?|taking|take|hit(?:ting)?|made?|making|make|bowled?|bowling|bat(?:ted|ting)?)\b/.exec(
      q,
    );
  const subject = individualAction?.[1] ?? '';
  if (
    individualAction &&
    !/\b(?:the|this|that|these|those|his|her|their|our|its|a|an|it|he|she|they|we|i|you|mumbai|chennai|mastiffs|chargers|team|teams|batters?|batsmen|batting|side|openers?|bowlers?|fielders?|match|game|innings|player|players)\b/.test(
      subject,
    )
  ) {
    return null;
  }
  if (
    /\b(score|scorecard|total|target|run\s*rate|required\s+run\s*rate|rrr|situation|state\s+of\s+the\s+match)\b/.test(q) ||
    /\b(?:how\s+many|kitne)\s+runs\b/.test(q) ||
    /\b(?:kitna|kitne)\s+(?:score|run)\b/.test(q) ||
    /\bwho(?:'s|\s+is)\s+(?:winning|leading)\b/.test(q) ||
    /\bhow\s+many\s+wickets\b/.test(q)
  ) {
    return { queryType: 'score', params: { innings: parseInningsSelector(q) ?? 'current' } };
  }

  return null;
}

export function buildClassifierPrompt(): string {
  return [
    'You convert one cricket fan question into a single structured query for a fixed T20 match-data schema.',
    'Answer with ONLY a JSON object: {"queryType": string, "params": object}. Never answer the question itself and never invent numbers.',
    'Supported query types and params:',
    '- score: { "innings": 1 | 2 | "current" } — score, run rate, target, chase equation, who is winning.',
    '- over_runs: { "over": integer 1-20, "innings": 1 | 2 | "current" } — runs/wickets in a specific over.',
    '- top_scorer: { "scope": 1 | 2 | "cycle" } — leading run scorer.',
    '- top_bowler: { "scope": 1 | 2 | "cycle" } — leading wicket-taker / best bowler.',
    '- boundaries: { "kind": "fours" | "sixes" | "all", "scope": 1 | 2 | "cycle" } — count of fours/sixes.',
    '- last_wicket: { "innings": 1 | 2 | "current" } — most recent wicket.',
    '- last_cycle_result: {} — result of the most recently completed T20 cycle.',
    '- player_runs: { "player": exact roster name, "scope": 1 | 2 | "cycle" } — runs scored by a named player.',
    '- player_wickets: { "player": exact roster name, "scope": 1 | 2 | "cycle" } — wickets taken by a named player.',
    'Parameter rules: "current" innings means the innings in progress now. scope "cycle" means the whole current T20 cycle (both innings); 1 or 2 means that innings only.',
    'If the question is a prediction, about another match or a player outside the roster, asks for a statistic not listed above (such as powerplay, partnerships, dot balls, or boundaries in a specific over), or is not about this match, reply {"queryType": "unsupported"}.',
    `Roster: ${playerNames.join(', ')}.`,
  ].join('\n');
}

/**
 * Ask the LLM to pick a query type + constrained params. Only JSON validated by
 * `classifierResponseSchema` is accepted; everything else is reported as unsupported/error so
 * the caller can fall back to the deterministic parser or refuse.
 */
export async function classifyQuestion(ai: AiClient, question: string): Promise<ClassificationOutcome> {
  let raw: string;
  try {
    raw = await ai.complete({
      system: buildClassifierPrompt(),
      user: question,
      maxTokens: 160,
      temperature: 0,
      json: true,
    });
  } catch (error) {
    if (error instanceof AiCircuitOpenError) return { status: 'error', reason: 'AI circuit open' };
    return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripJsonFence(raw));
  } catch {
    return { status: 'error', reason: 'classifier returned invalid JSON' };
  }
  const parsed = classifierResponseSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { status: 'error', reason: 'classifier output failed schema validation' };
  }
  if (parsed.data.queryType === 'unsupported') return { status: 'unsupported' };
  return { status: 'query', query: parsed.data };
}
