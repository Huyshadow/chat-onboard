import { REACT_BACKOFF_MAX_MS } from '@shared/limits';
import { noopObserver } from '@shared/observe/event';
import type { Chat, LaneState, Op, ReactLaneDeps } from './react-lane-types';

/**
 * The lane's queue and state: its chats and ops (A0-A10), the run flags and the small operations every part uses
 * (`enter`, `finish`, `mineOf`, `backoff`, `hydrate`). The sender, ACK, overlay and latency parts work on it.
 */
export function createLaneState(d: ReactLaneDeps) {
  const observe = d.observe ?? noopObserver;
  const mono = d.mono ?? (() => globalThis.performance.now());

  // `connected` is false from a disconnect until the reconnect's pull has finished: nothing is sent in between (pull first).
  // `epoch` is bumped by every disconnect, reconnect and start: a pull that finishes after a newer one began does not go on to resend.
  // Observability: `offlineSince` is when the current outage began (d.now()), `tally` what a reconnect's flush sent (the `replay` row).
  const run = {
    connected: true,
    epoch: 0,
    lastSeq: d.pending.load(d.now()).reduce((m, p) => Math.max(m, p.seq), 0),
    offlineSince: null as number | null,
    tally: null as { n: number; ok: number } | null,
    paintQueue: [] as Op[],
  };
  const chats = new Map<number, Chat>();
  const ops = new Map<string, Op>();

  const chatOf = (conv: number): Chat => {
    let c = chats.get(conv);
    if (!c) chats.set(conv, (c = { conv, acked: [] }));
    return c;
  };
  const enter = (o: Op, s: LaneState) => {
    o.state = s;
    d.trace?.(o.p.clientReactId, s);
  };
  let idCounter = 0;
  const newId = () => d.newId?.() ?? (d.device ? `${d.device}-${d.now()}-${++idCounter}` : crypto.randomUUID());
  /** The ops of a chat that still have to be sent or answered (A8 is ACKed: only its overlay is held, in `acked`). */
  const live = (c: Chat) => [...ops.values()].filter((o) => o.p.conv === c.conv && o.state !== 'A8');
  const unsent = (c: Chat) => live(c).filter((o) => !c.inFlight?.ops.includes(o));

  const queuedOps = () => {
    let n = 0;
    for (const o of ops.values()) if (o.state !== 'A8') n += 1;
    return n;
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

  function hydrate(): void {
    const touched = new Set<number>();
    for (const p of d.pending.load(d.now())) {
      if (ops.has(p.clientReactId)) continue;
      run.lastSeq = Math.max(run.lastSeq, p.seq);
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

  return { d, observe, mono, chats, ops, run, chatOf, enter, newId, live, unsent, queuedOps, finish, mineOf, stopTimers, backoff, hydrate };
}

export type LaneCtx = ReturnType<typeof createLaneState>;
