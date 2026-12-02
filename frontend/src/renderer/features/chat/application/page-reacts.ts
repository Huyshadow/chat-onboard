// The Page's side of reactions: it owns the sender lane and pending_reacts, hands REACT batches to the chat process (which
// relays them), hears what the chat process tells it (ACKs, connection, my message ACKed) and draws a message's reactions as
// the database set with the lane's overlay on top. The overlay is the only place a tap shows before the store has it; it goes
// when the page has read the ACK's rev (or the ACK found a newer state), never by a rollback.

import type { ChatViewReacts, ReactEvent, ReactOpWire, ReactView } from '@shared/domain/chat-view';
import { createPendingReacts, pendingReactsKey, type PendingReacts, type PendingReactsStorage } from './pending-reacts';
import { createReactAttention, type ReactAttention, type UnreadReaction } from './react-attention';
import { createReactLane, type OverlayEntry, type ReactLane } from './react-lane';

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
  transmit(convId: number, ops: ReactOpWire[]): void;
  /** The priority pull of the open chats, run before the lane resends after a reconnect or a start (the receiver's; absent: nothing to pull). */
  pull?(): Promise<void>;
  /** What the Page shows (open chat, messages in view): the chat process pulls their reactions (the receiver's R2). Absent: nothing pulled. */
  view?(v: ReactView): void;
  /** [0, 1) for the backoff jitter; absent: Math.random. */
  random?(): number;
  /** The author's pill played an unplayed tap through `rev`: the device keeps it (spec 5.6). */
  markPlayed?(convId: number, serverId: number, rev: number): void;
  /** My local seen marker of the reactions of my messages (C5 → C6, Mark all read: `items` absent): the chat process writes it; no frame goes out. */
  read?(convId: number, items?: { serverId: number; rev: number }[]): void;
  /** C3 (spec 6.6): shows a notification when the platform allows it; false when not (the message stays unread, C2). Absent: never. */
  notify?(n: UnreadReaction): boolean;
  /** The window is visible and focused (C4 needs it). Absent: always active. */
  windowActive?(): boolean;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  newId(): string;
}

/** What a tap is: an `add` names its react; a `clear` with a react removes that one, without one all of mine on the message. */
export interface PageTap {
  reactKey: string | null;
  op: 'add' | 'clear';
  effect?: 'big';
}

export interface PageReacts {
  /** Who is signed in on this device (null: signed out). Signing out clears this user's pending_reacts (G2). */
  identity(who: { user: string; device: string } | null): void;
  /** The chat state the window shows: `online` means a getDifference loop has ended (the engine says so by going online). */
  connection(state: string): void;
  /** What the chat process told the lane. */
  event(e: ReactEvent): void;
  /** +1 at once with a new client_react_id. False when there is nowhere to send it (no server_id and not my own message). */
  tap(m: MessageRef, t: PageTap): boolean;
  /** The messages the window holds: an op kept for my message that was ACKed since leaves the wait for its server_id. */
  observe(messages: readonly MessageRef[]): void;
  /** The database set (null: none stored) of a message, at `dbRev`, with the lane's overlay and marks on top. */
  view(m: MessageRef, db: ChatViewReacts | undefined, dbRev: number | undefined): ChatViewReacts | undefined;
  /** The receiver's side (C2–C6): notify, seen, play once, read, Mark all read. */
  readonly attention: ReactAttention;
  /** A tapped notification asks to show this chat on a message. */
  subscribeOpen(listener: (convId: number, serverId: number) => void): () => void;
  /** The chat the window shows and the messages in view (null: the chat closed). The receiver pulls these (stale ones too). */
  viewing(convId: number, serverIds: readonly number[] | null): void;
  /** The pill played the unplayed tap through `rev`. */
  played(convId: number, serverId: number, rev: number): void;
  /** A message's drawing changed in this chat (overlay, sending mark, unplayed). */
  subscribe(listener: (convId: number) => void): () => void;
  dispose(): void;
}

