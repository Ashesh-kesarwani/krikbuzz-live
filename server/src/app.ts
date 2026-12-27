import cors from 'cors';
import express, { type Express } from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  /** Connected fans getter for viewer-aware AI on admin /simulate. */
  viewers?: () => number;
  /** Built web directory to serve for single-service deployments (defaults to web/dist when present). */
  webDistDir?: string;
}

function resolveWebDistDir(explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  else if (env.WEB_DIST_DIR) candidates.push(env.WEB_DIST_DIR);
  else {
    // Works from both server/src (dev) and server/dist (bundle): <repo>/web/dist.
    candidates.push(fileURLToPath(new URL('../../web/dist', import.meta.url)));
    candidates.push(path.resolve(process.cwd(), 'web/dist'));
    candidates.push(path.resolve(process.cwd(), '../web/dist'));
  }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (existsSync(path.join(resolved, 'index.html'))) return resolved;
  }
  return null;
}

export function createApp(deps: AppDependencies = {}): Express {
  const app = express();
  const bus = deps.bus ?? getFallbackBus();
  app.disable('x-powered-by');
  // Trust the first proxy hop (Fly Proxy / Render / local reverse proxy) for req.ip.
  app.set('trust proxy', 1);

  app.use(
    helmet({
      // The built SPA uses one tiny inline theme bootstrap script and Google Fonts; everything
      // else (scripts, API, WebSocket, icons) is same-origin.
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          workerSrc: ["'self'", 'blob:'],
          manifestSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );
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
  app.use('/api/matches', createMatchesRouter(bus, deps.ai, deps.push, deps.viewers));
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

  // Single-service deployment (Render free): serve the built React SPA from the same origin.
  // API routes above always win; unknown /api paths still fall through to the JSON 404 handler.
  const webDistDir = resolveWebDistDir(deps.webDistDir);
  if (webDistDir) {
    app.use(
      express.static(webDistDir, {
        index: false,
        fallthrough: true,
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    // SPA history fallback for extension-less GET/HEAD navigations (never /api or /ws).
    app.get(/^\/(?!api(?:\/|$)|ws(?:\/|$)).*/, (req, res, next) => {
      if (path.extname(req.path)) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
