// The Page's side of reactions (§6.5, §8.5): it owns the sender lane and pending_reacts, hands REACT batches to the chat
// process (which relays them), hears what the chat process tells it (ACKs, saved sets, caught up, my message ACKed) and
// draws a message's reactions as the database set with the lane's overlay on top. The overlay is the only place a tap shows
// before it is saved (A2); it goes by client_react_id or by rev (D1), never by a rollback.

import type { ChatViewReacts, ReactEvent, ReactTap } from '@shared/domain/chat-view';
import { createPendingReacts, pendingReactsKey, type PendingReacts, type PendingReactsStorage, type PendingTap } from './pending-reacts';
import { createReactAttention, type ReactAttention, type UnreadReaction } from './react-attention';
import { createReactLane, reactMsgKey, type OverlayEntry, type ReactLane, type TapInput } from './react-lane';

/** Where a tap goes: a sent message by its server_id, my own by its client_msg_id too (it keeps it after the ACK). */
export interface MessageRef {
  convId: number;
  /** null while the message is not ACKed yet (F7). */
  seq: number | null;
  clientMsgId: string | null;
  mine: boolean;
}

export interface PageReactsDeps {
  /** The Page's localStorage; null when it is blocked or missing (pending_reacts then lives in memory only). */
  storage: PendingReactsStorage | null;
  /** One REACT batch for the chat process (fire and forget: the answer is an `ack` event). */
  transmit(convId: number, items: ReactTap[]): void;
  /** The author's pill played an unplayed tap through `rev`: the device keeps it (spec 5.6). */
  markPlayed?(convId: number, serverId: number, rev: number): void;
  /** My READ of the reactions of my messages (C5 → C6, Mark all read: `items` absent): the chat process writes it and sends REACT_READ. */
  read?(convId: number, items?: { serverId: number; rev: number }[]): void;
  /** C3 (spec 6.6): shows a notification when the platform allows it; false when not (the message stays unread, C2). Absent: never. */
  notify?(n: UnreadReaction): boolean;
  /** The window is visible and focused (C4 needs it). Absent: always active. */
  windowActive?(): boolean;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  newId(): string;
}

export interface PageReacts {
  /** Who is signed in on this device (null: signed out). Signing out clears this user's pending_reacts (G2). */
  identity(who: { user: string; device: string } | null): void;
  /** The chat state the window shows: `online` means a getDifference loop has ended (the engine says so by going online). */
  connection(state: string): void;
  /** What the chat process told the lane. */
  event(e: ReactEvent): void;
  /** A0/A1 → A2: +1 at once with a new client_react_id. False when there is nowhere to send it (no server_id and not my own message). */
  tap(m: MessageRef, t: Pick<TapInput, 'reactKey' | 'op' | 'effect'>): boolean;
  /** The messages the window holds: a tap kept for my message that was ACKed since leaves the F7 gate. */
  observe(messages: readonly MessageRef[]): void;
  /** The database set (null: none stored) of a message, at `dbRev`, with the lane's overlay and marks on top. */
  view(m: MessageRef, db: ChatViewReacts | undefined, dbRev: number | undefined): ChatViewReacts | undefined;
  /** The receiver's side (C2–C6): notify, seen, play once, read, Mark all read. */
  readonly attention: ReactAttention;
  /** A tapped notification asks to show this chat on a message. */
  subscribeOpen(listener: (convId: number, serverId: number) => void): () => void;
  /** The pill played the unplayed tap through `rev`. */
  played(convId: number, serverId: number, rev: number): void;
  /** A message's drawing changed in this chat (overlay, sending mark, unplayed). */
  subscribe(listener: (convId: number) => void): () => void;
  dispose(): void;
}

const UP = new Set(['syncing', 'online']);
/** A landed tap is drawn at most this long while the page waits to read its rev (the read normally follows in well under a second). */
const HOLD_MS = 5_000;
const revKey = (convId: number, serverId: number) => `${convId}:${serverId}`;
/** The overlay of taps that are no longer in the lane, in the shape the lane gives (consecutive adds of one react sum). */
function overlayOf(taps: readonly PendingTap[]): OverlayEntry[] {
  const out: OverlayEntry[] = [];
  for (const t of taps) {
    const last = out.at(-1);
    if (t.op === 'add' && last?.op === 'add' && last.reactKey === t.reactKey) last.delta += 1;
    else out.push({ reactKey: t.reactKey, op: t.op, delta: t.op === 'add' ? 1 : 0 });
  }
  return out;
}
const sortRows = (a: { userId: string; reactKey: string }, b: { userId: string; reactKey: string }) =>
  a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0;

