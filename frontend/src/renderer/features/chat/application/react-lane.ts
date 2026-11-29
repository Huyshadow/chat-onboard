// The reaction sender lane (§6.5, §6.6 sender table A0–A8). It lives in the Page, which owns pending_reacts (§8.5),
// and hands REACT batches to the Engine through `transmit`. Each tap is one explicit state machine:
//
//   A2 shown locally (+1 overlay, not in DB, not yet in pending_reacts)
//   A4 queued       (saved to pending_reacts on the 300 ms send step; F7: waits here while server_id is NULL)
//   A5 sending      (in the chat's one in-flight REACT batch)
//   A5b retry       (offline from A4 or A5; or no ACK in 10 s / server error / RATE_LIMITED: same id, never "failed")
//   A6 acked        (removed from pending_reacts, no resend; the +1 stays: the ACK saves nothing)
//   A6' rejected    (+1 and tap removed → screen = DB; then A7 → A0)
//   A7 done         (my react event saved: by my client_react_id, or saved reaction_rev ≥ the ACK rev, D1; then A0)
//   A8 restored     (restart: no +1, "sending…"; → A4 with the same id in tap order after getDifference)
//
// Diagram edges (State machines, sender lane): A2→A4, A4→A5, A5→A6, A6→A7, A5→A7 (event before ACK), A5→A5b,
// A4→A5b (offline), A5b→A4 (reconnect: getDifference first), A5→A6', A6'→A7, A7→A0, A8→A4, A5→A4 (tap again).
// A5b's own ladder retry (still online) resends straight from A5b → A5 (§6.6 table).
// A0/A1/A3 are UI-only (picker, animation) and never reach this module.

import { ACK_TIMEOUT_MS, PENDING_REACT_TTL_MS, REACT_BATCH_MAX, REACT_FLUSH_MS, RESEND_LADDER } from '@shared/limits';
import type { PendingReacts, PendingTap } from './pending-reacts';

// Taps go out on a 300 ms step per chat, at most 12 per REACT batch. Same ACK timeout and resend ladder as messages
// (v1/2, Ruling R4): no ACK in 10 s → the batch failed; the last ladder step repeats (taps never become failed).
export { ACK_TIMEOUT_MS, REACT_BATCH_MAX, REACT_FLUSH_MS, RESEND_LADDER };

export type TapState = 'A2' | 'A4' | 'A5' | 'A5b' | 'A6' | "A6'" | 'A7' | 'A8';
/** A tap's states as traced: A0 is the idle state a removed tap goes back to (A6' → A0, dropped after 1 day). */
export type LaneState = TapState | 'A0';

/** The row key a message's overlay is filed under: my own rows by client_msg_id (kept after the ACK), others by server_id. */
export const reactMsgKey = (serverId: number | null, clientMsgId?: string): string =>
  clientMsgId !== undefined ? `c:${clientMsgId}` : `s:${serverId}`;

export type TapInput = Omit<PendingTap, 'clientReactId' | 'at'>;

export interface ReactAckItem {
  clientReactId: string;
  status: 'ok' | 'rejected';
  /** The message's reaction_rev that my tap produced (a seen id returns the original rev). */
  rev?: number;
}

export interface ReactAck {
  /** Whole-batch answer: nothing applied, resend the same ids. */
  status?: 'rate_limited' | 'retry';
  retryAfterMs?: number;
  items: ReactAckItem[];
}

export interface OverlayEntry {
  reactKey: string | null;
  op: 'add' | 'clear';
  /** +n for `add` taps in a row on the same react_key; 0 for `clear` (it hides all my reacts on the message). */
  delta: number;
}

