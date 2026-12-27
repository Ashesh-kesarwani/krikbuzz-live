import { Router } from 'express';
import { badRequest } from '../../http/errors';
import { requireAdmin, requireAuth } from '../../http/middleware/auth';
import type { EventBus } from '../../realtime/bus';
import { getFallbackBus } from '../../realtime/bus';
import type { AiClient } from '../ai/provider';
import type { PushNotifier } from '../push/service';
import { produceNextBall } from '../simulator/engine';
import { publishBallResult } from '../simulator/publisher';
import { listBallsSince } from './balls';
import { ensureMatchExists, getMatchListItem, listMatches } from './state';

function parseSince(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw badRequest('VALIDATION_ERROR', 'since must be a non-negative integer', [
      { path: 'since', message: 'since must be a non-negative integer' },
    ]);
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw badRequest('VALIDATION_ERROR', 'since is too large', [{ path: 'since', message: 'since is too large' }]);
  }
  return numeric;
}

export function createMatchesRouter(
  bus: EventBus = getFallbackBus(),
  ai?: AiClient,
  push?: PushNotifier,
  viewers?: () => number,
): Router {
  const router = Router();

  // Returns { matches: [...] } — one entry for the always-live demo match.
  router.get('/', async (_req, res) => {
    const matches = await listMatches();
    res.status(200).json({ matches });
  });

  router.get('/:id', async (req, res) => {
    const match = await getMatchListItem(String(req.params.id));
    res.status(200).json({ match });
  });

  // Contract: GET /api/matches/:id/balls?since=<seq> -> {"balls":[...]}
  router.get('/:id/balls', async (req, res) => {
    const matchId = String(req.params.id);
    const since = parseSince(req.query.since);
    await ensureMatchExists(matchId);
    const balls = await listBallsSince(matchId, since);
    res.status(200).json({ balls });
  });

  // Admin-only manual delivery. Uses the exact same locking path as the ticker.
  router.post('/:id/simulate', requireAuth, requireAdmin, async (req, res) => {
    const result = await produceNextBall(String(req.params.id));
    await publishBallResult(bus, result, { ai, push, viewers });
    res.status(201).json(result);
  });

  return router;
}