/** The stored rows with my taps on their way applied in tap order: an add counts +n for my react, a clear drops all of mine. */
function withOverlay(rows: ChatViewReacts['rows'], me: string, entries: readonly OverlayEntry[]): ChatViewReacts['rows'] {
  const counts = new Map(rows.map((r) => [`${r.userId}\0${r.reactKey}`, { ...r }]));
  for (const e of entries) {
    if (e.op === 'clear') {
      for (const [k, r] of counts) if (r.userId === me) counts.delete(k);
    } else if (e.reactKey !== null) {
      const k = `${me}\0${e.reactKey}`;
      const row = counts.get(k);
      if (row) row.count += e.delta;
      else counts.set(k, { userId: me, reactKey: e.reactKey, count: e.delta });
    }
  }
  return [...counts.values()].sort(sortRows);
}

export function createPageReacts(d: PageReactsDeps): PageReacts {
  const listeners = new Set<(convId: number) => void>();
  const notify = (convId: number) => { for (const l of listeners) l(convId); };
  // What the Page knows of each message's saved rev: from the chat process's saved events and the rows it reads (D1).
  const revs = new Map<string, number>();
  const raise = (convId: number, serverId: number, rev: number) => {
    const k = revKey(convId, serverId);
    if (rev > (revs.get(k) ?? 0)) revs.set(k, rev);
  };
  // The newest tap by another member not played yet, by message. Live only: a restart does not replay it.
  const unplayed = new Map<string, { reactKey: string; rev: number; effect?: 'big' }>();
  // Taps whose event was saved, drawn until the page has read a set at their rev: by "conv|message key".
  const held = new Map<string, { rev: number; tap: PendingTap; at: number }[]>();
  const holdKey = (convId: number, msgKey: string) => `${convId}|${msgKey}`;
  const openers = new Set<(convId: number, serverId: number) => void>();
  // The receiver (spec 6.6): what the chat process says about the reactions of my messages, and what the Page does about it.
  const attention = createReactAttention({
    now: d.now,
    notify: (n) => d.notify?.(n) ?? false,
    windowActive: () => d.windowActive?.() ?? true,
    sendRead: (convId, items) => d.read?.(convId, items),
    markPlayed: (convId, serverId, rev) => d.markPlayed?.(convId, serverId, rev),
    // Read elsewhere, removed or Mark all read: the animation this Page was holding for it never plays.
    dropPlay: (convId, serverId) => { if (unplayed.delete(revKey(convId, serverId))) notify(convId); },
    openChat: (convId, serverId) => { for (const l of [...openers]) l(convId, serverId); },
    changed: (convId) => notify(convId),
  });
  let who: { user: string; device: string } | null = null;
  let pending: PendingReacts | null = null;
  let lane: ReactLane | null = null;
  let up = false;

  const startLane = (me: { user: string; device: string }) => {
    const store = createPendingReacts(d.storage, pendingReactsKey(me.user, me.device));
    pending = store;
    lane = createReactLane({
      pending: store,
      transmit: (convId, items) => d.transmit(convId, items.map((t): ReactTap => ({
        clientReactId: t.clientReactId, reactKey: t.reactKey, op: t.op, ...(t.effect && { effect: t.effect }), serverId: t.serverId!,
      }))),
      savedRev: (convId, serverId) => revs.get(revKey(convId, serverId)) ?? 0,
      changed: (convId) => notify(convId),
      landed: (tap, rev) => {
        if (rev === undefined) return;
        const k = holdKey(tap.convId, reactMsgKey(tap.serverId, tap.clientMsgId));
        held.set(k, [...(held.get(k) ?? []), { rev, tap, at: d.now() }]);
      },
      schedule: d.schedule, now: d.now, newId: d.newId,
    });
    // A8: the taps the last run left in pending_reacts: no +1, "sending…"; they go after the first caughtUp.
    lane.restart();
    if (up) lane.online();
  };

  const stopLane = () => {
    lane?.dispose();
    lane = null;
    pending = null;
  };

  const keyOf = (m: MessageRef) => reactMsgKey(m.seq, m.mine && m.clientMsgId !== null ? m.clientMsgId : undefined);

  return {
    identity(next) {
      if (next?.user === who?.user && next?.device === who?.device) return;
      const old = who;
      who = next;
      if (old) {
        // Signed out (or another account): this user's pending taps are not ours to keep (G2).
        pending?.clear();
        stopLane();
        unplayed.clear();
        attention.clear();
        revs.clear();
        held.clear();
      }
      if (next) startLane(next);
      // Every overlay and mark of the old session goes: tell whoever draws.
      if (old) notify(0);
    },

    connection(state) {
      const now = UP.has(state);
      if (now === up) {
        // A getDifference loop has ended before the lane existed here (a window opened late): `online` says so.
        if (now && state === 'online') lane?.caughtUp();
        return;
      }
      up = now;
      if (!lane) return;
      if (now) {
        lane.online();
        if (state === 'online') lane.caughtUp();
      } else lane.offline();
    },

    event(e) {
      switch (e.type) {
        case 'ack':
          lane?.ack(e.convId, {
            ...(e.status && { status: e.status }), ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }),
            items: e.items.map((i) => ({ clientReactId: i.clientReactId, status: i.status, ...(i.rev !== undefined && { rev: i.rev }) })),
          });
          return;
        case 'saved': {
          raise(e.convId, e.serverId, e.rev);
          // Another member's newest add is what my pill plays (spec 5.6); my own taps and clears are not played.
          const mineBy = who?.user;
          for (const op of e.ops) {
            if (op.user === mineBy || op.op !== 'add' || op.reactKey === null) continue;
            const k = revKey(e.convId, e.serverId);
            if (op.rev > (unplayed.get(k)?.rev ?? 0)) unplayed.set(k, { reactKey: op.reactKey, rev: op.rev, ...(op.effect && { effect: op.effect }) });
          }
          if (lane) lane.saved(e.convId, e.serverId, e.rev, e.ops.map((o) => o.clientReactId));
          notify(e.convId);
          return;
        }
        case 'state':
          // The store's diff said what this saved set means for my message (G13): C2 unread, or not (C6, removed, my own).
          attention.state(e);
          return;
        case 'caughtUp':
          if (!up) {
            up = true;
            lane?.online();
          }
          lane?.caughtUp();
          return;
        case 'messageAcked':
          lane?.messageAcked(e.clientMsgId, e.serverId);
          return;
      }
    },

    tap(m, t) {
      if (!lane || (m.seq === null && !(m.mine && m.clientMsgId !== null))) return false;
      lane.tap({
        convId: m.convId, serverId: m.seq, ...(m.mine && m.clientMsgId !== null && { clientMsgId: m.clientMsgId }),
        reactKey: t.reactKey, op: t.op, ...(t.effect && { effect: t.effect }),
      });
      return true;
    },

    observe(messages) {
      if (!lane) return;
      for (const m of messages) if (m.mine && m.seq !== null && m.clientMsgId !== null) lane.messageAcked(m.clientMsgId, m.seq);
    },

    view(m, db, dbRev) {
      if (m.seq !== null && dbRev !== undefined) raise(m.convId, m.seq, dbRev);
      const key = keyOf(m);
      // Taps whose event is saved stay drawn until this read has their rev (or HOLD_MS passed).
      const hk = holdKey(m.convId, key);
      const waiting = (held.get(hk) ?? []).filter((h) => h.rev > (dbRev ?? 0) && d.now() - h.at < HOLD_MS);
      if (waiting.length > 0) held.set(hk, waiting);
      else held.delete(hk);
      const entries = [...overlayOf(waiting.map((h) => h.tap)), ...(lane?.overlay(m.convId, key) ?? [])];
      const sending = lane?.sendingMark(m.convId, key) ?? false;
      const play = m.seq === null ? undefined : unplayed.get(revKey(m.convId, m.seq));
      const unreadRev = m.seq === null ? null : attention.unreadRev(m.convId, m.seq);
      if (!db && entries.length === 0 && !sending && !play) return undefined;
      const rows = who && entries.length > 0 ? withOverlay(db?.rows ?? [], who.user, entries) : (db?.rows ?? []);
      return {
        rows, pending: entries.length > 0, failed: false,
        ...(sending && { sending: true }),
        ...(play && { unplayed: play }),
        ...(unreadRev !== null && { unread: { rev: unreadRev } }),
      };
    },

    attention,

    subscribeOpen(listener) {
      openers.add(listener);
      return () => { openers.delete(listener); };
    },

    played(convId, serverId, rev) {
      const k = revKey(convId, serverId);
      const held = unplayed.get(k);
      // A play of an older rev leaves a newer tap alone.
      if (held && rev >= held.rev) {
        unplayed.delete(k);
        notify(convId);
      }
      d.markPlayed?.(convId, serverId, rev);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    dispose() {
      stopLane();
      attention.clear();
      listeners.clear();
      openers.clear();
    },
  };
}
