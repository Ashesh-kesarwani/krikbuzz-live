// Environment for the server test suite. Set BEFORE any src module is imported.
process.env.NODE_ENV = 'test';
process.env.PORT = '4100';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://krikbuzz:krikbuzz@127.0.0.1:5433/krikbuzz_test';
process.env.DATABASE_URL_DIRECT = process.env.DATABASE_URL;
process.env.DB_POOL_MAX = '5';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380';
process.env.JWT_SECRET = 'test-only-jwt-secret-that-is-long-enough-1234567890';
process.env.JWT_EXPIRES_IN = '7d';
process.env.BCRYPT_ROUNDS = '4';
process.env.WEB_ORIGIN = 'http://localhost:5173,http://127.0.0.1:5173';
process.env.SEED_ADMIN_EMAIL = 'admin@krikbuzz.test';
process.env.SEED_ADMIN_PASSWORD = 'admin-test-password';
process.env.SEED_ADMIN_NAME = 'Test Admin';
process.env.SEED_FAN_EMAIL = 'fan@krikbuzz.test';
process.env.SEED_FAN_PASSWORD = 'fan-test-password';
process.env.SEED_FAN_NAME = 'Test Fan';
process.env.DEMO_OVERS = '20';
process.env.DEMO_BALL_INTERVAL_MS = '2500';
process.env.SIMULATOR_ENABLED = 'false';
process.env.AI_PROVIDER = 'none';
process.env.GROQ_API_KEY = '';
process.env.GEMINI_API_KEY = '';
