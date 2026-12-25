import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { allowedWebOrigins } from './config/env';
import { errorHandler, notFoundHandler } from './http/errors';
import { authRouter } from './modules/auth/routes';

export function createApp(): Express {
  const app = express();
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

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
