import { createServer } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { closePools } from './db/pool';

const app = createApp();
const server = createServer(app);

server.listen(env.PORT, '0.0.0.0', () => {
  console.log(`[server] Krikbuzz Live API listening on :${env.PORT} (${env.NODE_ENV})`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, shutting down`);
  server.close(() => {
    void closePools().finally(() => process.exit(0));
  });
  // Force exit if connections refuse to close.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
