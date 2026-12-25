import type { Ball, WsServerEvent } from '@krikbuzz/shared';
import { AppError } from '../http/errors';
import type { MatchSnapshot } from '../modules/matches/state';
import type { RealtimeEvent } from './events';
import { replayBallToWire, toWireEvent } from './wire';

export interface RealtimeSessionDeps {
  matchId: string;
  /** Initial cursor: the last seq the client already has (0 = from the start). */
  since: number;
  send: (event: WsServerEvent) => void;
  /** Ask the transport to close the socket after a fatal session error. */
  closeTransport: (code: number, reason: string) => void;
  /** Consistent snapshot (state + lastSeq) taken AFTER the session is registered for live events. */
  fetchSnapshot: () => Promise<MatchSnapshot>;
  /** Fetch balls with afterSeq < seq <= upToSeq in ascending order, limited to `limit`. */
  fetchRange: (afterSeq: number, upToSeq: number, limit: number) => Promise<Ball[]>;
  /** Called once when the session closes for any reason. */
  onClosed?: () => void;
  /** Optional hook when the snapshot lastSeq is learned (used for cluster stats). */
  onSnapshot?: (lastSeq: number) => void;
  batchSize?: number;
}

type SessionState = 'replaying' | 'live' | 'closed';

/**
 * One WebSocket client's delivery state machine.
 *
 * Reconnect guarantee (no gaps, no duplicates, order preserved even when a ball is
 * produced mid-replay):
 *  1. The hub registers this session BEFORE start() is called, so from the first instant
 *     every live event is either buffered (replaying) or queued (live).
 *  2. A consistent snapshot fixes the replay boundary (snapshotLastSeq).
 *  3. Balls since..snapshotLastSeq are streamed from the DB in batches as replay events.
 *  4. `resumed` carries the authoritative state at the snapshot boundary.
 *  5. Buffered events are drained in arrival order; any ball with seq <= lastSent is dropped,
 *     any ball with seq == lastSent+1 is delivered, and a gap (seq > lastSent+1) triggers a
 *     DB catch-up before that ball is delivered.
 */
export class RealtimeSession {
  private state: SessionState = 'replaying';
  private lastSentSeq = 0;
  private readonly buffer: RealtimeEvent[] = [];
  private queue: Promise<void> = Promise.resolve();
  private closedHookCalled = false;
  private readonly batchSize: number;

  constructor(private readonly deps: RealtimeSessionDeps) {
    this.batchSize = deps.batchSize ?? 100;
  }

  get currentState(): SessionState {
    return this.state;
  }

  get lastSeqSent(): number {
    return this.lastSentSeq;
  }

  /** Route a match event from the hub. Safe to call in any state. */
  handleEvent(event: RealtimeEvent): void {
    if (this.isClosed() || event.type === 'presence') return;
    if (event.matchId !== this.deps.matchId) return;
    if (this.state === 'replaying') {
      this.buffer.push(event);
      return;
    }
    this.enqueue(event);
  }

  private enqueue(event: RealtimeEvent): void {
    this.queue = this.queue
      .then(() => this.processLiveEvent(event))
      .catch((error: unknown) => {
        console.error('[ws] live event processing failed:', error instanceof Error ? error.message : error);
      });
  }

