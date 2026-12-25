import { Router, type Request } from 'express';
import { env } from '../../config/env';
import { tooManyRequests } from '../../http/errors';
import { getDefaultAiClient, type AiClient } from '../ai/provider';
import { FixedWindowRateLimiter } from './rateLimit';
import { answerAskQuestion, askRequestSchema } from './service';

export interface AskRouterOptions {
  ai?: AiClient;
  logger?: (message: string) => void;
  /** Override per-IP rate limit (tests use a small limit / short window). */
  rateLimit?: { max: number; windowMs: number };
  now?: () => number;
}

function clientKey(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

export function createAskRouter(options: AskRouterOptions = {}): Router {
  const router = Router();
  const ai = options.ai ?? getDefaultAiClient();
  const limiter = new FixedWindowRateLimiter({
    max: options.rateLimit?.max ?? env.ASK_RATE_LIMIT_MAX,
    windowMs: options.rateLimit?.windowMs ?? env.ASK_RATE_WINDOW_MS,
    now: options.now,
  });

  // Contract: POST /api/matches/:id/ask {question} -> 200 AskResponse (public).
  router.post('/:id/ask', async (req, res) => {
    const decision = limiter.check(clientKey(req));
    if (!decision.allowed) {
      throw tooManyRequests(
        'Too many Ask requests from this address; please try again shortly',
        { retryAfter: decision.retryAfterSeconds },
        { 'Retry-After': String(decision.retryAfterSeconds) },
      );
    }

    const input = askRequestSchema.parse(req.body);
    const response = await answerAskQuestion(String(req.params.id), input.question, {
      ai,
      logger: options.logger,
    });
    res.status(200).json(response);
  });

  return router;
}
