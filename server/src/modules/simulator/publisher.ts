import type { EventBus } from '../../realtime/bus';
import { getLeaderboard } from '../predictions/service';
import type { ProduceBallResult } from './engine';

/**
 * Publish a produced ball and, if any predictions were settled by it, the settlement and
 * refreshed leaderboards. The ball event is always published first so scores update first.
 */
export async function publishBallResult(bus: EventBus, result: ProduceBallResult): Promise<void> {
  const matchId = result.state.matchId;
  await bus.publish({
    type: 'ball',
    matchId,
    ball: result.ball,
    state: result.state,
    publishedAt: Date.now(),
  });

  const settlement = result.settlement;
  if (!settlement || settlement.settled <= 0) return;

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
