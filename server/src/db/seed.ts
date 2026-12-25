import bcrypt from 'bcrypt';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_MATCH_VENUE, type Role } from '@krikbuzz/shared';
import { env } from '../config/env';
import { closePools, withTransaction } from './pool';
import { ensureMatchRuntime } from '../modules/simulator/cycles';

export interface SeedResult {
  admin: { id: string; email: string };
  fan: { id: string; email: string };
  matchId: string;
  cycleId: number;
  cycleNumber: number;
  cycleCreated: boolean;
}

async function upsertUser(
  client: import('pg').PoolClient,
  input: { email: string; name: string; password: string; role: Role },
): Promise<{ id: string; email: string }> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_ROUNDS);
  const result = await client.query<{ id: string; email: string }>(
    `INSERT INTO users (email, name, password_hash, role)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email)
     DO UPDATE SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role
     RETURNING id, email`,
    [email, input.name.trim(), passwordHash, input.role],
  );
  return result.rows[0]!;
}

/**
 * Idempotently seed the two accounts and the always-live demo match.
 * Never resets seq, cycles, balls or user-created data.
 */
export async function seedDatabase(): Promise<SeedResult> {
  return withTransaction(async (client) => {
    const admin = await upsertUser(client, {
      email: env.SEED_ADMIN_EMAIL,
      name: env.SEED_ADMIN_NAME,
      password: env.SEED_ADMIN_PASSWORD,
      role: 'admin',
    });
    const fan = await upsertUser(client, {
      email: env.SEED_FAN_EMAIL,
      name: env.SEED_FAN_NAME,
      password: env.SEED_FAN_PASSWORD,
      role: 'fan',
    });

    await client.query(
      `INSERT INTO matches (id, title, venue, overs_per_innings)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id)
       DO UPDATE SET title = EXCLUDED.title, venue = EXCLUDED.venue, overs_per_innings = EXCLUDED.overs_per_innings`,
      [DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_MATCH_VENUE, env.DEMO_OVERS],
    );

    const runtime = await ensureMatchRuntime(client, DEMO_MATCH_ID);

    return {
      admin,
      fan,
      matchId: DEMO_MATCH_ID,
      cycleId: runtime.cycleId,
      cycleNumber: runtime.cycleNumber,
      cycleCreated: runtime.created,
    };
  });
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  seedDatabase()
    .then((result) => {
      console.log(
        `[seed] accounts ready (${result.admin.email}, ${result.fan.email}); match "${result.matchId}" at cycle ${result.cycleNumber} (${result.cycleCreated ? 'created' : 'existing'})`,
      );
    })
    .catch((error: unknown) => {
      console.error('[seed] failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePools();
    });
}
