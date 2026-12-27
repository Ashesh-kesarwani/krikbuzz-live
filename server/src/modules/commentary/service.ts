import type { Ball } from '@krikbuzz/shared';
import { env } from '../../config/env';
import { getPool } from '../../db/pool';
import type { EventBus } from '../../realtime/bus';
import { guardAiCommentary } from '../ai/guards';
import { AiCircuitOpenError, type AiClient } from '../ai/provider';

/**
 * AI commentary generation for one delivery.
 *
 * Live publishing calls generateGuardedBallCommentary before broadcasting a ball while at least
 * one fan is connected (LLM text on the ball itself), and falls back to the deterministic
 * template line when no fans are connected, the provider fails/times out, or the guard rejects
 * the output. The explicit upgrade helper below generates, stores and broadcasts a separate
 * `commentary` event for callers that still want the template-first upgrade flow.
 */

export const COMMENTARY_SYSTEM_PROMPT = [
  'You are a live T20 cricket commentator.',
  'Write ONE short, vivid commentary line for the single delivery described in the JSON.',
  'Use only the facts in the JSON: batter, bowler, runs, extras, wicket and over.',
  'Never invent fielders, other players, team names, scores, statistics or context.',
  'Mention the batter and bowler names exactly as given.',
  'If wicket is true, describe the dismissal using wicketType.',
  'Plain text only: no quotes, no emojis, no markdown, no line breaks, maximum 140 characters.',
].join(' ');

export interface CommentaryPrompt {
  system: string;
  user: string;
}

/** Ball-data-only prompt payload: no score, no teams, no history, nothing outside the delivery. */
export function buildCommentaryPrompt(ball: Ball): CommentaryPrompt {
  return {
    system: COMMENTARY_SYSTEM_PROMPT,
    user: JSON.stringify({
      innings: ball.innings,
      over: ball.over,
      ballInOver: ball.ballInOver,
      legal: ball.legal,
      batter: ball.batter,
      bowler: ball.bowler,
      runsBat: ball.runsBat,
      extraRuns: ball.extraRuns,
      totalRuns: ball.totalRuns,
      extraType: ball.extraType,
      wicket: ball.wicket,
      wicketType: ball.wicketType,
      dismissedBatter: ball.dismissedBatter,
    }),
  };
}

export interface CommentaryGenerationDeps {
  ai: AiClient;
  logger?: (message: string) => void;
  /** Per-call timeout cap; defaults to BALL_AI_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * Generate one guarded, ball-data-only commentary line with the LLM.
 * Returns null (keeping the deterministic template) when the provider is unavailable,
 * fails/times out, or produces text that does not pass the commentary guard.
 */
export async function generateGuardedBallCommentary(
  deps: CommentaryGenerationDeps,
  ball: Ball,
): Promise<string | null> {
  if (!deps.ai.available) return null;
  const logger = deps.logger ?? ((message: string) => console.warn(message));

  let raw: string;
  try {
    raw = await deps.ai.complete({
      ...buildCommentaryPrompt(ball),
      maxTokens: 80,
      temperature: 0.7,
      timeoutMs: deps.timeoutMs ?? env.BALL_AI_TIMEOUT_MS,
    });
  } catch (error) {
    if (!(error instanceof AiCircuitOpenError)) {
      logger(`[ai] commentary generation failed for seq ${ball.seq}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  const guarded = guardAiCommentary(raw, {
    batter: ball.batter,
    bowler: ball.bowler,
    nonStriker: ball.nonStriker,
    dismissedBatter: ball.dismissedBatter,
    runsBat: ball.runsBat,
    extraRuns: ball.extraRuns,
    totalRuns: ball.totalRuns,
    extraType: ball.extraType,
    wicket: ball.wicket,
    wicketType: ball.wicketType,
    over: ball.over,
    ballInOver: ball.ballInOver,
  });
  if (!guarded.ok) {
    logger(`[ai] commentary rejected for seq ${ball.seq} (${guarded.reason}); keeping template line`);
    return null;
  }
  return guarded.value;
}

/**
 * Store a guarded AI line only while the ball row still holds template text.
 * Guards against two instances (e.g. admin /simulate racing the ticker) overwriting each other.
 */
export async function storeBallCommentary(ball: Ball, text: string): Promise<boolean> {
  const updated = await getPool().query(
    `UPDATE balls
        SET commentary = $3, commentary_source = 'ai'
      WHERE match_id = $1 AND seq = $2 AND commentary_source = 'template'
      RETURNING seq`,
    [ball.matchId, ball.seq, text],
  );
  return (updated.rowCount ?? 0) > 0;
}

export interface CommentaryUpgradeDeps extends CommentaryGenerationDeps {
  bus: EventBus;
}

/**
 * Background-style upgrade helper: generate + guard an AI line, store it if still template,
 * and broadcast a `commentary` event. Live publishing now calls generateGuardedBallCommentary
 * before broadcasting the ball (while fans are connected); this helper stays available for
 * explicit callers/tests and is idempotent per ball.
 */
export async function upgradeBallCommentary(deps: CommentaryUpgradeDeps, ball: Ball): Promise<boolean> {
  const text = await generateGuardedBallCommentary(deps, ball);
  if (!text) return false;
  if (!(await storeBallCommentary(ball, text))) return false;

  await deps.bus.publish({
    type: 'commentary',
    matchId: ball.matchId,
    seq: ball.seq,
    text,
    source: 'ai',
  });
  return true;
}
