import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { DEMO_MATCH_ID, type WsServerEvent } from '@krikbuzz/shared';
import { env, allowedWebOrigins } from '../config/env';
import { getPool, withTransaction } from '../db/pool';
import { listBallsInRange } from '../modules/matches/balls';
import { getMatchSnapshot } from '../modules/matches/state';
import type { EventBus } from './bus';
import type { RealtimeEvent } from './events';
import { RealtimeSession } from './session';

export interface RealtimeHubOptions {
  bus: EventBus;
  intervalMs?: number;
  presenceHeartbeatMs?: number;
  presenceTtlMs?: number;
  presenceDebounceMs?: number;
  batchSize?: number;
  allowedOrigins?: string[];
  slowClientBytes?: number;
}

interface SessionEntry {
  ws: WebSocket;
  session: RealtimeSession;
  statsSubscribed: boolean;
  removed: boolean;
}

interface PeerPresence {
  connectedFans: number;
  seenAt: number;
}

const MATCH_ID_RE = /^[a-z0-9-]{1,64}$/;

/**
 * Owns the /ws endpoint for one API instance.
 * Sessions are registered before their replay starts; bus events are routed to them in order.
 * Presence heartbeats let two instances report one cluster-wide "connected fans" number.
 */
export class RealtimeHub {
  private readonly bus: EventBus;
  private readonly instanceId: string;
  private readonly intervalMs: number;
  private readonly presenceHeartbeatMs: number;
  private readonly presenceTtlMs: number;
  private readonly presenceDebounceMs: number;
  private readonly batchSize: number;
  private readonly allowedOrigins: string[];
  private readonly slowClientBytes: number;

  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private upgradeHandler: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | null = null;
  private unsubscribeBus: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private presenceTimer: NodeJS.Timeout | null = null;
  private readonly sessionsByMatch = new Map<string, Set<SessionEntry>>();
  private readonly lastSeqByMatch = new Map<string, number>();
  private readonly peers = new Map<string, PeerPresence>();
  private localConnections = 0;
  private stopped = false;

  constructor(options: RealtimeHubOptions) {
    this.bus = options.bus;
    this.instanceId = options.bus.instanceId;
    this.intervalMs = options.intervalMs ?? env.DEMO_BALL_INTERVAL_MS;
    this.presenceHeartbeatMs = options.presenceHeartbeatMs ?? 3000;
    this.presenceTtlMs = options.presenceTtlMs ?? 10_000;
    this.presenceDebounceMs = options.presenceDebounceMs ?? 40;
    this.batchSize = options.batchSize ?? 100;
    this.allowedOrigins = options.allowedOrigins ?? allowedWebOrigins();
    this.slowClientBytes = options.slowClientBytes ?? 1_000_000;
  }

