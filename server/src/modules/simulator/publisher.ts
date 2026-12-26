import type { EventBus } from '../../realtime/bus';
import { getDefaultAiClient, type AiClient } from '../ai/provider';
import { upgradeBallCommentary } from '../commentary/service';
import { getLeaderboard } from '../predictions/service';
import { getDefaultPushService, type PushNotifier } from '../push/service';
import { ensureTemplateSummary, upgradeSummaryWithAi } from '../summaries/service';
import type { ProduceBallResult } from './engine';

export interface PublishOptions {
  /** AI client for optional background upgrades. Defaults to the env-configured client. */
  ai?: AiClient;
  /** Web Push notifier. Defaults to the env-configured VAPID service (no-op without keys). */
  push?: PushNotifier | null;
  logger?: (message: string) => void;
}

export interface PublishOutcome {
  /**
   * Background AI work started for this delivery (commentary upgrade, innings-summary upgrade).
   * It never rejects; production ignores it, tests can await it to assert upgrades deterministically.
   */
  pending: Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Publish a produced ball and all events that follow from it, in order:
 *   1. `ball` (live) — always first so scores update before anything derived from them,
 *   2. `predictions_settled` and refreshed `leaderboard` events when an over settled picks,
 *   3. `summary` (template, stored immediately) when the delivery ended an innings,
 *   4. in the background, never blocking the feed: AI commentary upgrade -> `commentary`,
 *      an AI innings-summary upgrade -> `summary`, and a Web Push notification when a wicket falls.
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

  await bus.publish({
    type: 'ball',
    matchId,
    ball: result.ball,
    state: result.state,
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

    const currentCycleId = result.state.cycleId;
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
      if (ai.available) {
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

  if (ai.available) {
    tasks.push(
      upgradeBallCommentary({ bus, ai, logger }, result.ball)
        .then(() => undefined)
        .catch((error) => logger(`[commentary] AI upgrade failed: ${errorMessage(error)}`)),
    );
  }

  if (push && push.enabled && result.ball.wicket) {
    tasks.push(
      push
        .notifyWicket({ matchId, ball: result.ball, state: result.state })
        .then(() => undefined)
        .catch((error) => logger(`[push] wicket notification failed: ${errorMessage(error)}`)),
    );
  }

  const pending = Promise.allSettled(tasks).then(() => undefined);
  return { pending };
}