export interface ReactLaneDeps {
  pending: PendingReacts;
  /** One REACT batch for one chat (≤ 12 taps, tap order). */
  transmit(convId: number, items: PendingTap[]): void;
  /** The message's saved reaction_rev in the local DB (0 when none). */
  savedRev(convId: number, serverId: number): number;
  /** A message's overlay or "sending…" mark changed. */
  changed(convId: number, msgKey: string): void;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  newId(): string;
  /** Every state a tap enters, for logs and tests. */
  trace?(clientReactId: string, state: LaneState): void;
  /**
   * A tap left the lane because my event for it was saved (A7), at `rev` when that is what said so (a `saved` event; an
   * ACK that finds the rev already saved gives none). The Page keeps drawing its +1 until its own read of the message has
   * that rev, so the count never dips between "overlay removed" and "database page read" (no flicker).
   */
  landed?(tap: PendingTap, rev: number | undefined): void;
}

export interface ReactLane {
  /** A0/A1 → A2: +1 at once, a new client_react_id (taps are never merged). */
  tap(t: TapInput): string;
  /** REACT_ACK_BATCH for the chat's batch. */
  ack(convId: number, a: ReactAck): void;
  /** The Engine committed a react update for the message at `rev`; `opIds` = the client_react_ids it carried. */
  saved(convId: number, serverId: number, rev: number, opIds: readonly string[]): void;
  /** My message got its server_id (ACK_BATCH ok/dup): the F7 gate opens for taps on it. */
  messageAcked(clientMsgId: string, serverId: number): void;
  online(): void;
  offline(): void;
  /** A getDifference loop ended (`more: false`). Sending starts only after this, on start and after every reconnect. */
  caughtUp(): void;
  /** A8: take over pending_reacts left by the previous run. */
  restart(): void;
  overlay(convId: number, msgKey: string): OverlayEntry[];
  /** A8 "sending…": a restored tap on this message is not in the DB yet. */
  sendingMark(convId: number, msgKey: string): boolean;
  state(clientReactId: string): TapState | undefined;
  dispose(): void;
}

interface Tap {
  p: PendingTap;
  state: TapState;
  /** From the ACK (D1). */
  rev?: number;
  /** Loaded at restart (A8): never drawn as +1, shown as "sending…" until done. */
  restored: boolean;
}

interface Chat {
  taps: Tap[];
  tick?: () => void;
  inflight?: { ids: Set<string>; cancel: () => void };
  retry?: () => void;
  fails: number;
}

const OVERLAY_STATES: ReadonlySet<TapState> = new Set(['A2', 'A4', 'A5', 'A5b', 'A6']);
/** A5b is sendable only by its own ladder retry while online; after a reconnect it goes back to A4 first. */
const SENDABLE: ReadonlySet<TapState> = new Set(['A4', 'A5b']);

