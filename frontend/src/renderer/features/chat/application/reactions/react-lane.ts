// The reaction sender lane (A0-A10). It lives in the Page, which owns pending_reacts, and hands one REACT batch per chat to the
// chat process through `transmit`. The server answers with the log seq of every op in the batch (REACT_ACK_BATCH, protocol v11) and
// no counts: my own taps reach the store like everybody's, as rows of the chat's react log, so the overlay holds each ACKed op until
// the message has applied that seq.
//
//   A0  idle
//   A1  tapped: +1 overlay, saved to pending_reacts
//   A2  waits: the message has no server_id yet (my own unsent message), goes after its ACK
//   A3  merge before flush (react-merge-ops)
//   A4  dropped by the merge: removed from pending, overlay cleared
//   A5  queued for the next flush (every 500 ms, one batch per chat)
//   A6  sending: in the chat's one in-flight batch, ACK timer 5 s
//   A7  retry wait: no ACK in 5 s, RATE_LIMITED or RETRY; the SAME batch goes out again after 1, 2, 4 ... <= 30 s +-20 %
//       (or retry_after_ms), never re-merged
//   A8  ACKed (a seq per op): kept in pending with its `ackSeq` and never resent; the overlay stays until the page has read the message
//       at seq >= the op's ACK seq (the store's log pull applied the row), also across a restart. There is no timer: a pull that fails
//       leaves my tap drawn, never rolled back. The ACK writes nothing and never moves the message's rev
//   A9  overlay cleared (the next state is A0)
//   A10 socket dropped: in-flight batch and pending are kept, timers stopped; on reconnect: pull, resend, flush
//
// Give up: an op older than 1 day is dropped from pending and its overlay is cleared. Rejected ops (ACK `rejected`) are final: the
// overlay is cleared and they are never resent. An op the ACK gives no seq (neither rejected nor numbered) has nothing to wait for:
// its overlay is cleared at once.

import { PENDING_REACT_TTL_MS, REACT_ACK_TIMEOUT_MS, REACT_BACKOFF_MAX_MS, REACT_FLUSH_MS, REACT_PULL_TIMEOUT_MS } from '@shared/limits';
import type { ReactAck, ReactOpWire } from '@shared/domain/chat-view';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { mergePending } from './react-merge-ops';
import type { PendingOp, PendingReacts } from './pending-reacts';

export { REACT_ACK_TIMEOUT_MS, REACT_BACKOFF_MAX_MS, REACT_FLUSH_MS };

export type LaneState = 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6' | 'A7' | 'A8' | 'A9' | 'A10';

/** The row key a message's overlay is filed under: my own rows by client_msg_id (kept after the ACK), others by server_id. */
export const reactMsgKey = (serverId: number | null, clientMsgId?: string): string =>
  clientMsgId !== undefined ? `c:${clientMsgId}` : `s:${serverId}`;

export interface OverlayEntry {
  reactKey: string | null;
  op: 'add' | 'clear';
  /** +n for `add` ops in a row on the same react; 0 for `clear` (it hides all my reacts on the message). */
  delta: number;
}

export interface ReactLaneDeps {
  pending: PendingReacts;
  now(): number;
  /** [0, 1): the jitter of the backoff. */
  random(): number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** One batch for the chat process; false when the socket did not take it (the lane then goes the retry way). */
  transmit(conv: number, ops: ReactOpWire[]): boolean;
  /** What I already have on a message: the local DB and the ACKed ops. The lane adds the ops it sent. */
  mine(conv: number, serverId: number): ReadonlySet<string>;
  /**
   * My taps of `emoji` on a message as the local DB has them (the stored row of mine), for a clear's `amount` hint. The lane adds
   * the ACKed ops it still holds. Absent: a clear carries no amount.
   */
  mineCount?(conv: number, serverId: number, emoji: string): number;
  /** Priority pull of the open chats (the receiver owns it); the lane waits for it before it resends, at most REACT_PULL_TIMEOUT_MS. */
  pull(): Promise<void>;
  /** A message's overlay or "sending" mark changed. */
  overlayChanged(conv: number): void;
  /** New client_react_id; absent: crypto.randomUUID(). */
  newId?(): string;
  /** Every state an op enters, for logs and tests. */
  trace?(clientReactId: string, state: LaneState): void;
  /** Action events for the test harness (react.tap, coalesced, sent, acked, latency, refused, resend, replay, ws.* and offline.*). Absent: nothing is emitted. */
  observe?: ReactObserver;
  /** performance.now() for the latency stamps; absent: `globalThis.performance.now()`. */
  mono?(): number;
  /** Runs `cb` after the next paint (the harness's `afterPaint`); absent: the latency row has no paint times. */
  afterPaint?(cb: () => void): void;
}

