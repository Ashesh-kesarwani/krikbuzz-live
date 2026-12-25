import { ASK_MAX_LENGTH, ASK_MIN_LENGTH, type AskResponse } from '@krikbuzz/shared';
import { z } from 'zod';
import { allowedNamesFrom, collectNumbers, guardAiPhrasing } from '../ai/guards';
import type { AiClient } from '../ai/provider';
import { resolveAskQuery } from './facts';
import { classifyQuestion, isClearlyUnsupported, parseAskQuestion, type AskQuery } from './queries';

export const askRequestSchema = z.object({
  question: z
    .string()
    .trim()
    .min(ASK_MIN_LENGTH, `Question must be at least ${ASK_MIN_LENGTH} characters`)
    .max(ASK_MAX_LENGTH, `Question must be at most ${ASK_MAX_LENGTH} characters`),
});

export const ASK_PHRASING_SYSTEM_PROMPT = [
  'You rephrase a verified T20 cricket answer for a fan.',
  'Use ONLY the numbers, names and facts in the JSON. Never add a number, player, team, statistic, prediction or opinion that is not in the JSON.',
  'Answer the user question directly in one or two short sentences of plain text.',
  'No markdown, no emojis, no line breaks. Preserve every number exactly as given.',
].join(' ');

export const ASK_UNSUPPORTED_ANSWER =
  'I can only answer questions about this live match from ball-by-ball data: score, over runs, top scorers and bowlers, boundaries, wickets, player stats and the last result. Predictions, other matches and off-topic questions are not supported.';

export const ASK_UNSUPPORTED_PROOF_SUMMARY =
  'No supported query matched this question, so no match data was used.';

export interface AskServiceDeps {
  ai: AiClient;
  logger?: (message: string) => void;
}

/** Refusal shape: HTTP 200, supported=false, queryType "unsupported", empty proof balls. */
export function unsupportedAskResponse(): AskResponse {
  return {
    answer: ASK_UNSUPPORTED_ANSWER,
    queryType: 'unsupported',
    supported: false,
    source: 'rules',
    proof: { summary: ASK_UNSUPPORTED_PROOF_SUMMARY, balls: [] },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Answer one Ask question.
 *
 * Pipeline (numbers never come from the LLM):
 *   1. deterministic pre-check refuses predictions / off-topic / prompt-injection questions,
 *   2. optional LLM classifier picks a Zod-validated query type + constrained params,
 *   3. deterministic parser is the fallback whenever the classifier is unavailable, errors,
 *      returns invalid output, or says unsupported,
 *   4. fixed parameterized SQL computes the facts + deterministic answer + proof balls,
 *   5. for classifier-selected queries with data, the LLM may rephrase the deterministic answer
 *      subject to the numeric/name guard; any failure falls back to the deterministic text.
 */
export async function answerAskQuestion(
  matchId: string,
  question: string,
  deps: AskServiceDeps,
): Promise<AskResponse> {
  const logger = deps.logger ?? ((message: string) => console.warn(message));

  if (isClearlyUnsupported(question)) return unsupportedAskResponse();

  let query: AskQuery | null = null;
  let fromClassifier = false;

  if (deps.ai.available) {
    const classified = await classifyQuestion(deps.ai, question);
    if (classified.status === 'query') {
      query = classified.query;
      fromClassifier = true;
    } else if (classified.status === 'error') {
      logger(`[ask] AI classifier unavailable (${classified.reason}); using deterministic parser`);
    }
  }

  if (!query) {
    query = parseAskQuestion(question);
    if (!query) return unsupportedAskResponse();
    fromClassifier = false;
  }

  const resolution = await resolveAskQuery(matchId, query);

  // The deterministic answer is already grounded in SQL; use it directly for rule-parsed
  // questions and whenever there is no data for an AI rephrase to work with.
  if (!fromClassifier || !resolution.hasData) {
    return {
      answer: resolution.answer,
      queryType: query.queryType,
      supported: true,
      source: fromClassifier ? 'template' : 'rules',
      proof: resolution.proof,
    };
  }

  try {
    const raw = await deps.ai.complete({
      system: ASK_PHRASING_SYSTEM_PROMPT,
      user: JSON.stringify({
        question,
        verifiedAnswer: resolution.answer,
        facts: resolution.facts,
      }),
      maxTokens: 140,
      temperature: 0.2,
    });

    const grounding = { facts: resolution.facts, verifiedAnswer: resolution.answer, proof: resolution.proof };
    const allowedNumbers = collectNumbers(grounding);
    const allowedNames = allowedNamesFrom(grounding);
    const guarded = guardAiPhrasing(raw, { allowedNumbers, allowedNames });

    if (guarded.ok) {
      return {
        answer: guarded.value,
        queryType: query.queryType,
        supported: true,
        source: 'ai',
        proof: resolution.proof,
      };
    }
    logger(`[ask] AI phrasing rejected (${guarded.reason}); using deterministic answer`);
  } catch (error) {
    logger(`[ask] AI phrasing failed (${errorMessage(error)}); using deterministic answer`);
  }

  return {
    answer: resolution.answer,
    queryType: query.queryType,
    supported: true,
    source: 'template',
    proof: resolution.proof,
  };
}
