import type { NextFunction, Request, Response } from 'express';
import { forbidden, unauthorized } from '../../http/errors';
import { getUserFromToken } from '../../modules/auth/service';

function bearerToken(req: Request): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

/** Require a valid JWT and attach the fresh user row to req.user. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = bearerToken(req);
  if (!token) {
    next(unauthorized('Missing bearer token'));
    return;
  }
  try {
    req.user = await getUserFromToken(token);
    next();
  } catch (error) {
    next(error);
  }
}

/** Must be used after requireAuth. Fan role gets 403. */
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(unauthorized());
    return;
  }
  if (req.user.role !== 'admin') {
    next(forbidden('Admin access required'));
    return;
  }
  next();
}

/** Parse an optional bearer token without failing public routes. */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = bearerToken(req);
  if (!token) {
    next();
    return;
  }
  try {
    req.user = await getUserFromToken(token);
  } catch {
    // Ignore invalid tokens on public routes.
  }
  next();
}
