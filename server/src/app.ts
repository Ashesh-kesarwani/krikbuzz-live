import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { allowedWebOrigins, env } from './config/env';
import { errorHandler, notFoundHandler } from './http/errors';
import type { AiClient } from './modules/ai/provider';
import { createAskRouter } from './modules/ask/routes';
import { authRouter } from './modules/auth/routes';
import { createChatRouter } from './modules/chat/routes';
import type { ModerationService } from './modules/chat/moderation';
import { createMatchesRouter } from './modules/matches/routes';
import { createPredictionsRouter } from './modules/predictions/routes';
import { createPushRouter } from './modules/push/routes';
import type { PushNotifier } from './modules/push/service';
import { getFallbackBus, type EventBus } from './realtime/bus';

export interface AppDependencies {
  bus?: EventBus;
  moderation?: ModerationService;
  /** AI client used for Ask (classifier + phrasing) and admin /simulate upgrades. Defaults to env config. */
  ai?: AiClient;
  /** Web Push notifier (tests). Defaults to env VAPID config; disabled without keys. */
  push?: PushNotifier;
  /** Override the public Ask per-IP rate limit (tests). */
  askRateLimit?: { max: number; windowMs: number };
  askLogger?: (message: string) => void;
  now?: () => number;
}

export function createApp(deps: AppDependencies = {}): Express {
  const app = express();
  const bus = deps.bus ?? getFallbackBus();
  app.disable('x-powered-by');
  // Trust the first proxy hop (Fly Proxy / local reverse proxy) for req.ip.
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        // Non-browser clients (curl, tests, load generator) send no Origin header.
        if (!origin) return callback(null, true);
        const allowed = allowedWebOrigins();
        return callback(null, allowed.includes('*') || allowed.includes(origin));
      },
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86_400,
    }),
  );
  app.use(express.json({ limit: '16kb' }));

  // Contract: exact response body {"status":"ok"}.
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/matches', createMatchesRouter(bus, deps.ai, deps.push));
  app.use('/api/matches', createPredictionsRouter());
  app.use('/api/matches', createChatRouter({ bus, moderation: deps.moderation }));
  app.use(
    '/api/matches',
    createAskRouter({
      ai: deps.ai,
      rateLimit: deps.askRateLimit,
      logger: deps.askLogger,
      now: deps.now,
    }),
  );
  app.use('/api/push', createPushRouter({ push: deps.push }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
