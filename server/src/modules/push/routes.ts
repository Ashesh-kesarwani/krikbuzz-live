import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../../db/pool';
import { AppError } from '../../http/errors';
import { requireAuth } from '../../http/middleware/auth';
import { getDefaultPushService, type PushNotifier } from './service';

const subscriptionSchema = z.object({
  subscription: z.object({
    endpoint: z
      .string()
      .url()
      .max(2048)
      .refine((value) => value.startsWith('https://'), 'endpoint must be an https URL'),
    keys: z.object({
      p256dh: z.string().min(16).max(512),
      auth: z.string().min(8).max(512),
    }),
  }),
  userAgent: z.string().max(512).optional(),
});

const unsubscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
});

function assertEnabled(push: PushNotifier): void {
  if (!push.enabled) {
    throw new AppError(503, 'PUSH_NOT_CONFIGURED', 'Web Push is not configured on this server (set VAPID keys)');
  }
}

export interface PushRouterOptions {
  push?: PushNotifier;
}

/** Web Push subscription endpoints: /api/push/key, /api/push/subscribe. */
export function createPushRouter(options: PushRouterOptions = {}): Router {
  const router = Router();
  const push = options.push ?? getDefaultPushService();

  // Public VAPID key the browser needs before calling pushManager.subscribe().
  router.get('/key', (_req, res) => {
    res.status(200).json({ enabled: push.enabled, publicKey: push.enabled ? push.publicKey : null });
  });

  router.post('/subscribe', requireAuth, async (req, res) => {
    assertEnabled(push);
    if (!req.user) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    const input = subscriptionSchema.parse(req.body);
    const { endpoint, keys } = input.subscription;
    const userAgent = input.userAgent ?? req.header('user-agent') ?? null;
    const result = await getPool().query<{ id: number }>(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             p256dh = EXCLUDED.p256dh,
             auth = EXCLUDED.auth,
             user_agent = EXCLUDED.user_agent,
             updated_at = now()
       RETURNING id`,
      [req.user.id, endpoint, keys.p256dh, keys.auth, userAgent],
    );
    res.status(201).json({ subscribed: true, id: result.rows[0]?.id ?? null, endpoint });
  });

  router.delete('/subscribe', requireAuth, async (req, res) => {
    if (!req.user) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    const input = unsubscribeSchema.parse(req.body);
    const result = await getPool().query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [req.user.id, input.endpoint],
    );
    res.status(200).json({ unsubscribed: (result.rowCount ?? 0) > 0 });
  });

  return router;
}
