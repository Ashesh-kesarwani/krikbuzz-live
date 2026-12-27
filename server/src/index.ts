import { createServer } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { closePools, withTransaction } from './db/pool';
import { ensureMatchRuntime } from './modules/simulator/cycles';
import { Simulator } from './modules/simulator/scheduler';
import { createEventBus } from './realtime/bus';
import { RealtimeHub } from './realtime/hub';

async function main(): Promise<void> {
  const bus = createEventBus({ redisUrl: env.REDIS_URL, channel: env.REDIS_CHANNEL });
  await bus.start();

  const hub = new RealtimeHub({ bus, intervalMs: env.DEMO_BALL_INTERVAL_MS });
  const app = createApp({ bus, viewers: () => hub.connectedFans });
  const server = createServer(app);
  hub.attach(server);

  // Make sure the demo match has a runtime (idempotent; never resets seq). The match/users
  // themselves are created by db:setup (migrate + seed).
  try {
    await withTransaction((client) => ensureMatchRuntime(client));
  } catch (error) {
    console.error(
      `[server] demo runtime not ready — run "npm run db:setup" first (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const simulator = new Simulator({
    bus,
    intervalMs: env.DEMO_BALL_INTERVAL_MS,
    viewers: () => hub?.connectedFans ?? 0,
  });
  await simulator.start();

  server.listen(env.PORT, '0.0.0.0', () => {
    console.log(
      `[server] Krikbuzz Live API on :${env.PORT} (${env.NODE_ENV}, bus=${bus.kind}, simulator=${env.SIMULATOR_ENABLED ? 'on' : 'off'})`,
    );
  });

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await simulator.stop().catch(() => undefined);
    await hub.stop().catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await bus.stop().catch(() => undefined);
    await closePools();
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error('[server] fatal startup error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
