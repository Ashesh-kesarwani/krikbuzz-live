import dotenv from 'dotenv';
import { z } from 'zod';

// In tests the environment is set by tests/setup.ts before any module loads.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config();
}

const boolFromString = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    // Optional empty env vars (common on hosting dashboards) are treated as unset.
    DATABASE_URL_DIRECT: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().min(1).optional(),
    ),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),

    REDIS_URL: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().min(1).optional(),
    ),
    REDIS_CHANNEL: z.string().min(1).default('krikbuzz:events'),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_EXPIRES_IN: z.string().min(2).default('7d'),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
    WEB_ORIGIN: z.string().default('http://localhost:5173'),
    /** Optional built web directory (defaults to <repo>/web/dist in production). */
    WEB_DIST_DIR: z.string().default(''),

    SEED_ADMIN_EMAIL: z.string().email().default('admin@krikbuzz.local'),
    SEED_ADMIN_PASSWORD: z.string().min(8).default('admin-local-dev-pass'),
    SEED_ADMIN_NAME: z.string().min(1).default('Krikbuzz Admin'),
    SEED_FAN_EMAIL: z.string().email().default('fan@krikbuzz.local'),
    SEED_FAN_PASSWORD: z.string().min(8).default('fan-local-dev-pass'),
    SEED_FAN_NAME: z.string().min(1).default('Demo Fan'),

    DEMO_OVERS: z.coerce.number().int().min(1).max(20).default(20),
    DEMO_BALL_INTERVAL_MS: z.coerce.number().int().min(2500).max(3000).default(2500),
    SIMULATOR_ENABLED: boolFromString.default(true),

    // Completed cycles older than this (and beyond the newest N completed cycles) are pruned.
    // The live/current cycle is never touched; seq keeps increasing across cycles.
    CYCLE_RETENTION_HOURS: z.coerce.number().min(0.01).max(720).default(24),
    CYCLE_RETENTION_KEEP: z.coerce.number().int().min(1).max(100).default(3),
    CYCLE_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(600_000),

    AI_PROVIDER: z.enum(['auto', 'groq', 'gemini', 'none']).default('auto'),
    GROQ_API_KEY: z.string().default(''),
    GROQ_MODEL: z.string().default('openai/gpt-oss-20b'),
    GEMINI_API_KEY: z.string().default(''),
    GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
    AI_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(6000),
    /** Total budget for one live ball's commentary (shared across Groq -> Gemini fallback attempts). */
    BALL_AI_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(2000),
    AI_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
    AI_COOLDOWN_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),

    ASK_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1000).default(30),
    ASK_RATE_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),

    VAPID_PUBLIC_KEY: z.string().default(''),
    VAPID_PRIVATE_KEY: z.string().default(''),
    VAPID_SUBJECT: z.string().default('mailto:admin@krikbuzz.local'),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    const placeholders = ['replace-with', 'change-me', 'changeme'];
    if (placeholders.some((token) => value.JWT_SECRET.toLowerCase().includes(token))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['JWT_SECRET'], message: 'JWT_SECRET still has a placeholder value' });
    }
    if (value.SEED_ADMIN_PASSWORD.toLowerCase().includes('replace-with') || value.SEED_FAN_PASSWORD.toLowerCase().includes('replace-with')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SEED_ADMIN_PASSWORD'], message: 'Seed passwords must be set in production' });
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

function loadEnv(): AppEnv {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export const env = loadEnv();

export function allowedWebOrigins(): string[] {
  const origins = env.WEB_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  // On Render the public URL is injected automatically; accepting same-origin WS upgrades
  // from it keeps the single-service deployment working even if WEB_ORIGIN was not updated.
  const renderUrl = process.env.RENDER_EXTERNAL_URL?.trim();
  if (renderUrl && !origins.includes(renderUrl)) origins.push(renderUrl);
  return origins;
}