export interface TapInput {
  conv: number;
  serverId: number | null;
  /** My own unsent message's id, so the message ACK can map it to its server_id. */
  clientMsgId?: string;
  op: 'add' | 'clear';
  emoji?: string;
  effect?: 'big';
  /** Where the tap came from (the bar, the picker, ...), for the harness only. Absent: 'ui'. */
  source?: string;
}

export interface ReactLane {
  /** A0 -> A1 (A2): +1 at once, a new client_react_id; ops are never merged at tap time. */
  tap(input: TapInput): string;
  /** My message got its server_id: the ops waiting on it leave A2. */
  messageAcked(clientMsgId: string, serverId: number): void;
  /** REACT_ACK_BATCH: nothing is saved by it; each OK op waits for its seq in the message's counts. */
  onAck(ack: ReactAck): void;
  /** The socket dropped (A10): in-flight and pending are kept, timers stopped. `reason` is for the harness (`ws.disconnect`). */
  onDisconnect(reason?: string): void;
  /** The socket is back: pull first, then resend the in-flight batch, then flush. */
  onReconnect(): Promise<void>;
  /** Hydrate saved operations without touching the network. */
  hydrate(): void;
  /** Load pending, pull, resend, flush. */
  onAppStart(): Promise<void>;
  /** The ops of a message that are drawn as +1 / clear: unsent, in flight, ACKed and not yet read back. By server_id, or for my own unsent message by client_msg_id. */
  overlay(conv: number, serverId: number | null, clientMsgId?: string): OverlayEntry[];
  /** The page read this message's reactions at `rev` (the seq of the last log row the store applied to it): the ACKed overlay with an ACK seq up to it goes. */
  observed(conv: number, serverId: number, rev: number): void;
  /** A restored operation may already be committed, so the page shows "sending" while it awaits its ACK. */
  sendingMark(conv: number, serverId: number | null, clientMsgId?: string): boolean;
  state(clientReactId: string): LaneState;
  /** Ops that still have to be sent (`pending`) and ops sent and not ACKed (`inflight`); an ACKed op that only holds its overlay is neither. For the harness's queue panel. */
  counts(): { pending: number; inflight: number };
  /** Stops every timer. */
  dispose(): void;
}

/** performance.now() stamps of one op (observability): what is not known is left out of the `react.latency` row. */
interface Stamps {
  tap?: number;
  enqueue?: number;
  sent?: number;
  ack?: number;
  paintOpt?: number;
}

interface Op {
  p: PendingOp;
  state: LaneState;
  /** Loaded at start. An operation that might already be committed stays out of the optimistic count. */
  restored: boolean;
  t: Stamps;
  /** Its `react.latency` row is out (or on its way, behind the paint). */
  rowed?: boolean;
  /** Waiting for the next paint to stamp `paintOpt`. */
  painting?: boolean;
}

interface Acked {
  op: PendingOp;
  /** The log seq the ACK named for this op: its row is in the message's counts once the message's rev reaches it. */
  seq: number;
}

