import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_MATCH_ID, T20_OVERS, TEAMS } from '@krikbuzz/shared';
import { env } from '../../src/config/env';
import { runMigrations } from '../../src/db/migrate';
import { closePools, getPool } from '../../src/db/pool';
import { seedDatabase, type SeedResult } from '../../src/db/seed';
import { resetDatabase, ensureMigrated } from '../helpers/db';

describe('database setup', () => {
  let seeded: SeedResult;

  beforeAll(async () => {
    await ensureMigrated();
  });

  beforeEach(async () => {
    await resetDatabase();
    seeded = await seedDatabase();
  });

  afterAll(async () => {
    await closePools();
  });

  it('migrations are idempotent once applied', async () => {
    const result = await runMigrations();
    expect(result.applied).toEqual([]);
    expect(result.skipped).toContain('001_init.sql');
  });

  it('creates the expected tables', async () => {
    const rows = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = rows.rows.map((row) => row.table_name);
    for (const table of [
      'users',
      'matches',
      'cycles',
      'innings',
      'match_runtime',
      'balls',
      'predictions',
      'chat_messages',
      'innings_summaries',
      'push_subscriptions',
      'schema_migrations',
    ]) {
      expect(names).toContain(table);
    }
  });

  it('seeds an admin, a fan, and the live demo match with a T20 runtime', async () => {
    const users = await getPool().query<{
      id: string;
      email: string;
      name: string;
      role: string;
      password_hash: string;
    }>('SELECT id, email, name, role, password_hash FROM users ORDER BY role DESC');
    expect(users.rows).toHaveLength(2);

    const admin = users.rows.find((user) => user.role === 'admin')!;
    const fan = users.rows.find((user) => user.role === 'fan')!;
    expect(admin.email).toBe(env.SEED_ADMIN_EMAIL);
    expect(fan.email).toBe(env.SEED_FAN_EMAIL);
    expect(await bcrypt.compare(env.SEED_ADMIN_PASSWORD, admin.password_hash)).toBe(true);
    expect(await bcrypt.compare(env.SEED_FAN_PASSWORD, fan.password_hash)).toBe(true);
    // Plain-text passwords must never be stored.
    expect(admin.password_hash).not.toContain(env.SEED_ADMIN_PASSWORD);

    const match = await getPool().query('SELECT * FROM matches WHERE id = $1', [DEMO_MATCH_ID]);
    expect(match.rows[0]).toMatchObject({ id: 'demo', overs_per_innings: T20_OVERS });

    const runtime = await getPool().query('SELECT * FROM match_runtime WHERE match_id = $1', [DEMO_MATCH_ID]);
    expect(runtime.rows[0]).toMatchObject({ current_cycle_id: seeded.cycleId, last_seq: 0 });

    const cycle = await getPool().query('SELECT * FROM cycles WHERE id = $1', [seeded.cycleId]);
    expect(cycle.rows[0]).toMatchObject({ match_id: 'demo', number: 1, status: 'live', batting_first: 'mum' });

    const innings = await getPool().query('SELECT * FROM innings WHERE cycle_id = $1', [seeded.cycleId]);
    expect(innings.rows).toHaveLength(1);
    expect(innings.rows[0]).toMatchObject({
      innings: 1,
      batting_team: 'mum',
      bowling_team: 'che',
      runs: 0,
      wickets: 0,
      legal_balls: 0,
      status: 'live',
      current_bowler: TEAMS.che.bowlers[0],
    });
  });

  it('is idempotent: reseeding never duplicates users, cycles or resets seq', async () => {
    await getPool().query('UPDATE match_runtime SET last_seq = 7 WHERE match_id = $1', [DEMO_MATCH_ID]);
    const second = await seedDatabase();
    expect(second.admin.id).toBe(seeded.admin.id);
    expect(second.fan.id).toBe(seeded.fan.id);
    expect(second.cycleId).toBe(seeded.cycleId);
    expect(second.cycleNumber).toBe(1);
    expect(second.cycleCreated).toBe(false);

    const counts = await getPool().query<{ users: number; cycles: number; innings: number; last_seq: number }>(
      `SELECT
         (SELECT count(*) FROM users) AS users,
         (SELECT count(*) FROM cycles) AS cycles,
         (SELECT count(*) FROM innings) AS innings,
         (SELECT last_seq FROM match_runtime WHERE match_id = $1) AS last_seq`,
      [DEMO_MATCH_ID],
    );
    expect(counts.rows[0]).toEqual({ users: 2, cycles: 1, innings: 1, last_seq: 7 });
  });

  it('enforces one live cycle per match at the database level', async () => {
    await expect(
      getPool().query(
        `INSERT INTO cycles (match_id, number, status, batting_first) VALUES ($1, 2, 'live', 'che')`,
        [DEMO_MATCH_ID],
      ),
    ).rejects.toThrow(/cycles_one_live_per_match|duplicate key/);
  });

  it('enforces one prediction per user per over in the database', async () => {
    const insert = () =>
      getPool().query(
        `INSERT INTO predictions (user_id, match_id, cycle_id, innings, over_no, bucket)
         VALUES ($1, $2, $3, 1, 1, '0-5')`,
        [seeded.fan.id, DEMO_MATCH_ID, seeded.cycleId],
      );
    await insert();
    await expect(insert()).rejects.toThrow(/duplicate key/);
  });
});
