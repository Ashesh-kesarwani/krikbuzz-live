import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runMigrations } from './migrate';
import { seedDatabase, type SeedResult } from './seed';
import { closePools } from './pool';

/** Run migrations and seed in one go — used for first-time setup and CI. */
export async function setupDatabase(): Promise<SeedResult & { migrationsApplied: string[] }> {
  const migrations = await runMigrations();
  const seed = await seedDatabase();
  return { ...seed, migrationsApplied: migrations.applied };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  setupDatabase()
    .then((result) => {
      console.log(
        `[setup] migrations applied: ${result.migrationsApplied.join(', ') || 'none'}; demo cycle ${result.cycleNumber} ready`,
      );
    })
    .catch((error: unknown) => {
      console.error('[setup] failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePools();
    });
}
