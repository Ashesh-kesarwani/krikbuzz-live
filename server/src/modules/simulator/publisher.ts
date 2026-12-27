import type { Ball, MatchState } from '@krikbuzz/shared';
import type { EventBus } from '../../realtime/bus';
import { getDefaultAiClient, type AiClient } from '../ai/provider';
import { generateGuardedBallCommentary, storeBallCommentary } from '../commentary/service';
import { getLeaderboard } from '../predictions/service';
import { getDefaultPushService, type PushNotifier } from '../push/service';
import { ensureTemplateSummary, upgradeSummaryWithAi } from '../summaries/service';
import type { ProduceBallResult } from './engine';

export interface PublishOptions {
  /** AI client for viewer-aware commentary and summary upgrades. Defaults to env config. */
  ai?: AiClient;
  /** Web Push notifier. Defaults to the env-configured VAPID service (no-op without keys). */
  push?: PushNotifier | null;
  /**
   * Connected fans at publish time (number or getter, e.g. hub.connectedFans).
   * When > 0, every ball gets a guarded LLM commentary line before broadcast; when 0,
   * no LLM call is made and the deterministic template is used.
   */
  viewers?: number | (() => number);
  logger?: (message: string) => void;
}

export interface PublishOutcome {
  /**
   * Background work started for this delivery (innings-summary AI upgrade, wicket Web Push).
   * It never rejects; production ignores it, tests can await it to assert upgrades deterministically.
   */
  pending: Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withUpgradedBall(state: MatchState, ball: Ball): MatchState {
  const swap = (candidate: Ball): Ball => (candidate.seq === ball.seq ? ball : candidate);
  return {
    ...state,
    lastBall: state.lastBall ? swap(state.lastBall) : state.lastBall,
    thisOver: state.thisOver.map(swap),
  };
}

function resolveViewers(viewers: PublishOptions['viewers']): number {
  if (typeof viewers === 'function') return viewers();
  return viewers ?? 0;
}

/**
 * Publish a produced ball and all events that follow from it, in order:
 *   1. `ball` (live) — with LLM commentary when at least one fan is connected and a provider
 *      succeeds, otherwise the stored deterministic template line. It is always first so
 *      scores update before anything derived from them.
 *   2. `predictions_settled` and refreshed `leaderboard` events when an over settled picks.
 *   3. `summary` (template, stored immediately) when the delivery ended an innings.
 *   4. In the background, never blocking the feed: an AI innings-summary upgrade (only while
 *      fans are watching) -> `summary`, and a Web Push notification when a wicket falls.
 */
export async function publishBallResult(
  bus: EventBus,
  result: ProduceBallResult,
  options: PublishOptions = {},
): Promise<PublishOutcome> {
  const ai = options.ai ?? getDefaultAiClient();
  const push = options.push === undefined ? getDefaultPushService() : options.push;
  const logger = options.logger ?? ((message: string) => console.warn(message));
  const matchId = result.state.matchId;
  const watching = resolveViewers(options.viewers) > 0;

  let ball = result.ball;
  let state = result.state;
  if (watching && ai.available && ball.commentarySource === 'template') {
    const aiLine = await generateGuardedBallCommentary({ ai, logger }, ball);
    if (aiLine) {
      try {
        if (await storeBallCommentary(ball, aiLine)) {
          ball = { ...ball, commentary: aiLine, commentarySource: 'ai' };
          state = withUpgradedBall(state, ball);
        }
      } catch (error) {
        logger(`[commentary] could not store AI line for seq ${ball.seq}: ${errorMessage(error)}`);
      }
    }
  }

  await bus.publish({
    type: 'ball',
    matchId,
    ball,
    state,
    publishedAt: Date.now(),
  });

  const settlement = result.settlement;
  if (settlement && settlement.settled > 0) {
    const reason = {
      innings: settlement.innings,
      over: settlement.over,
      runs: settlement.runs,
      bucket: settlement.bucket,
      settled: settlement.settled,
    };

    await bus.publish({
      type: 'predictions_settled',
      matchId,
      cycleId: settlement.cycleId,
      innings: settlement.innings,
      over: settlement.over,
      runs: settlement.runs,
      bucket: settlement.bucket,
      settled: settlement.settled,
    });

    const currentCycleId = state.cycleId;
    const [allTime, currentCycle] = await Promise.all([
      getLeaderboard(matchId, 'all'),
      getLeaderboard(matchId, 'cycle', currentCycleId),
    ]);

    await bus.publish({
      type: 'leaderboard',
      matchId,
      scope: 'all',
      cycleId: currentCycleId,
      leaderboard: allTime,
      reason,
    });
    await bus.publish({
      type: 'leaderboard',
      matchId,
      scope: 'cycle',
      cycleId: currentCycleId,
      leaderboard: currentCycle,
      reason,
    });
  }

  const tasks: Promise<void>[] = [];

  if (result.inningsEnded) {
    const info = result.inningsEnded;
    try {
      const { summary, facts, created } = await ensureTemplateSummary(matchId, info);
      if (created) await bus.publish({ type: 'summary', matchId, summary });
      if (watching && ai.available) {
        tasks.push(
          upgradeSummaryWithAi({ bus, ai, logger }, matchId, info, facts)
            .then(() => undefined)
            .catch((error) => logger(`[summary] AI upgrade failed: ${errorMessage(error)}`)),
        );
      }
    } catch (error) {
      // The ball is already committed and broadcast; a summary failure must never break the feed.
      logger(`[summary] template summary failed: ${errorMessage(error)}`);
    }
  }

  if (push && push.enabled && ball.wicket) {
    tasks.push(
      push
        .notifyWicket({ matchId, ball, state })
        .then(() => undefined)
        .catch((error) => logger(`[push] wicket notification failed: ${errorMessage(error)}`)),
    );
  }

  const pending = Promise.allSettled(tasks).then(() => undefined);
  return { pending };
}