  async start(): Promise<void> {
    if (this.isClosed()) return;
    this.state = 'replaying';
    let snapshot: MatchSnapshot;
    try {
      snapshot = await this.deps.fetchSnapshot();
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.isClosed()) return;
    this.deps.onSnapshot?.(snapshot.lastSeq);

    const snapshotLastSeq = Math.max(0, snapshot.lastSeq);
    const requestedSince = Number.isFinite(this.deps.since) ? Math.max(0, Math.floor(this.deps.since)) : 0;
    // A cursor from the future cannot be honoured; resume from what actually exists.
    this.lastSentSeq = Math.min(requestedSince, snapshotLastSeq);

    let cursor = this.lastSentSeq;
    let missed = 0;

    while (cursor < snapshotLastSeq) {
      let batch: Ball[];
      try {
        batch = await this.deps.fetchRange(cursor, snapshotLastSeq, this.batchSize);
      } catch (error) {
        this.fail(error);
        return;
      }
      if (this.isClosed()) return;
      if (batch.length === 0) break;
      for (const ball of batch) {
        if (this.isClosed()) return;
        if (ball.seq <= this.lastSentSeq) continue; // defensive dedupe
        if (ball.seq > snapshotLastSeq) break;
        this.sendSafe(replayBallToWire(ball));
        this.lastSentSeq = ball.seq;
        missed += 1;
      }
      const last = batch[batch.length - 1]!;
      if (last.seq <= cursor) break; // no forward progress — avoid an infinite loop
      cursor = last.seq;
    }

    if (this.isClosed()) return;
    this.sendSafe({ type: 'resumed', missed, lastSeq: this.lastSentSeq, state: snapshot.state });

    // Switch to live and drain everything that arrived during replay, in order.
    const buffered = this.buffer.splice(0, this.buffer.length);
    for (const event of buffered) this.enqueue(event);
    this.state = 'live';
  }

  private isClosed(): boolean {
    return this.state === 'closed';
  }

  private sendSafe(event: WsServerEvent): void {
    if (this.isClosed()) return;
    try {
      this.deps.send(event);
    } catch {
      // Transport failures are handled by the ws close listener; stop sending here.
      this.close();
    }
  }

  private async processLiveEvent(event: RealtimeEvent): Promise<void> {
    if (this.isClosed() || event.type === 'presence' || event.matchId !== this.deps.matchId) return;

    if (event.type === 'ball') {
      const seq = event.ball.seq;
      if (seq <= this.lastSentSeq) return; // duplicate or older than the replay boundary

      if (seq > this.lastSentSeq + 1) {
        // Gap detected in live mode (e.g. a dropped event). Catch up from the database first.
        await this.catchUpTo(seq - 1);
        if (this.isClosed()) return;
      }
      if (seq <= this.lastSentSeq) return;
      const wire = toWireEvent(event);
      if (wire) this.sendSafe(wire);
      this.lastSentSeq = seq;
      return;
    }

    const wire = toWireEvent(event);
    if (wire) this.sendSafe(wire);
  }

  /** Deliver every stored ball with lastSentSeq < seq <= upToSeq as replay events. */
  private async catchUpTo(upToSeq: number): Promise<void> {
    let cursor = this.lastSentSeq;
    while (cursor < upToSeq) {
      if (this.isClosed()) return;
      const batch = await this.deps.fetchRange(cursor, upToSeq, this.batchSize);
      if (this.isClosed()) return;
      if (batch.length === 0) return;
      for (const ball of batch) {
        if (this.isClosed()) return;
        if (ball.seq <= this.lastSentSeq) continue;
        if (ball.seq > upToSeq) break;
        this.sendSafe(replayBallToWire(ball));
        this.lastSentSeq = ball.seq;
      }
      const last = batch[batch.length - 1]!;
      if (last.seq <= cursor) return;
      cursor = last.seq;
    }
  }

  private fail(error: unknown): void {
    if (this.isClosed()) return;
    const isNotFound = error instanceof AppError && error.status === 404;
    const code = isNotFound ? 'MATCH_NOT_FOUND' : 'INTERNAL_ERROR';
    const message = isNotFound ? error.message : 'Unable to start live feed';
    // Send error before marking closed so sendSafe lets it through.
    this.sendSafe({ type: 'error', code, message });
    this.state = 'closed';
    this.deps.closeTransport(isNotFound ? 1008 : 1011, isNotFound ? 'Match not found' : 'Session failed');
    this.invokeClosedHook();
  }

  /** Called by the transport when the socket closes, or internally after a fatal error. */
  close(): void {
    if (this.isClosed()) return;
    this.state = 'closed';
    this.buffer.length = 0;
    this.invokeClosedHook();
  }

  private invokeClosedHook(): void {
    if (this.closedHookCalled) return;
    this.closedHookCalled = true;
    this.deps.onClosed?.();
  }
}
