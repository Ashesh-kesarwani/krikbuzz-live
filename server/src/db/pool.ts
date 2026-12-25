import pg from 'pg';
import { env } from '../config/env';

// Postgres BIGINT values in this app (seq, ids, counts) always fit safely in JS numbers.
// Registering the parser once keeps API responses numeric instead of stringly typed.
pg.types.setTypeParser(20, (value: string) => Number(value));
pg.types.setTypeParser(1700, (value: string) => Number(value));

function createPool(connectionString: string, max: number): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: false,
  });
  pool.on('error', (error) => {
    // Idle client failures (network blips, Neon restarts) must not crash the process.
    console.error('[db] idle client error:', error.message);
  });
  return pool;
}

let appPool: pg.Pool | null = null;
let directPool: pg.Pool | null = null;

/** Pooled connection for normal API traffic (Neon pooler endpoint in production). */
export function getPool(): pg.Pool {
  if (!appPool) appPool = createPool(env.DATABASE_URL, env.DB_POOL_MAX);
  return appPool;
}

/** Direct connection for migrations and session advisory locks (must not use a pooler). */
export function getDirectPool(): pg.Pool {
  if (!directPool) directPool = createPool(env.DATABASE_URL_DIRECT ?? env.DATABASE_URL, 2);
  return directPool;
}

export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export interface TxOptions {
  pool?: pg.Pool;
  isolation?: 'read committed' | 'repeatable read' | 'serializable';
}

/** Run a function inside a transaction, always releasing the client. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>, options: TxOptions = {}): Promise<T> {
  const pool = options.pool ?? getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (options.isolation) {
      // SET TRANSACTION must run before the first query of the transaction.
      await client.query(`SET TRANSACTION ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback failure; the original error is more useful.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closePools(): Promise<void> {
  const pools = [appPool, directPool].filter((pool): pool is pg.Pool => pool !== null);
  appPool = null;
  directPool = null;
  await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)));
}
