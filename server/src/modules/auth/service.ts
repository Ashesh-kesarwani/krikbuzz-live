import bcrypt from 'bcrypt';
import jwt, { type JwtPayload, type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import type { PublicUser, Role } from '@krikbuzz/shared';
import { env } from '../../config/env';
import { getPool } from '../../db/pool';
import { conflict, unauthorized } from '../../http/errors';

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  created_at: Date;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
}

export const signupSchema = z.object({
  email: z
    .string()
    .trim()
    .email('Enter a valid email address')
    .max(254)
    .transform((value) => value.toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters').max(72, 'Password must be at most 72 characters'),
  name: z.string().trim().min(1, 'Name is required').max(60, 'Name must be at most 60 characters'),
});

export const loginSchema = z.object({
  email: z
    .string()
    .trim()
    .email('Enter a valid email address')
    .max(254)
    .transform((value) => value.toLowerCase()),
  password: z.string().min(1, 'Password is required').max(72),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export function toPublicUser(row: Pick<UserRow, 'id' | 'email' | 'name' | 'role'>): PublicUser {
  return { id: row.id, email: row.email, name: row.name, role: row.role };
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, env.BCRYPT_ROUNDS);
}

export function issueToken(user: Pick<PublicUser, 'id' | 'role'>): string {
  const options: SignOptions = {
    subject: user.id,
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
    algorithm: 'HS256',
  };
  return jwt.sign({ role: user.role }, env.JWT_SECRET, options);
}

export function verifyToken(token: string): JwtPayload {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new Error('Token has no subject');
    }
    return payload;
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

export async function signup(input: SignupInput): Promise<AuthResult> {
  const passwordHash = await hashPassword(input.password);
  try {
    const result = await getPool().query<UserRow>(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ($1, $2, $3, 'fan')
       RETURNING id, email, name, role, password_hash, created_at`,
      [input.email, input.name, passwordHash],
    );
    const row = result.rows[0]!;
    const user = toPublicUser(row);
    return { token: issueToken(user), user };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw error;
  }
}

// A valid bcrypt hash used to keep login timing similar when the email does not exist.
const DUMMY_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8u1RQ2Y1Ck1q6q9q0h3xXk1cQhY9IS';

export async function login(input: LoginInput): Promise<AuthResult> {
  const result = await getPool().query<UserRow>(
    `SELECT id, email, name, role, password_hash, created_at FROM users WHERE email = $1`,
    [input.email],
  );
  const row = result.rows[0];
  const passwordOk = await bcrypt.compare(input.password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !passwordOk) {
    throw unauthorized('Invalid email or password');
  }
  const user = toPublicUser(row);
  return { token: issueToken(user), user };
}

/** Resolve a bearer token to the *current* database user (role changes take effect, deleted users are rejected). */
export async function getUserFromToken(token: string): Promise<PublicUser> {
  const payload = verifyToken(token);
  const result = await getPool().query<UserRow>(
    `SELECT id, email, name, role, password_hash, created_at FROM users WHERE id = $1`,
    [payload.sub],
  );
  const row = result.rows[0];
  if (!row) throw unauthorized('Account no longer exists');
  return toPublicUser(row);
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505';
}
