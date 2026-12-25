import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import type { WsServerEvent } from '@krikbuzz/shared';
import { createApp } from '../../src/app';
import type { EventBus } from '../../src/realtime/bus';
import { RealtimeHub, type RealtimeHubOptions } from '../../src/realtime/hub';

/** Test WebSocket client that records every parsed server message and close event. */
export class TestWsClient {
  readonly messages: WsServerEvent[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  private readonly waiters = new Set<() => void>();
  private closed: Promise<void>;

  constructor(readonly ws: WebSocket) {
    this.closed = new Promise<void>((resolve) => {
      ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: reason.toString() };
        resolve();
        this.notify();
      });
    });
    ws.on('message', (data: RawData) => {
      const text = typeof data === 'string' ? data : data.toString();
      try {
        this.messages.push(JSON.parse(text) as WsServerEvent);
      } catch {
        this.messages.push({ type: 'error', code: 'NON_JSON', message: text });
      }
      this.notify();
    });
    ws.on('error', () => {
      // Close/error details are asserted through closeInfo or unexpected-response in tests.
    });
  }

  private notify(): void {
    for (const waiter of Array.from(this.waiters)) waiter();
  }

  /** Resolve as soon as the accumulated messages satisfy the predicate. */
  waitFor(predicate: (messages: WsServerEvent[]) => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
    if (predicate(this.messages)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!predicate(this.messages)) return;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        const types = this.messages.map((message) => message.type).join(',');
        reject(new Error(`Timed out waiting for ${label}; received: [${types}]`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      this.waiters.add(check);
    });
  }

  /** Wait for N messages matching the predicate (used for ordered multi-message assertions). */
  async waitForCount(predicate: (message: WsServerEvent) => boolean, count: number, timeoutMs = 5000): Promise<void> {
    await this.waitFor((messages) => messages.filter(predicate).length >= count, timeoutMs, `${count} matching messages`);
  }

  async waitForClose(timeoutMs = 5000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return this.closeInfo;
    await Promise.race([
      this.closed,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket close')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return this.closeInfo!;
  }

  send(payload: unknown): void {
    this.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  sendBinary(payload: Buffer): void {
    this.ws.send(payload, { binary: true });
  }

  /** Gracefully close and wait until the socket is fully closed. */
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    try {
      this.ws.close(1000, 'test done');
    } catch {
      this.ws.terminate();
    }
    await this.waitForClose().catch(() => undefined);
  }
}

/**
 * Open a WebSocket and resolve once the handshake completes OR is rejected.
 * Rejections (403/404/503) resolve with responseStatus and a closed client placeholder.
 */
export function openWebSocket(url: string, options: ClientOptions = {}): Promise<TestWsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error(`Timed out opening ${url}`));
    }, 5000);
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(new TestWsClient(ws));
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.resume();
      ws.terminate();
      const error = new Error(`Upgrade rejected with ${res.statusCode}`) as Error & { statusCode?: number };
      error.statusCode = res.statusCode;
      reject(error);
    });
    ws.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

export interface TestRealtimeServer {
  wsUrl: string;
  httpUrl: string;
  hub: RealtimeHub;
  server: Server;
  close: () => Promise<void>;
}

/** Start an HTTP server with the real app + RealtimeHub attached on an ephemeral port. */
export async function startRealtimeServer(
  bus: EventBus,
  hubOptions: Partial<Omit<RealtimeHubOptions, 'bus'>> = {},
): Promise<TestRealtimeServer> {
  const app = createApp({ bus });
  const server = createServer(app);
  const hub = new RealtimeHub({
    bus,
    intervalMs: 2500,
    presenceHeartbeatMs: 100,
    presenceTtlMs: 1000,
    presenceDebounceMs: 10,
    ...hubOptions,
  });
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    httpUrl: `http://127.0.0.1:${port}`,
    hub,
    server,
    close: async () => {
      await hub.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Expect an upgrade rejection and return the HTTP status code. */
export async function expectUpgradeStatus(url: string, options: ClientOptions = {}): Promise<number> {
  try {
    const client = await openWebSocket(url, options);
    await client.close();
    throw new Error('Expected the WebSocket upgrade to be rejected');
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number') return status;
    throw error;
  }
}
