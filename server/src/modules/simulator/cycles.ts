import type pg from 'pg';
import {
  BALLS_PER_OVER,
  DEMO_MATCH_ID,
  MAX_BALLS_PER_BOWLER,
  T20_OVERS,
  TEAMS,
  battingFirstTeam,
  bowlingTeamFor,
  type TeamId,
} from '@krikbuzz/shared';

const runtimeLockKey = (matchId: string) => `krikbuzz:runtime:${matchId}`;

export interface CycleStart {
  cycleId: number;
  cycleNumber: number;
  firstInningsId: number;
  battingTeam: TeamId;
  bowlingTeam: TeamId;
}

/**
 * Create a new cycle and its first innings.
 * Caller must already hold the match_runtime row lock (and must have completed any
 * previous live cycle first, because only one live cycle per match is allowed).
 */
export async function createCycleWithFirstInnings(
  client: pg.PoolClient,
  matchId: string,
  cycleNumber: number,
): Promise<CycleStart> {
  const matchResult = await client.query<{ overs_per_innings: number }>(
    'SELECT overs_per_innings FROM matches WHERE id = $1',
    [matchId],
  );
  const match = matchResult.rows[0];
  if (!match) throw new Error(`Match ${matchId} is not seeded`);

  const battingTeam = battingFirstTeam(cycleNumber);
  const bowlingTeam = bowlingTeamFor(battingTeam);
  const bowler = TEAMS[bowlingTeam].bowlers[0];
  if (!bowler) throw new Error(`No bowler configured for ${bowlingTeam}`);

  const cycleResult = await client.query<{ id: number }>(
    `INSERT INTO cycles (match_id, number, status, batting_first)
     VALUES ($1, $2, 'live', $3)
     RETURNING id`,
    [matchId, cycleNumber, battingTeam],
  );
  const cycleId = cycleResult.rows[0]!.id;

  // T20 format is fixed at 20 overs; guard so a misconfigured match cannot create an invalid innings.
  if (match.overs_per_innings !== T20_OVERS) {
    if (match.overs_per_innings < 1 || match.overs_per_innings > T20_OVERS) {
      throw new Error(`Invalid overs_per_innings ${match.overs_per_innings}`);
    }
  }

  const inningsResult = await client.query<{ id: number }>(
    `INSERT INTO innings (match_id, cycle_id, innings, batting_team, bowling_team, current_bowler)
     VALUES ($1, $2, 1, $3, $4, $5)
     RETURNING id`,
    [matchId, cycleId, battingTeam, bowlingTeam, bowler],
  );

  return {
    cycleId,
    cycleNumber,
    firstInningsId: inningsResult.rows[0]!.id,
    battingTeam,
    bowlingTeam,
  };
}

/**
 * Make sure the demo match has a runtime row, a live cycle and innings 1.
 * Safe to call from every instance on boot: an advisory transaction lock serializes it,
 * and existing runtime state is never reset.
 */
export async function ensureMatchRuntime(
  client: pg.PoolClient,
  matchId: string = DEMO_MATCH_ID,
): Promise<CycleStart & { created: boolean }> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [runtimeLockKey(matchId)]);

  const runtime = await client.query<{ current_cycle_id: number }>(
    'SELECT current_cycle_id FROM match_runtime WHERE match_id = $1',
    [matchId],
  );
  const existingRuntime = runtime.rows[0];

  // If a live cycle already exists, adopt it rather than creating a duplicate.
  const liveCycle = await client.query<{
    id: number;
    number: number;
    batting_first: TeamId;
    innings_id: number | null;
    batting_team: TeamId | null;
    bowling_team: TeamId | null;
  }>(
    `SELECT c.id, c.number, c.batting_first,
            i.id AS innings_id, i.batting_team, i.bowling_team
       FROM cycles c
       LEFT JOIN innings i ON i.cycle_id = c.id AND i.innings = 1
      WHERE c.match_id = $1 AND c.status = 'live'`,
    [matchId],
  );
  const live = liveCycle.rows[0];

  if (live && live.innings_id !== null) {
    if (!existingRuntime) {
      await client.query(
        `INSERT INTO match_runtime (match_id, current_cycle_id)
         VALUES ($1, $2)
         ON CONFLICT (match_id) DO NOTHING`,
        [matchId, live.id],
      );
    }
    const bob = live.batting_team ?? live.batting_first;
    return {
      cycleId: live.id,
      cycleNumber: live.number,
      firstInningsId: live.innings_id,
      battingTeam: bob,
      bowlingTeam: live.bowling_team ?? bowlingTeamFor(bob),
      created: false,
    };
  }

  if (existingRuntime) {
    // Runtime points at a cycle that is not live — repair by opening the next cycle.
    const current = await client.query<{ number: number }>('SELECT number FROM cycles WHERE id = $1', [
      existingRuntime.current_cycle_id,
    ]);
    if (!current.rows[0]) throw new Error('match_runtime points at a missing cycle');
    const nextNumber = current.rows[0].number + 1;
    const created = await createCycleWithFirstInnings(client, matchId, nextNumber);
    await client.query('UPDATE match_runtime SET current_cycle_id = $2, updated_at = now() WHERE match_id = $1', [
      matchId,
      created.cycleId,
    ]);
    return { ...created, created: true };
  }

  // No runtime and no live cycle: first ever boot for this match.
  const maxNumber = await client.query<{ max: number }>(
    'SELECT COALESCE(MAX(number), 0) AS max FROM cycles WHERE match_id = $1',
    [matchId],
  );
  const nextNumber = (maxNumber.rows[0]?.max ?? 0) + 1;
  const created = await createCycleWithFirstInnings(client, matchId, nextNumber);
  await client.query('INSERT INTO match_runtime (match_id, current_cycle_id) VALUES ($1, $2)', [
    matchId,
    created.cycleId,
  ]);
  return { ...created, created: true };
}

/** Max legal balls a bowler may bowl in an innings (4 overs in T20). */
export const MAX_LEGAL_BALLS_PER_BOWLER = MAX_BALLS_PER_BOWLER * BALLS_PER_OVER;