  /** Start handling HTTP upgrades on /ws and subscribe to realtime events. */
  attach(server: Server): void {
    if (this.server) throw new Error('RealtimeHub is already attached');
    this.stopped = false;
    this.server = server;
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 });
    this.unsubscribeBus = this.bus.subscribe((event) => this.onBusEvent(event));
    this.upgradeHandler = (req, socket, head) => this.handleUpgrade(req, socket, head);
    server.on('upgrade', this.upgradeHandler);
    this.heartbeatTimer = setInterval(() => {
      this.prunePeers();
      void this.publishPresence();
      this.broadcastStats();
    }, this.presenceHeartbeatMs);
    this.heartbeatTimer.unref?.();
    void this.publishPresence();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.heartbeatTimer = null;
    this.presenceTimer = null;
    if (this.server && this.upgradeHandler) this.server.off('upgrade', this.upgradeHandler);
    this.upgradeHandler = null;

    // Tell peers this instance has no fans anymore, then unsubscribe.
    await this.bus.publish({ type: 'presence', instanceId: this.instanceId, connectedFans: 0, at: Date.now() }).catch(() => undefined);
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;

    for (const entries of this.sessionsByMatch.values()) {
      for (const entry of Array.from(entries)) {
        entry.session.close();
        try {
          entry.ws.close(1001, 'Server shutting down');
        } catch {
          entry.ws.terminate();
        }
      }
    }
    this.sessionsByMatch.clear();
    this.localConnections = 0;
    const wss = this.wss;
    this.wss = null;
    this.server = null;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }

  /** Number of WebSocket clients connected to this instance (any match). */
  get localClientCount(): number {
    return this.localConnections;
  }

  /** Cluster-wide connected fans: local sockets + fresh presence heartbeats from peer instances. */
  get connectedFans(): number {
    this.prunePeers();
    let total = this.localConnections;
    for (const peer of this.peers.values()) total += peer.connectedFans;
    return total;
  }

  getLastKnownSeq(matchId: string): number {
    return this.lastSeqByMatch.get(matchId) ?? 0;
  }

  // ---------------------------------------------------------------- upgrades & connections

  private isOriginAllowed(origin: string): boolean {
    return this.allowedOrigins.includes('*') || this.allowedOrigins.includes(origin);
  }

  private rejectUpgrade(socket: Duplex, status: string): void {
    try {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // ignore write errors on a dying socket
    }
    socket.destroy();
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      this.rejectUpgrade(socket, '400 Bad Request');
      return;
    }
    if (url.pathname !== '/ws') {
      this.rejectUpgrade(socket, '404 Not Found');
      return;
    }
    const origin = req.headers.origin;
    if (origin && !this.isOriginAllowed(origin)) {
      this.rejectUpgrade(socket, '403 Forbidden');
      return;
    }
    const wss = this.wss;
    if (!wss) {
      this.rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnection(ws, url);
      });
    } catch {
      socket.destroy();
    }
  }

  private sendErrorAndClose(ws: WebSocket, code: string, message: string): void {
    try {
      const payload: WsServerEvent = { type: 'error', code, message };
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore
    }
    try {
      ws.close(1008, message.slice(0, 120));
    } catch {
      ws.terminate();
    }
  }

  private onConnection(ws: WebSocket, url: URL): void {
    // matchId is required by the contract; defaulting to the demo match keeps manual probes friendly.
    const rawMatchId = url.searchParams.get('matchId');
    const matchId = rawMatchId === null || rawMatchId === '' ? DEMO_MATCH_ID : rawMatchId;
    if (!MATCH_ID_RE.test(matchId)) {
      this.sendErrorAndClose(ws, 'INVALID_QUERY', 'matchId is invalid');
      return;
    }

    const rawSince = url.searchParams.get('since');
    let since = 0;
    if (rawSince !== null && rawSince !== '') {
      if (!/^\d+$/.test(rawSince)) {
        this.sendErrorAndClose(ws, 'INVALID_QUERY', 'since must be a non-negative integer');
        return;
      }
      const parsed = Number(rawSince);
      if (!Number.isSafeInteger(parsed)) {
        this.sendErrorAndClose(ws, 'INVALID_QUERY', 'since is too large');
        return;
      }
      since = parsed;
    }

    const entry: SessionEntry = {
      ws,
      session: null as unknown as RealtimeSession,
      statsSubscribed: false,
      removed: false,
    };

    const session = new RealtimeSession({
      matchId,
      since,
      batchSize: this.batchSize,
      send: (event) => this.sendToSocket(entry, event),
      closeTransport: (code, reason) => {
        try {
          ws.close(code, reason.slice(0, 120));
        } catch {
          ws.terminate();
        }
      },
      fetchSnapshot: () =>
        withTransaction(async (client) => getMatchSnapshot(matchId, client), {
          pool: getPool(),
          isolation: 'repeatable read',
        }),
      fetchRange: (afterSeq, upToSeq, limit) => listBallsInRange(matchId, afterSeq, upToSeq, limit, getPool()),
      onSnapshot: (lastSeq) => {
        this.noteLastSeq(matchId, lastSeq);
        this.broadcastStats();
      },
      onClosed: () => this.removeSession(matchId, entry),
    });
    entry.session = session;

    // Register BEFORE start(): any event published from this moment is captured by the session.
    this.addSession(matchId, entry);
    this.localConnections += 1;
    this.schedulePresenceUpdate();
    this.broadcastStats();

    ws.on('message', (data: RawData, isBinary: boolean) => this.onClientMessage(entry, matchId, data, isBinary));
    ws.on('close', () => {
      session.close();
      this.removeSession(matchId, entry);
    });
    ws.on('error', () => {
      session.close();
      this.removeSession(matchId, entry);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    void session.start();
  }

  private addSession(matchId: string, entry: SessionEntry): void {
    let set = this.sessionsByMatch.get(matchId);
    if (!set) {
      set = new Set();
      this.sessionsByMatch.set(matchId, set);
    }
    set.add(entry);
  }

  private removeSession(matchId: string, entry: SessionEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    const set = this.sessionsByMatch.get(matchId);
    if (set) {
      set.delete(entry);
      if (set.size === 0) this.sessionsByMatch.delete(matchId);
    }
    this.localConnections = Math.max(0, this.localConnections - 1);
    this.schedulePresenceUpdate();
    this.broadcastStats();
  }

  private sendToSocket(entry: SessionEntry, event: WsServerEvent): void {
    const ws = entry.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > this.slowClientBytes) {
      // Slow consumer: disconnect it; the client reconnects with since=lastSeq and catches up.
      try {
        ws.close(1013, 'Slow client');
      } catch {
        ws.terminate();
      }
      return;
    }
    ws.send(JSON.stringify(event));
  }

  // ---------------------------------------------------------------- client -> server

  private onClientMessage(entry: SessionEntry, matchId: string, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.sendToSocket(entry, { type: 'error', code: 'BAD_MESSAGE', message: 'Text JSON messages only' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      this.sendToSocket(entry, { type: 'error', code: 'BAD_MESSAGE', message: 'Malformed JSON' });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') {
      this.sendToSocket(entry, { type: 'error', code: 'BAD_MESSAGE', message: 'Message needs a type' });
      return;
    }
    const message = parsed as { type: string; t?: unknown };
    switch (message.type) {
      case 'ping': {
        const t = typeof message.t === 'number' && Number.isFinite(message.t) ? message.t : 0;
        this.sendToSocket(entry, { type: 'pong', t, serverTime: Date.now() });
        break;
      }
      case 'subscribe_stats': {
        entry.statsSubscribed = true;
        this.sendStatsTo(entry, matchId);
        break;
      }
      case 'unsubscribe_stats': {
        entry.statsSubscribed = false;
        break;
      }
      default:
        this.sendToSocket(entry, { type: 'error', code: 'UNKNOWN_MESSAGE', message: 'Unsupported message type' });
    }
  }

  // ---------------------------------------------------------------- bus -> sessions

  private onBusEvent(event: RealtimeEvent): void {
    if (this.stopped) return;
    if (event.type === 'presence') {
      this.onPeerPresence(event);
      return;
    }
    if (event.type === 'ball') {
      this.noteLastSeq(event.matchId, event.ball.seq);
    }
    const entries = this.sessionsByMatch.get(event.matchId);
    if (entries) {
      for (const entry of Array.from(entries)) entry.session.handleEvent(event);
    }
    if (event.type === 'ball') {
      // Let session queues flush the ball before stats showing the new lastSeq arrive.
      queueMicrotask(() => this.broadcastStats());
    }
  }

  private noteLastSeq(matchId: string, seq: number): void {
    const current = this.lastSeqByMatch.get(matchId) ?? 0;
    if (seq > current) this.lastSeqByMatch.set(matchId, seq);
  }

  // ---------------------------------------------------------------- presence & stats

  private onPeerPresence(event: Extract<RealtimeEvent, { type: 'presence' }>): void {
    if (event.instanceId === this.instanceId) return;
    const previous = this.connectedFans;
    if (event.connectedFans <= 0) this.peers.delete(event.instanceId);
    else this.peers.set(event.instanceId, { connectedFans: event.connectedFans, seenAt: event.at });
    this.prunePeers();
    if (this.connectedFans !== previous) this.broadcastStats();
  }

  private prunePeers(): void {
    const now = Date.now();
    for (const [id, peer] of this.peers) {
      if (now - peer.seenAt > this.presenceTtlMs) this.peers.delete(id);
    }
  }

  private async publishPresence(): Promise<void> {
    if (this.stopped) return;
    await this.bus
      .publish({ type: 'presence', instanceId: this.instanceId, connectedFans: this.localConnections, at: Date.now() })
      .catch(() => undefined);
  }

  private schedulePresenceUpdate(): void {
    if (this.stopped) return;
    if (this.presenceTimer) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      void this.publishPresence();
    }, this.presenceDebounceMs);
    this.presenceTimer.unref?.();
  }

  private sendStatsTo(entry: SessionEntry, matchId: string): void {
    if (entry.ws.readyState !== WebSocket.OPEN) return;
    const event: WsServerEvent = {
      type: 'stats',
      connectedFans: this.connectedFans,
      lastSeq: this.getLastKnownSeq(matchId),
      intervalMs: this.intervalMs,
    };
    try {
      entry.ws.send(JSON.stringify(event));
    } catch {
      // socket is going away; close handler cleans up
    }
  }

  private broadcastStats(): void {
    if (this.stopped) return;
    for (const [matchId, entries] of this.sessionsByMatch) {
      for (const entry of entries) {
        if (entry.statsSubscribed) this.sendStatsTo(entry, matchId);
      }
    }
  }
}