export function createReactLane(d: ReactLaneDeps): ReactLane {
  const chats = new Map<number, Chat>();
  const byId = new Map<string, Tap>();
  let connected = false;
  let synced = false;

  const chatOf = (convId: number): Chat => {
    let c = chats.get(convId);
    if (!c) chats.set(convId, (c = { taps: [], fails: 0 }));
    return c;
  };
  const keyOf = (t: Tap) => reactMsgKey(t.p.serverId, t.p.clientMsgId);
  const enter = (t: Tap, s: TapState) => {
    t.state = s;
    d.trace?.(t.p.clientReactId, s);
  };

  /** Takes the tap out of the lane and pending_reacts. A7 → A0 = done; A6' → A7 → A0 = rejected; drop → A0 = older than 1 day. */
  const finish = (t: Tap, how: 'A7' | "A6'" | 'drop', rev?: number) => {
    const c = chatOf(t.p.convId);
    c.taps = c.taps.filter((x) => x !== t);
    byId.delete(t.p.clientReactId);
    d.pending.remove([t.p.clientReactId]);
    if (how === "A6'") enter(t, "A6'");
    if (how !== 'drop') enter(t, 'A7');
    d.trace?.(t.p.clientReactId, 'A0');
    if (how === 'A7') d.landed?.({ ...t.p }, rev);
    d.changed(t.p.convId, keyOf(t));
  };

  /** Offline (A4 → A5b, A5 → A5b): the tap stays in pending_reacts with its id. */
  const park = (c: Chat) => {
    for (const t of c.taps) if (t.state === 'A4' || t.state === 'A5') enter(t, 'A5b');
  };

  /** Reconnected and caught up (A5b → A4, A8 → A4), in tap order. */
  const requeue = (c: Chat) => {
    for (const t of c.taps) if (t.state === 'A5b' || t.state === 'A8') enter(t, 'A4');
  };

  const expire = (c: Chat) => {
    const now = d.now();
    for (const t of [...c.taps]) if (t.state !== 'A5' && now - t.p.at > PENDING_REACT_TTL_MS) finish(t, 'drop');
  };

  const flush = (convId: number) => {
    const c = chatOf(convId);
    if (!connected || !synced || c.inflight || c.retry) return;
    expire(c);
    const batch = c.taps.filter((t) => SENDABLE.has(t.state) && t.p.serverId !== null).slice(0, REACT_BATCH_MAX);
    if (batch.length === 0) return;
    for (const t of batch) enter(t, 'A5');
    c.inflight = {
      ids: new Set(batch.map((t) => t.p.clientReactId)),
      cancel: d.schedule(() => {
        c.inflight = undefined;
        fail(convId);
      }, ACK_TIMEOUT_MS),
    };
    d.transmit(convId, batch.map((t) => ({ ...t.p })));
  };

  /** The in-flight taps go to A5b and the chat waits: `waitMs` (retry_after) or the next ladder step. */
  const fail = (convId: number, waitMs?: number) => {
    const c = chatOf(convId);
    for (const t of c.taps) if (t.state === 'A5') enter(t, 'A5b');
    let wait = waitMs;
    if (wait === undefined) {
      c.fails += 1;
      wait = RESEND_LADDER[Math.min(c.fails, RESEND_LADDER.length) - 1]!;
    }
    c.retry?.();
    c.retry = d.schedule(() => {
      c.retry = undefined;
      flush(convId);
    }, wait);
  };

  const tickFor = (convId: number) => {
    const c = chatOf(convId);
    c.tick ??= d.schedule(() => {
      c.tick = undefined;
      // A2 → A4: the send step saves the taps to pending_reacts, gated (F7) or not, online or not.
      for (const t of c.taps) {
        if (t.state !== 'A2') continue;
        d.pending.put(t.p);
        enter(t, 'A4');
      }
      if (!connected) park(c);
      flush(convId);
    }, REACT_FLUSH_MS);
  };

  const stopTimers = (c: Chat) => {
    c.inflight?.cancel();
    c.inflight = undefined;
    c.retry?.();
    c.retry = undefined;
  };

  return {
    tap(input) {
      const p: PendingTap = {
        clientReactId: d.newId(),
        convId: input.convId,
        serverId: input.serverId,
        ...(input.clientMsgId !== undefined && { clientMsgId: input.clientMsgId }),
        reactKey: input.reactKey,
        op: input.op,
        ...(input.effect !== undefined && { effect: input.effect }),
        at: d.now(),
      };
      const t: Tap = { p, state: 'A2', restored: false };
      byId.set(p.clientReactId, t);
      chatOf(p.convId).taps.push(t);
      enter(t, 'A2');
      d.changed(p.convId, keyOf(t));
      tickFor(p.convId);
      return p.clientReactId;
    },

    ack(convId, a) {
      const c = chats.get(convId);
      if (!c) return;
      if (a.status === 'rate_limited' || a.status === 'retry') {
        if (!c.inflight) return; // a late whole-batch answer for a batch already timed out
        c.inflight.cancel();
        c.inflight = undefined;
        fail(convId, a.status === 'rate_limited' ? a.retryAfterMs : undefined);
        return;
      }
      const inflight = c.inflight;
      const answered = new Set(a.items.map((i) => i.clientReactId));
      for (const item of a.items) {
        const t = byId.get(item.clientReactId);
        if (!t || t.p.convId !== convId) continue; // already done (my event came first): nothing to do
        if (item.status === 'rejected') {
          finish(t, "A6'");
          continue;
        }
        d.pending.remove([t.p.clientReactId]);
        if (item.rev !== undefined) t.rev = item.rev;
        enter(t, 'A6');
        if (t.rev !== undefined && t.p.serverId !== null && d.savedRev(convId, t.p.serverId) >= t.rev) finish(t, 'A7');
      }
      if (!inflight || ![...inflight.ids].some((id) => answered.has(id))) return; // a stale ACK
      inflight.cancel();
      c.inflight = undefined;
      c.fails = 0;
      // A tap the ACK did not mention is still unknown to us: keep it and resend it with the same id.
      if (c.taps.some((t) => t.state === 'A5')) fail(convId);
      else if (c.taps.some((t) => SENDABLE.has(t.state))) tickFor(convId);
    },

    saved(convId, serverId, rev, opIds) {
      const c = chats.get(convId);
      if (!c) return;
      const mine = new Set(opIds);
      for (const t of [...c.taps]) {
        const byOp = mine.has(t.p.clientReactId);
        const byRev = t.state === 'A6' && t.p.serverId === serverId && t.rev !== undefined && rev >= t.rev;
        if (byOp || byRev) finish(t, 'A7', rev);
      }
    },

    messageAcked(clientMsgId, serverId) {
      d.pending.mapMessage(clientMsgId, serverId);
      const convs = new Set<number>();
      for (const t of byId.values()) {
        if (t.p.clientMsgId !== clientMsgId || t.p.serverId !== null) continue;
        t.p = { ...t.p, serverId };
        convs.add(t.p.convId);
      }
      for (const convId of convs) tickFor(convId);
    },

    online() {
      connected = true;
      synced = false; // reconnect: getDifference first (A5b → A5 only after caughtUp)
    },

    offline() {
      connected = false;
      synced = false;
      for (const c of chats.values()) {
        stopTimers(c);
        c.fails = 0; // offline time is not a failure
        park(c);
      }
    },

    caughtUp() {
      const wasReady = connected && synced;
      connected = true;
      synced = true;
      for (const [convId, c] of chats) {
        if (!wasReady) {
          c.retry?.();
          c.retry = undefined;
          c.fails = 0;
          requeue(c);
        }
        expire(c);
        flush(convId);
      }
    },

    restart() {
      const touched = new Map<string, [number, string]>();
      for (const p of d.pending.load(d.now())) {
        if (byId.has(p.clientReactId)) continue;
        const t: Tap = { p, state: 'A8', restored: true };
        byId.set(p.clientReactId, t);
        chatOf(p.convId).taps.push(t);
        enter(t, 'A8');
        touched.set(`${p.convId}|${keyOf(t)}`, [p.convId, keyOf(t)]);
      }
      for (const [convId, key] of touched.values()) d.changed(convId, key);
      // Normally restart comes before the first caughtUp. If the lane is already caught up, A8 → A4 now.
      if (connected && synced) {
        for (const [convId, c] of chats) {
          requeue(c);
          flush(convId);
        }
      }
    },

    overlay(convId, msgKey) {
      const out: OverlayEntry[] = [];
      for (const t of chats.get(convId)?.taps ?? []) {
        if (t.restored || !OVERLAY_STATES.has(t.state) || keyOf(t) !== msgKey) continue;
        const last = out.at(-1);
        if (t.p.op === 'add' && last?.op === 'add' && last.reactKey === t.p.reactKey) last.delta += 1;
        else out.push({ reactKey: t.p.reactKey, op: t.p.op, delta: t.p.op === 'add' ? 1 : 0 });
      }
      return out;
    },

    sendingMark(convId, msgKey) {
      return (chats.get(convId)?.taps ?? []).some((t) => t.restored && keyOf(t) === msgKey);
    },

    state(clientReactId) {
      return byId.get(clientReactId)?.state;
    },

    dispose() {
      for (const c of chats.values()) {
        stopTimers(c);
        c.tick?.();
        c.tick = undefined;
      }
    },
  };
}
