import { Router } from 'express';
import { badRequest } from '../../http/errors';
import { requireAuth } from '../../http/middleware/auth';
import {
  createPrediction,
  createPredictionSchema,
  leaderboardFor,
  listMyPredictions,
  type CycleSelector,
} from './service';

const invalidCycle = () =>
  badRequest('VALIDATION_ERROR', 'cycle must be "current" or a positive integer', [
    { path: 'cycle', message: 'cycle must be "current" or a positive integer' },
  ]);

/** Parse ?cycle=current | <id>. Returns undefined when absent. */
function parseCycleSelector(raw: unknown): CycleSelector | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw invalidCycle();
  if (raw === 'current') return 'current';
  if (!/^\d+$/.test(raw)) throw invalidCycle();
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric) || numeric < 1) throw invalidCycle();
  return numeric;
}

export function createPredictionsRouter(): Router {
  const router = Router();

  // Contract: POST /api/matches/:id/predictions {innings, over, bucket}
  router.post('/:id/predictions', requireAuth, async (req, res) => {
    const input = createPredictionSchema.parse(req.body);
    const prediction = await createPrediction(String(req.params.id), req.user!.id, input);
    res.status(201).json({ prediction });
  });

  // The signed-in user's picks for the current cycle (or ?cycle=<id>) so the UI can show them.
  router.get('/:id/predictions/me', requireAuth, async (req, res) => {
    const selector = parseCycleSelector(req.query.cycle) ?? 'current';
    const result = await listMyPredictions(String(req.params.id), req.user!.id, selector);
    res.status(200).json(result);
  });

  // Contract: GET /api/matches/:id/leaderboard — cumulative by default, ?cycle=current for this cycle.
  router.get('/:id/leaderboard', async (req, res) => {
    const selector = parseCycleSelector(req.query.cycle);
    const result = await leaderboardFor(String(req.params.id), selector);
    res.status(200).json(result);
  });

  return router;
}
