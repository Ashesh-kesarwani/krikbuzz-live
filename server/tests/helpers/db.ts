import { runMigrations } from '../../src/db/migrate';
import { seedDatabase, type SeedResult } from '../../src/db/seed';
import { getPool } from '../../src/db/pool';

const TABLES = [
  'realtime_events',
  'push_subscriptions',
  'innings_summaries',
  'chat_messages',
  'predictions',
  'balls',
  'match_runtime',
  'innings',
  'cycles',
  'matches',
  'users',
] as const;

/** Wipe every table and restart identities. Tests use a dedicated krikbuzz_test database. */
export async function resetDatabase(): Promise<void> {
  await getPool().query(`TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

let migrated = false;

/** Ensure migrations are applied (once per test process). */
export async function ensureMigrated(): Promise<void> {
  if (migrated) return;
  await runMigrations();
  migrated = true;
}

/** Fresh database + seed for a test file. */
export async function resetAndSeed(): Promise<SeedResult> {
  await ensureMigrated();
  await resetDatabase();
  return seedDatabase();
}
