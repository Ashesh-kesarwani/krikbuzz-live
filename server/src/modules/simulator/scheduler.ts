import type pg from 'pg';
import { DEMO_MATCH_ID } from '@krikbuzz/shared';
import { env } from '../../config/env';
import { getDirectPool } from '../../db/pool';
import { AppError } from '../../http/errors';
import type { EventBus } from '../../realtime/bus';
import type { AiClient } from '../ai/provider';
import { produceNextBall, type ProduceBallResult } from './engine';
import { publishBallResult } from './publisher';
import { cleanupOldCycles } from './retention';

export interface SimulatorLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface SimulatorOptions {
  bus: EventBus;
  matchId?: string;
  /** Cadence between balls. Production default comes from DEMO_BALL_INTERVAL_MS (2500 ms). */
  intervalMs?: number;
  /** When false, no election/ticker runs; admin /simulate still works. */
  enabled?: boolean;
  /** Poll interval for standby instances trying to acquire leadership. */
  leaderRetryMs?: number;
  /** Dedicated pool used ONLY for the session advisory lock connection. */
  directPool?: pg.Pool;
  logger?: SimulatorLogger;
  /** AI client passed to the publisher (defaults to env config). */
  ai?: AiClient;
  /** Connected fans getter (e.g. () => hub.connectedFans); >0 enables LLM commentary per ball. */
  viewers?: number | (() => number);
  /** How often the simulator leader prunes very old completed cycles (defaults to env). */
  cleanupIntervalMs?: number;
  /** Override for tests that want to observe results without a bus. */
  onProduced?: (result: ProduceBallResult) => Promise<void> | void;
}

const defaultLogger: SimulatorLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

/**
 * Runs the always-live demo ticker.
 *
 * Leadership: a Postgres SESSION advisory lock on a dedicated direct connection ensures exactly
 * one instance produces balls. Standbys poll every leaderRetryMs (250 ms default); if the leader
 * dies, Postgres drops its connection and releases the lock, so a standby takes over quickly.
 * Cadence: after acquiring leadership the next tick is aligned to the last ball's created_at,
 * so failover continues the 2.5 s rhythm instead of adding a fresh full interval.
 */
export class Simulator {
  readonly matchId: string;
  readonly intervalMs: number;
  private readonly bus: EventBus;
  private readonly enabled: boolean;
  private readonly leaderRetryMs: number;
  private readonly directPool: pg.Pool;
  private readonly logger: SimulatorLogger;
  private readonly ai?: AiClient;
  private readonly viewers?: number | (() => number);
  private readonly cleanupIntervalMs: number;
  private readonly onProduced?: (result: ProduceBallResult) => Promise<void> | void;
  private readonly lockKey: string;

  private started = false;
  private stopped = false;
  private leader = false;
  private electing = false;
  private leaderClient: pg.PoolClient | null = null;
  private leaderPid: number | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private electionTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private nextTickAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(options: SimulatorOptions) {
    this.bus = options.bus;
    this.matchId = options.matchId ?? DEMO_MATCH_ID;
    this.intervalMs = options.intervalMs ?? env.DEMO_BALL_INTERVAL_MS;
    this.enabled = options.enabled ?? env.SIMULATOR_ENABLED;
    this.leaderRetryMs = options.leaderRetryMs ?? 250;
    this.directPool = options.directPool ?? getDirectPool();
    this.logger = options.logger ?? defaultLogger;
    this.ai = options.ai;
    this.viewers = options.viewers;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? env.CYCLE_CLEANUP_INTERVAL_MS;
    this.onProduced = options.onProduced;
    this.lockKey = `krikbuzz:simulator:${this.matchId}`;
  }

  get isLeader(): boolean {
    return this.leader;
  }

  /** Backend PID of the session holding the advisory lock (useful for stats and failover tests). */
  get leaderConnectionPid(): number | null {
    return this.leaderPid;
  }

  async start(): Promise<void> {
    if (!this.enabled || this.started) return;
    this.started = true;
    this.stopped = false;
    await this.tryBecomeLeader();
    this.electionTimer = setInterval(() => {
      if (!this.stopped && !this.leader) void this.tryBecomeLeader();
    }, this.leaderRetryMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.electionTimer) clearInterval(this.electionTimer);
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.electionTimer = null;
    this.tickTimer = null;
    this.cleanupTimer = null;
    const inFlight = this.inFlight;
    if (this.leaderClient) {
      await this.releaseLeader(this.leaderClient);
    }
    if (inFlight) await inFlight.catch(() => undefined);
  }

