import { Router } from 'express';
import { DEMO_MATCH_ID } from '@krikbuzz/shared';
import { badRequest } from '../../http/errors';
import { requireAuth } from '../../http/middleware/auth';
import { getFallbackBus, type EventBus } from '../../realtime/bus';
import { ModerationService } from './moderation';
import { chatMessageSchema, listChatMessages, sendChatMessage } from './service';

const invalidLimit = () =>
  badRequest('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', [
    { path: 'limit', message: 'limit must be an integer between 1 and 100' },
  ]);

function parseLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw invalidLimit();
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 100) throw invalidLimit();
  return numeric;
}

export interface ChatRouterOptions {
  bus?: EventBus;
  moderation?: ModerationService;
}

export function createChatRouter(options: ChatRouterOptions = {}): Router {
  const router = Router();
  const bus = options.bus ?? getFallbackBus();
  const moderation = options.moderation ?? new ModerationService();

  // Recent accepted messages for initial page load / reconnect.
  router.get('/:id/chat', async (req, res) => {
    const limit = parseLimit(req.query.limit);
    const messages = await listChatMessages(String(req.params.id), { limit });
    res.status(200).json({ messages });
  });

  // Contract: POST /api/matches/:id/chat {text} -> 201 {message}, broadcast over WS.
  router.post('/:id/chat', requireAuth, async (req, res) => {
    const input = chatMessageSchema.parse(req.body);
    const user = req.user!;
    const matchId = String(req.params.id ?? DEMO_MATCH_ID);
    const message = await sendChatMessage(matchId, { id: user.id, name: user.name }, input.text, {
      moderation,
    });

    // The message is already committed; a fan-out failure must never turn it into an error.
    try {
      await bus.publish({ type: 'chat', matchId, message });
    } catch (error) {
      console.error('[chat] failed to publish message:', error instanceof Error ? error.message : error);
    }
    res.status(201).json({ message });
  });

  return router;
}
