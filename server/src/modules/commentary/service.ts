import type { Ball } from '@krikbuzz/shared';
import { getPool } from '../../db/pool';
import type { EventBus } from '../../realtime/bus';
import { guardAiCommentary } from '../ai/guards';
import { AiCircuitOpenError, type AiClient } from '../ai/provider';

/**
 * Async AI commentary upgrade for one delivery.
 *
 * Every ball is stored and broadcast immediately with its deterministic template line, so the
 * live feed never waits on an LLM. When AI is available this runs afterwards: generate one line
 * from the ball's own data, run it through the commentary guard, update the stored row (only if
 * it still holds template text) and broadcast a `commentary` event so clients can replace the
 * line in place. Any failure leaves the template untouched.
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

export interface CommentaryUpgradeDeps {
  bus: EventBus;
  ai: AiClient;
  logger?: (message: string) => void;
}

/**
 * Try to upgrade one ball's stored commentary from template to AI.
 * Returns true when an AI line passed the guard, was stored and was broadcast.
 */
export async function upgradeBallCommentary(deps: CommentaryUpgradeDeps, ball: Ball): Promise<boolean> {
  if (!deps.ai.available) return false;
  const logger = deps.logger ?? ((message: string) => console.warn(message));

  let raw: string;
  try {
    raw = await deps.ai.complete({ ...buildCommentaryPrompt(ball), maxTokens: 80, temperature: 0.7 });
  } catch (error) {
    if (!(error instanceof AiCircuitOpenError)) {
      logger(`[ai] commentary generation failed for seq ${ball.seq}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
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
    return false;
  }

  // Only upgrade while the row still holds the template line: guards against two instances
  // (e.g. admin /simulate racing the ticker) publishing two different AI lines for one ball.
  const updated = await getPool().query(
    `UPDATE balls
        SET commentary = $3, commentary_source = 'ai'
      WHERE match_id = $1 AND seq = $2 AND commentary_source = 'template'
      RETURNING seq`,
    [ball.matchId, ball.seq, guarded.value],
  );
  if (!updated.rowCount) return false;

  await deps.bus.publish({
    type: 'commentary',
    matchId: ball.matchId,
    seq: ball.seq,
    text: guarded.value,
    source: 'ai',
  });
  return true;
}