interface InFlight {
  ops: Op[];
  /** Built once: a resend is byte for byte this. */
  wire: ReactOpWire[];
  ids: string[];
  attempts: number;
  /** Observability: the same id for every send of this batch, and how many times it went out (attempt 1 is the first). */
  batchId: string;
  sends: number;
  ackTimer?: () => void;
  retryTimer?: () => void;
}

interface Chat {
  conv: number;
  flushTimer?: () => void;
  /** Observability: the tap that armed the flush timer; a tap that lands while it runs is coalesced into it. */
  head?: string;
  inFlight?: InFlight;
  acked: Acked[];
}

const wireOf = (p: PendingOp): ReactOpWire => ({
  client_react_id: p.clientReactId,
  msg: p.serverId!,
  op: p.op,
  ...(p.emoji !== undefined && { emoji: p.emoji }),
  ...(p.effect && { effect: p.effect }),
});

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id));

export function createReactLane(d: ReactLaneDeps): ReactLane {
  const observe = d.observe ?? noopObserver;
  const mono = d.mono ?? (() => globalThis.performance.now());
  const round1 = (n: number) => Math.round(n * 10) / 10;
  const chats = new Map<number, Chat>();
  const ops = new Map<string, Op>();
  // `connected` is false from a disconnect until the reconnect's pull has finished: nothing is sent in between (pull first).
  let connected = true;
  // Bumped by every disconnect, reconnect and start: a pull that finishes after a newer one began does not go on to resend.
  let epoch = 0;
  let lastSeq = d.pending.load(d.now()).reduce((m, p) => Math.max(m, p.seq), 0);
  // Observability: when the current outage began (d.now()), and what a reconnect's flush sent (the `replay` row).
  let offlineSince: number | null = null;
  let tally: { n: number; ok: number } | null = null;
  let paintQueue: Op[] = [];

  const chatOf = (conv: number): Chat => {
    let c = chats.get(conv);
    if (!c) chats.set(conv, (c = { conv, acked: [] }));
    return c;
  };
  const enter = (o: Op, s: LaneState) => {
    o.state = s;
    d.trace?.(o.p.clientReactId, s);
  };
  const newId = () => d.newId?.() ?? crypto.randomUUID();
  /** The ops of a chat that still have to be sent or answered (A8 is ACKed: only its overlay is held, in `acked`). */
  const live = (c: Chat) => [...ops.values()].filter((o) => o.p.conv === c.conv && o.state !== 'A8');
  const unsent = (c: Chat) => live(c).filter((o) => !c.inFlight?.ops.includes(o));

  const queuedOps = () => {
    let n = 0;
    for (const o of ops.values()) if (o.state !== 'A8') n += 1;
    return n;
  };

  /** The op's `react.latency` row, once, when it is acked. `paintAck`: wait for the next paint to stamp what the page drew of the read-back. */
  const latencyRow = (o: Op, paintAck: boolean) => {
    if (o.rowed || o.t.ack === undefined) return;
    o.rowed = true;
    const out = (paintedAck?: number) => observe.emit('react.latency', {
      conv_id: o.p.conv, op_id: o.p.clientReactId, ...(o.p.serverId !== null && { msg_id: o.p.serverId }),
      ...(o.t.tap !== undefined && { t_tap: round1(o.t.tap) }),
      ...(o.t.enqueue !== undefined && { t_enqueue: round1(o.t.enqueue) }),
      ...(o.t.sent !== undefined && { t_sent: round1(o.t.sent) }),
      t_ack: round1(o.t.ack!),
      ...(o.t.paintOpt !== undefined && { t_paint_optimistic: round1(o.t.paintOpt) }),
      ...(paintedAck !== undefined && { t_paint_ack: round1(paintedAck) }),
    });
    if (paintAck && d.afterPaint) d.afterPaint(() => out(mono()));
    else out();
  };

  /** The page drew this op's +1: the next paint is `t_paint_optimistic` (one callback for every op drawn in the same frame). */
  const notePainting = (o: Op) => {
    if (!d.afterPaint || o.painting || o.t.paintOpt !== undefined) return;
    o.painting = true;
    paintQueue.push(o);
    if (paintQueue.length > 1) return;
    d.afterPaint(() => {
      const at = mono();
      for (const q of paintQueue) {
        q.painting = false;
        q.t.paintOpt = at;
      }
      paintQueue = [];
    });
  };

  /** The socket is up again (or for the first time): the outage, if there was one, is over. */
  const leaveOffline = () => {
    if (offlineSince === null) return;
    observe.emit('offline.exit', { duration: d.now() - offlineSince, queued_ops: queuedOps() });
    offlineSince = null;
  };

  /** The reconnect's resend and flush, counted: how many ops went out and whether the socket took them. */
  const replayBatch = (go: () => void) => {
    tally = { n: 0, ok: 0 };
    try {
      go();
    } finally {
      const t = tally;
      tally = null;
      if (t && t.n > 0) observe.emit('replay', { n_ops: t.n, outcome: t.ok === t.n ? 'sent' : t.ok === 0 ? 'refused' : 'partial' });
    }
  };

  /** An op leaves the lane for good: pending, overlay, state (A9 -> A0). `via` is the state it ended in when that is not A9. */
  const finish = (o: Op, via?: LaneState) => {
    ops.delete(o.p.clientReactId);
    d.pending.remove([o.p.clientReactId]);
    if (via) enter(o, via);
    else enter(o, 'A9');
    d.trace?.(o.p.clientReactId, 'A0');
  };

  /** What I would have on the message: the store, plus ACKed ops the page has not read back yet. */
  const mineOf = (c: Chat) => (conv: number, serverId: number): ReadonlySet<string> => {
    const set = new Set(d.mine(conv, serverId));
    for (const a of c.acked) {
      if (a.op.serverId !== serverId) continue;
      if (a.op.op === 'add') set.add(a.op.emoji!);
      else if (a.op.emoji === undefined) set.clear();
      else set.delete(a.op.emoji);
    }
    return set;
  };

  const backoff = (attempts: number): number => {
    const base = Math.min(1_000 * 2 ** Math.max(0, attempts - 1), REACT_BACKOFF_MAX_MS);
    return Math.round(base * (1 + (d.random() - 0.5) * 0.4));
  };

  const stopTimers = (c: Chat) => {
    c.flushTimer?.();
    c.flushTimer = undefined;
    if (c.inFlight) {
      c.inFlight.ackTimer?.();
      c.inFlight.ackTimer = undefined;
      c.inFlight.retryTimer?.();
      c.inFlight.retryTimer = undefined;
    }
  };

  const scheduleFlush = (c: Chat) => {
    if (c.flushTimer) return;
    c.flushTimer = d.setTimer(() => {
      c.flushTimer = undefined;
      flush(c);
    }, REACT_FLUSH_MS);
  };

  /** Drops the unsent ops older than 1 day (and, in a batch, those that are). */
  const expire = (c: Chat) => {
    const now = d.now();
    let dropped = false;
    for (const o of unsent(c)) {
      if (now - o.p.at > PENDING_REACT_TTL_MS) {
        finish(o);
        dropped = true;
      }
    }
    if (dropped) d.overlayChanged(c.conv);
  };

  const flush = (c: Chat) => {
    c.head = undefined;
    if (!connected || c.inFlight) return;
    expire(c);
    const waiting = unsent(c);
    // A3: merge. Only ops whose message has a server_id take part (A2 waits).
    const replay = waiting.filter((o) => o.restored && o.p.attempted === true);
    const { kept, dropped } = replay.length > 0
      ? { kept: replay.map((o) => o.p), dropped: [] }
      : mergePending(waiting.map((o) => o.p), mineOf(c));
    for (const p of dropped) {
      const o = ops.get(p.clientReactId)!;
      enter(o, 'A3');
      finish(o, 'A4');
      // Never sent, by design: the OKR ledger reads this as "folded into a later op", not as a lost tap.
      observe.emit('react.merged_away', { conv_id: p.conv, op_id: p.clientReactId });
    }
    if (dropped.length > 0) d.overlayChanged(c.conv);
    if (kept.length === 0) return;
    const batch = kept.map((p) => ops.get(p.clientReactId)!);
    for (const o of batch) {
      enter(o, 'A5');
      o.t.enqueue ??= mono();
    }
    const ids = kept.map((p) => p.clientReactId);
    c.inFlight = { ops: batch, wire: withClearAmounts(c, kept), ids, attempts: 0, batchId: ids[0]!, sends: 0 };
    send(c);
  };

  /** A6: the same body every time. No ACK in 5 s (or a transmit the socket refused) -> A7. */
  const send = (c: Chat) => {
    const f = c.inFlight;
    if (!f) return;
    for (const o of f.ops) {
      if (o.p.attempted !== true) {
        o.p = { ...o.p, attempted: true };
        d.pending.put(o.p);
      }
      enter(o, 'A6');
    }
    const taken = d.transmit(c.conv, f.wire.map((w) => ({ ...w })));
    if (tally) {
      tally.n += f.ids.length;
      if (taken) tally.ok += f.ids.length;
    }
    if (!taken) {
      retry(c);
      return;
    }
    f.sends += 1;
    const sentAt = mono();
    for (const o of f.ops) o.t.sent = sentAt; // the send that gets answered is the last one
    observe.emit('react.sent', { conv_id: c.conv, batch_id: f.batchId, op_ids: f.ids, n_ops: f.ids.length, attempt: f.sends });
    f.ackTimer = d.setTimer(() => {
      f.ackTimer = undefined;
      retry(c);
    }, REACT_ACK_TIMEOUT_MS);
  };

  /**
   * The batch as it goes on the wire. A clear of one emoji carries `amount`: how many taps of mine on it this device counts at that
   * point (what the DB holds, plus the ACKed ops it still holds, plus the adds of this batch before it). It is a hint: the server counts
   * the rows itself and logs `react.clear_mismatch` when they differ. Built once; a resend is byte for byte this.
   */
  const withClearAmounts = (c: Chat, kept: readonly PendingOp[]): ReactOpWire[] => {
    if (!d.mineCount) return kept.map(wireOf);
    const held = new Map<string, number>();
    const taps = (p: PendingOp): number => {
      const k = `${p.serverId}\0${p.emoji}`;
      let n = held.get(k);
      if (n === undefined) {
        n = d.mineCount!(c.conv, p.serverId!, p.emoji!);
        for (const a of c.acked) {
          if (a.op.serverId !== p.serverId) continue;
          if (a.op.op === 'add' && a.op.emoji === p.emoji) n += 1;
          else if (a.op.op === 'clear' && (a.op.emoji === undefined || a.op.emoji === p.emoji)) n = 0;
        }
      }
      held.set(k, n);
      return n;
    };
    return kept.map((p) => {
      const wire = wireOf(p);
      if (p.emoji === undefined) {
        // A clear of everything on the message: whatever was counted is gone (no hint, the server clears every emoji I hold).
        if (p.op === 'clear') for (const k of [...held.keys()]) if (k.startsWith(`${p.serverId}\0`)) held.set(k, 0);
        return wire;
      }
      if (p.op === 'add') {
        held.set(`${p.serverId}\0${p.emoji}`, taps(p) + 1);
        return wire;
      }
      const amount = taps(p);
      held.set(`${p.serverId}\0${p.emoji}`, 0);
      return { ...wire, amount };
    });
  };

  /** A7: wait, then send the same batch again. `waitMs` is the server's retry_after_ms. */
  const retry = (c: Chat, waitMs?: number) => {
    const f = c.inFlight;
    if (!f) return;
    f.ackTimer?.();
    f.ackTimer = undefined;
    f.retryTimer?.();
    let wait = waitMs;
    if (wait === undefined) {
      f.attempts += 1;
      wait = backoff(f.attempts);
    }
    for (const o of f.ops) enter(o, 'A7');
    // The batch's head op names it (as `batch_id` does in react.sent); `attempt` is the send this wait leads to.
    observe.emit('resend', { conv_id: c.conv, op_id: f.batchId, attempt: f.sends + 1, backoff_ms: wait });
    f.retryTimer = d.setTimer(() => {
      f.retryTimer = undefined;
      // Give up on what is older than 1 day; the rest goes out again with the same ids and content.
      const now = d.now();
      const old = f.ops.filter((o) => now - o.p.at > PENDING_REACT_TTL_MS);
      if (old.length > 0) {
        for (const o of old) finish(o);
        f.ops = f.ops.filter((o) => !old.includes(o));
        f.wire = f.wire.filter((w) => !old.some((o) => o.p.clientReactId === w.client_react_id));
        f.ids = f.ops.map((o) => o.p.clientReactId);
        d.overlayChanged(c.conv);
        if (f.ops.length === 0) {
          release(c);
          return;
        }
      }
      if (connected) send(c);
    }, wait);
  };

  /** The batch is answered (or given up): the chat is free for the next one, which goes on the next 500 ms step (never on the ACK itself: a spam would then send one request per ACK). */
  const release = (c: Chat) => {
    c.inFlight = undefined;
    if (unsent(c).some((o) => o.p.serverId !== null)) scheduleFlush(c);
  };

  /** A8: the ops stay drawn (and saved) until `observed` sees the store at their seq; only the 1-day give-up drops them otherwise. */
  const holdAcked = (c: Chat, entries: Acked[]) => {
    c.acked.push(...entries);
  };

  const flushAll = () => {
    for (const c of chats.values()) {
      c.flushTimer?.();
      c.flushTimer = undefined;
      flush(c);
    }
  };

  /** The batches that were in flight before the pull: they go out again, byte for byte. A batch made since was sent after the pull. */
  const resendAll = (before: Map<number, InFlight>) => {
    for (const c of chats.values()) {
      if (!c.inFlight || before.get(c.conv) !== c.inFlight) continue;
      c.inFlight.attempts = 0;
      c.inFlight.retryTimer?.();
      c.inFlight.retryTimer = undefined;
      send(c);
    }
  };

  /** Waits for the priority pull, but never longer than REACT_PULL_TIMEOUT_MS, and a failed pull does not hold the resend back either: the server's ACK carries the current state anyway. */
  const settle = (p: Promise<void>) => new Promise<void>((resolve) => {
    const stop = d.setTimer(resolve, REACT_PULL_TIMEOUT_MS);
    const done = () => {
      stop();
      resolve();
    };
    p.then(done, done);
  });

  function hydrate(): void {
    const touched = new Set<number>();
    for (const p of d.pending.load(d.now())) {
      if (ops.has(p.clientReactId)) continue;
      lastSeq = Math.max(lastSeq, p.seq);
      const o: Op = { p, state: 'A0', restored: true, t: {} };
      ops.set(p.clientReactId, o);
      const c = chatOf(p.conv);
      if (p.ackSeq !== undefined) {
        // ACKed before the restart: the server holds it at a known seq, so its +1 is safe to draw until the store reads that seq.
        enter(o, 'A8');
        c.acked.push({ op: p, seq: p.ackSeq });
      } else enter(o, p.serverId === null ? 'A2' : 'A1');
      touched.add(p.conv);
    }
    for (const conv of touched) d.overlayChanged(conv);
  }

  return {
    tap(input) {
      const p: PendingOp = {
        clientReactId: newId(),
        conv: input.conv,
        serverId: input.serverId,
        ...(input.clientMsgId !== undefined && { clientMsgId: input.clientMsgId }),
        op: input.op,
        ...(input.emoji !== undefined && { emoji: input.emoji }),
        ...(input.effect && { effect: input.effect }),
        at: d.now(),
        attempted: false,
        seq: ++lastSeq,
      };
      const o: Op = { p, state: 'A0', restored: false, t: { tap: mono() } };
      ops.set(p.clientReactId, o);
      d.pending.put(p);
      enter(o, 'A1');
      if (p.serverId === null) enter(o, 'A2');
      d.overlayChanged(p.conv);
      const c = chatOf(p.conv);
      observe.emit('react.tap', {
        conv_id: p.conv, op_id: p.clientReactId, msg_id: p.serverId, emoji_id: p.emoji ?? null, action: p.op,
        source: input.source ?? 'ui', was_online: connected, queue_depth: unsent(c).length,
      });
      // A tap that lands while the flush timer runs joins the batch the first one started: that is the coalescing.
      if (c.flushTimer && c.head !== undefined) observe.emit('react.coalesced', { conv_id: p.conv, op_id: p.clientReactId, merged_into_op: c.head, flush_ms: REACT_FLUSH_MS });
      else c.head = p.clientReactId;
      scheduleFlush(c);
      return p.clientReactId;
    },

    messageAcked(clientMsgId, serverId) {
      d.pending.mapMessage(clientMsgId, serverId);
      const touched = new Set<number>();
      for (const o of ops.values()) {
        if (o.p.clientMsgId !== clientMsgId || o.p.serverId !== null) continue;
        o.p = { ...o.p, serverId };
        enter(o, 'A5');
        touched.add(o.p.conv);
      }
      for (const conv of touched) scheduleFlush(chatOf(conv));
    },

    onAck(ack) {
      const ackedAt = mono();
      const seqOf = ack.status === 'OK' ? new Map(ack.seqs.map((x) => [x.clientReactId, x.seq])) : new Map<string, number>();
      observe.emit('react.acked', {
        conv_id: ack.conv, op_ids: ack.ids, status: ack.status,
        // `seqs`: each op's log seq. `revs` keeps the (msg, seq) pairs under the name the OKR ledger joins on.
        ...(ack.status === 'OK' && {
          seqs: ack.seqs.map((x) => [x.clientReactId, x.seq]),
          revs: ack.seqs.flatMap((x) => { const o = ops.get(x.clientReactId); return o && o.p.serverId !== null ? [[o.p.serverId, x.seq]] : []; }),
          server_ts: ack.server_ts, ack_enqueued_ms: ack.ack_enqueued_ms,
        }),
        ...(ack.status === 'RATE_LIMITED' && { retry_after_ms: ack.retry_after_ms }),
      });
      const c = chats.get(ack.conv);
      const f = c?.inFlight;
      if (!c || !f || !sameIds(ack.ids, f.ids)) return; // late or duplicate
      for (const o of f.ops) o.t.ack = ackedAt;
      if (ack.status === 'RATE_LIMITED') {
        observe.emit('react.refused', { conv_id: ack.conv, op_ids: ack.ids, reason: 'RATE_LIMITED', retry_after_ms: ack.retry_after_ms, q: live(c).length });
        retry(c, ack.retry_after_ms);
        return;
      }
      if (ack.status === 'RETRY') {
        retry(c);
        return;
      }
      f.ackTimer?.();
      f.ackTimer = undefined;
      f.retryTimer?.();
      f.retryTimer = undefined;
      const rejected = new Set((ack.rejected ?? []).map((r) => r.client_react_id));
      const hold: Acked[] = [];
      for (const o of f.ops) {
        if (rejected.has(o.p.clientReactId) || o.p.serverId === null) {
          latencyRow(o, false);
          finish(o);
          continue;
        }
        const seq = seqOf.get(o.p.clientReactId);
        if (seq === undefined) {
          // The server named no seq for it (and did not reject it): nothing to wait for.
          latencyRow(o, false);
          finish(o);
          continue;
        }
        // Saved with its seq: a restart before the store reads it draws it again instead of losing it.
        o.p = { ...o.p, ackSeq: seq };
        d.pending.put(o.p);
        enter(o, 'A8');
        hold.push({ op: o.p, seq });
      }
      holdAcked(c, hold);
      d.overlayChanged(c.conv);
      release(c);
    },

    onDisconnect(reason = 'closed') {
      connected = false;
      epoch += 1;
      for (const c of chats.values()) {
        stopTimers(c);
        for (const o of c.inFlight?.ops ?? []) enter(o, 'A10');
      }
      observe.emit('ws.disconnect', { reason });
      if (offlineSince === null) {
        offlineSince = d.now();
        observe.emit('offline.enter', { queued_ops: queuedOps() });
      }
    },

    async onReconnect() {
      const mine = ++epoch;
      connected = false;
      const before = new Map([...chats].filter(([, c]) => c.inFlight).map(([conv, c]) => [conv, c.inFlight!]));
      observe.emit('ws.connect', { reason: 'reconnect' });
      leaveOffline();
      await settle(d.pull());
      if (mine !== epoch) return; // the socket dropped again, or a newer start took over
      connected = true;
      replayBatch(() => {
        resendAll(before);
        flushAll();
      });
    },

    hydrate,

    async onAppStart() {
      const mine = ++epoch;
      connected = false;
      hydrate();
      observe.emit('ws.connect', { reason: 'app_start' });
      leaveOffline();
      await settle(d.pull());
      if (mine !== epoch) return;
      connected = true;
      replayBatch(() => {
        resendAll(new Map());
        flushAll();
      });
    },

    overlay(conv, serverId, clientMsgId) {
      const c = chats.get(conv);
      if (!c) return [];
      const hit = (p: PendingOp) => (serverId !== null && p.serverId === serverId) || (clientMsgId !== undefined && p.clientMsgId === clientMsgId);
      const list = [...c.acked.map((a) => a.op), ...live(c).filter((o) => !o.restored || o.p.attempted === false).map((o) => o.p)]
        .filter(hit)
        .sort((a, b) => a.seq - b.seq);
      // The page is drawing these ops' +1 now: the next paint is their `t_paint_optimistic`.
      if (d.afterPaint) for (const o of live(c)) if (hit(o.p) && (!o.restored || o.p.attempted === false)) notePainting(o);
      const out: OverlayEntry[] = [];
      for (const p of list) {
        const last = out.at(-1);
        if (p.op === 'add' && last?.op === 'add' && last.reactKey === p.emoji) last.delta += 1;
        else out.push({ reactKey: p.emoji ?? null, op: p.op, delta: p.op === 'add' ? 1 : 0 });
      }
      return out;
    },

    observed(conv, serverId, rev) {
      const c = chats.get(conv);
      if (!c) return;
      const gone = c.acked.filter((a) => a.op.serverId === serverId && a.seq <= rev);
      if (gone.length === 0) return;
      c.acked = c.acked.filter((a) => !gone.includes(a));
      for (const a of gone) {
        const o = ops.get(a.op.clientReactId);
        if (o && o.state === 'A8') {
          latencyRow(o, true);
          finish(o);
        }
      }
      d.overlayChanged(conv);
    },

    sendingMark(conv, serverId, clientMsgId) {
      return live(chatOf(conv)).some(
        (o) => o.restored && ((serverId !== null && o.p.serverId === serverId) || (clientMsgId !== undefined && o.p.clientMsgId === clientMsgId)),
      );
    },

    state(clientReactId) {
      return ops.get(clientReactId)?.state ?? 'A0';
    },

    counts() {
      let pending = 0;
      let inflight = 0;
      for (const o of ops.values()) {
        if (o.state === 'A8') continue;
        if (chats.get(o.p.conv)?.inFlight?.ops.includes(o)) inflight += 1;
        else pending += 1;
      }
      return { pending, inflight };
    },

    dispose() {
      for (const c of chats.values()) stopTimers(c);
    },
  };
}