  private async releaseLeader(client: pg.PoolClient): Promise<void> {
    if (this.leaderClient === client) {
      this.leaderClient = null;
      this.leaderPid = null;
    }
    this.leader = false;
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [this.lockKey]);
      client.release();
    } catch {
      try {
        client.release(true);
      } catch {
        // connection already gone
      }
    }
  }

  private async tryBecomeLeader(): Promise<void> {
    if (this.leader || this.electing || this.stopped) return;
    this.electing = true;
    let client: pg.PoolClient | null = null;
    try {
      client = await this.directPool.connect();
      const result = await client.query<{ acquired: boolean; pid: number }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired, pg_backend_pid() AS pid',
        [this.lockKey],
      );
      const row = result.rows[0];
      if (!row?.acquired) {
        client.release();
        return;
      }
      if (this.stopped) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [this.lockKey]).catch(() => undefined);
        client.release();
        return;
      }
      const heldClient = client;
      this.leaderClient = heldClient;
      this.leaderPid = row.pid;
      this.leader = true;
      this.logger.info(`[simulator] instance ${this.bus.instanceId.slice(0, 8)} acquired leadership for ${this.matchId}`);

      // Only the simulator leader prunes very old completed cycles, so two instances never duplicate work.
      this.startRetention();

      // If this connection drops, Postgres releases the session lock; step down and re-enter standby.
      heldClient.on('error', (error) => {
        if (this.leaderClient !== heldClient) return;
        this.logger.error(`[simulator] leader connection error: ${error.message}`);
        this.handleLeaderConnectionLost(heldClient);
      });
      heldClient.on('end', () => {
        if (this.leaderClient !== heldClient) return;
        this.logger.error('[simulator] leader connection ended unexpectedly');
        this.handleLeaderConnectionLost(heldClient);
      });

      await this.scheduleFromCadence(heldClient);
    } catch (error) {
      if (client) {
        if (this.leaderClient === client) {
          this.handleLeaderConnectionLost(client);
        } else {
          try {
            client.release(true);
          } catch {
            // ignore
          }
        }
      }
      if (!this.stopped) {
        this.logger.error(`[simulator] leadership attempt failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.electing = false;
    }
  }

  private handleLeaderConnectionLost(client: pg.PoolClient): void {
    if (this.leaderClient !== client) return;
    this.leaderClient = null;
    this.leaderPid = null;
    this.leader = false;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = null;
    try {
      client.release(true);
    } catch {
      // already released
    }
    this.logger.warn('[simulator] leadership lost; returning to standby');
  }

  /** Align the next tick with the last stored ball so failover keeps the 2.5 s cadence. */
  private async scheduleFromCadence(client: pg.PoolClient): Promise<void> {
    const result = await client.query<{ last_at: Date | null }>(
      'SELECT MAX(created_at) AS last_at FROM balls WHERE match_id = $1',
      [this.matchId],
    );
    if (!this.leader || this.leaderClient !== client || this.stopped) return;
    const now = Date.now();
    const lastAt = result.rows[0]?.last_at;
    let nextAt = now;
    if (lastAt) {
      const planned = lastAt.getTime() + this.intervalMs;
      if (planned > now) nextAt = planned;
    }
    this.nextTickAt = nextAt;
    this.armTimer(Math.max(0, nextAt - now));
  }

  private armTimer(delayMs: number): void {
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      const run = this.runTick();
      this.inFlight = run;
      void run.finally(() => {
        if (this.inFlight === run) this.inFlight = null;
      });
    }, Math.max(0, delayMs));
  }

  private async runTick(): Promise<void> {
    if (!this.leader || this.stopped) return;
    const scheduledAt = this.nextTickAt;
    let result: ProduceBallResult;
    try {
      result = await produceNextBall(this.matchId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[simulator] tick failed: ${message}`);
      if (this.leader && !this.stopped) {
        const isPermanent = error instanceof AppError && error.status >= 400 && error.status < 500;
        const delay = isPermanent ? this.intervalMs : 250;
        this.nextTickAt = Date.now() + delay;
        this.armTimer(delay);
      }
      return;
    }

    try {
      if (this.onProduced) await this.onProduced(result);
      else
        await publishBallResult(this.bus, result, {
          ai: this.ai,
          viewers: this.viewers,
          logger: (message) => this.logger.warn(message),
        });
    } catch (error) {
      // The ball is already committed; never roll back or re-produce because publishing failed.
      this.logger.error(`[simulator] publish failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!this.leader || this.stopped) return;
    const now = Date.now();
    let nextAt = scheduledAt + this.intervalMs;
    // If a slow tick made us miss the next slot, wait 250 ms instead of firing a burst.
    if (nextAt <= now) nextAt = now + 250;
    this.nextTickAt = nextAt;
    this.armTimer(Math.max(0, nextAt - now));
  }

  // ---------------------------------------------------------------- old-cycle retention

  private startRetention(): void {
    if (this.stopped) return;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    void this.runRetention();
    this.cleanupTimer = setInterval(() => {
      if (this.leader && !this.stopped) void this.runRetention();
    }, this.cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  private async runRetention(): Promise<void> {
    try {
      const result = await cleanupOldCycles();
      if (result.deletedCycleIds.length > 0) {
        this.logger.info(
          `[retention] pruned ${result.deletedCycleIds.length} old cycle(s): ${result.deletedBalls} ball(s), ${result.deletedInnings} innings`,
        );
      }
    } catch (error) {
      this.logger.warn(`[retention] cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
