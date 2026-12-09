import { PENDING_REACT_TTL_MS, REACT_ACK_TIMEOUT_MS, REACT_FLUSH_MS, REACT_PULL_TIMEOUT_MS } from '@shared/limits';
import type { ReactOpWire } from '@shared/domain/chat-view';
import type { PendingOp } from './pending-reacts';
import { mergePending } from './react-merge-ops';
import type { LaneCtx } from './react-lane-state';
import type { Acked, Chat, InFlight } from './react-lane-types';

/**
 * The send side (A3-A7): the flush every 500 ms, one in-flight batch per chat, its ACK timer, the backoff retry and the
 * resend after a reconnect.
 */
export function createSender(S: LaneCtx) {
  const { d, observe, mono, chats, ops, run, enter, unsent, finish, mineOf, backoff } = S;
const wireOf = (p: PendingOp): ReactOpWire => ({
  client_react_id: p.clientReactId,
  msg: p.serverId!,
  op: p.op,
  ...(p.emoji !== undefined && { emoji: p.emoji }),
  ...(p.effect && { effect: p.effect }),
});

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
    if (!run.connected || c.inFlight) return;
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
    if (run.tally) {
      run.tally.n += f.ids.length;
      if (taken) run.tally.ok += f.ids.length;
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
      if (run.connected) send(c);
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

  return { scheduleFlush, retry, release, holdAcked, flushAll, resendAll, settle };
}