const UP = new Set(['syncing', 'online']);
const revKey = (convId: number, serverId: number) => `${convId}:${serverId}`;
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
  // What I have on each message, for the merge ("clear with nothing to remove is dropped"): the rows the page read from the store
  // and the `mine` of the ACKs, each at its rev, so an older answer never replaces a newer one.
  const mineByMsg = new Map<string, { rev: number; emojis: Set<string> }>();
  const setMine = (convId: number, serverId: number, rev: number, emojis: Iterable<string>) => {
    const k = revKey(convId, serverId);
    const held = mineByMsg.get(k);
    if (held && held.rev > rev) return;
    mineByMsg.set(k, { rev, emojis: new Set(emojis) });
  };
  // view() reads the lane's overlay after telling it what the page read; the lane's own "changed" must not notify from inside a render.
  let inView = 0;
  // The newest tap by another member not played yet, by message. Live only: a restart does not replay it.
  const unplayed = new Map<string, { reactKey: string; rev: number; effect?: 'big' }>();
  // The newest rev this Page has played per message (R5): a pull that jumps 5 to 7 plays 7 once, and never 6.
  const playedRevs = new Map<string, number>();
  // What the window shows, for the receiver's pulls; sent when it changes.
  const shown = new Map<number, number[]>();
  let shownSent = '';
  const sendView = () => {
    if (!d.view) return;
    const open = [...shown.keys()];
    const visible: Record<number, number[]> = {};
    for (const [conv, ids] of shown) visible[conv] = ids;
    const view: ReactView = { active: open.at(-1) ?? null, open, visible };
    const key = JSON.stringify(view);
    if (key === shownSent) return;
    shownSent = key;
    d.view(view);
  };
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

  // The store's verdict on an ACK's messages comes with the `ack` event; the lane asks for it in the same tick it is handed the ACK.
  let appliedNow: Map<number, boolean> | undefined;
  let started = false;

  /** The connection is up (and, for a first time, so is this lane): app start, or a reconnect. */
  const connectLane = () => {
    if (!lane) return;
    if (started) void lane.onReconnect();
    else {
      started = true;
      void lane.onAppStart();
    }
  };

  const startLane = (me: { user: string; device: string }) => {
    const store = createPendingReacts(d.storage, pendingReactsKey(me.user, me.device));
    pending = store;
    started = false;
    lane = createReactLane({
      pending: store,
      now: d.now,
      random: d.random ?? Math.random,
      setTimer: d.schedule,
      // A batch is only handed over while the connection is up; otherwise the lane retries on its backoff.
      transmit: (convId, ops) => {
        if (!up) return false;
        d.transmit(convId, ops);
        return true;
      },
      mine: (convId, serverId) => mineByMsg.get(revKey(convId, serverId))?.emojis ?? new Set<string>(),
      applyAck: (_convId, msgs) => Promise.resolve(msgs.map((m) => ({ msg: m.msg, applied: appliedNow?.get(m.msg) ?? true }))),
      pull: () => d.pull?.() ?? Promise.resolve(),
      overlayChanged: (convId) => { if (inView === 0) notify(convId); },
      newId: d.newId,
    });
    if (up) connectLane();
    else lane.onDisconnect();
  };

  const stopLane = () => {
    lane?.dispose();
    lane = null;
    pending = null;
  };

  /** My own message is found by its client_msg_id too (it keeps it after the ACK); somebody else's only by server_id. */
  const clientIdOf = (m: MessageRef) => (m.mine && m.clientMsgId !== null ? m.clientMsgId : undefined);

  return {
    identity(next) {
      if (next?.user === who?.user && next?.device === who?.device) return;
      const old = who;
      who = next;
      if (old) {
        // Signed out (or another account): this user's pending ops are not ours to keep.
        pending?.clear();
        stopLane();
        unplayed.clear();
        playedRevs.clear();
        shown.clear();
        shownSent = '';
        attention.clear();
        mineByMsg.clear();
      }
      if (next) startLane(next);
      // Every overlay and mark of the old session goes: tell whoever draws.
      if (old) notify(0);
    },

    connection(state) {
      const now = UP.has(state);
      if (now === up) return;
      up = now;
      if (!lane) return;
      if (now) connectLane();
      else lane.onDisconnect();
    },

    event(e) {
      switch (e.type) {
        case 'ack': {
          if (!lane) return;
          // What I have on each message after an OK answer, for the next merge (the rev rule keeps an older answer out).
          if (e.ack.status === 'OK') for (const m of e.ack.msgs) setMine(e.ack.conv, m.msg, m.rev, m.mine);
          appliedNow = e.applied ? new Map(e.applied.map((a) => [a.msg, a.applied])) : undefined;
          // The lane asks the store's verdict (appliedNow) in the first tick of onAck: it is only valid for this call.
          const done = lane.onAck(e.ack);
          appliedNow = undefined;
          void done;
          return;
        }
        case 'saved': {
          // Another member's newest add is what my pill plays (spec 5.6); my own taps and clears are not played.
          const mineBy = who?.user;
          for (const op of e.ops) {
            if (op.user === mineBy || op.op !== 'add' || op.reactKey === null) continue;
            const k = revKey(e.convId, e.serverId);
            if (op.rev > (unplayed.get(k)?.rev ?? 0)) unplayed.set(k, { reactKey: op.reactKey, rev: op.rev, ...(op.effect && { effect: op.effect }) });
          }
          notify(e.convId);
          return;
        }
        case 'reactsApplied': {
          // R5 / R6: a pull stored newer states. An emoji that went up plays once, at the newest rev, when that rev was not played yet;
          // a clear (nothing added) or an older rev never plays. The SIGNAL's big effect rides along (D4).
          for (const a of e.applied) {
            const k = revKey(a.conv, a.serverId);
            const reactKey = a.added.at(-1);
            if (reactKey === undefined || a.rev <= (playedRevs.get(k) ?? 0)) continue;
            if (a.rev > (unplayed.get(k)?.rev ?? 0)) unplayed.set(k, { reactKey, rev: a.rev, ...(a.effect && { effect: a.effect }) });
          }
          for (const conv of new Set(e.applied.map((a) => a.conv))) notify(conv);
          return;
        }
        case 'state':
          // The store's diff said what this saved set means for my message (G13): C2 unread, or not (C6, removed, my own).
          attention.state(e);
          return;
        case 'caughtUp':
          // A getDifference loop ended: the engine is online. A window opened late learns it here.
          if (!up) {
            up = true;
            connectLane();
          }
          return;
        case 'messageAcked':
          lane?.messageAcked(e.clientMsgId, e.serverId);
          return;
      }
    },

    tap(m, t) {
      if (!lane || (m.seq === null && !(m.mine && m.clientMsgId !== null))) return false;
      lane.tap({
        conv: m.convId, serverId: m.seq, ...(clientIdOf(m) !== undefined && { clientMsgId: clientIdOf(m)! }),
        op: t.op, ...(t.reactKey !== null && { emoji: t.reactKey }), ...(t.effect && { effect: t.effect }),
      });
      return true;
    },

    observe(messages) {
      if (!lane) return;
      for (const m of messages) if (m.mine && m.seq !== null && m.clientMsgId !== null) lane.messageAcked(m.clientMsgId, m.seq);
    },

    view(m, db, dbRev) {
      const clientId = clientIdOf(m);
      if (m.seq !== null && dbRev !== undefined) {
        // What the page read is what the store holds: it clears the ACKed overlay up to that rev and is what I have on the message.
        if (who) setMine(m.convId, m.seq, dbRev, (db?.rows ?? []).filter((r) => r.userId === who!.user).map((r) => r.reactKey));
        inView += 1;
        try {
          lane?.observed(m.convId, m.seq, dbRev);
        } finally {
          inView -= 1;
        }
      }
      const entries = lane?.overlay(m.convId, m.seq, clientId) ?? [];
      const sending = lane?.sendingMark(m.convId, m.seq, clientId) ?? false;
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

    viewing(convId, serverIds) {
      if (serverIds === null) shown.delete(convId);
      else {
        // The newest 200 are what a request may name; the active chat is the one shown last.
        shown.delete(convId);
        shown.set(convId, serverIds.slice(-200));
      }
      sendView();
    },

    played(convId, serverId, rev) {
      const k = revKey(convId, serverId);
      playedRevs.set(k, Math.max(playedRevs.get(k) ?? 0, rev));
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
