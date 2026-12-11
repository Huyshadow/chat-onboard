// The Page's side of reactions: it owns the sender lane and pending_reacts, hands REACT batches to the chat process (which
// relays them), hears what the chat process tells it (ACKs, connection, my message ACKed) and draws a message's reactions as
// the database set with the lane's overlay on top. The overlay is the only place a tap shows before the store has it; it goes
// when the page has read the message at (or past) the ACK's log seq, never by a rollback.

import type { ChatViewReacts, ReactEvent, ReactOpWire, ReactView } from '@shared/domain/chat-view';
import type { ReactObserver } from '@shared/observe/event';
import { createPendingReacts, pendingReactsKey, type PendingReacts, type PendingReactsStorage } from './pending-reacts';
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
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  /** Tests only: pins the client_react_id; the lane otherwise makes `<device>-<tap ms>-<counter>`. */
  newId?(): string;
  /** The test harness's observer (built only for ?observe=1); the lane emits its action events to it. */
  observe?: ReactObserver;
  /** Harness only (given while observing): a pull applied a change that a SIGNAL (reaching the chat process at `at`) announced; `effect` says its big effect rides along. */
  signalSeen?(conv: number, msg: number, at: number, effect: boolean): void;
  /** Runs `cb` after the next paint (the harness's hook, given only while observing): the lane stamps `t_paint_optimistic` / `t_paint_ack` with it. */
  afterPaint?(cb: () => void): void;
}

/** What a tap is: an `add` names its react; a `clear` with a react removes that one, without one all of mine on the message. */
export interface PageTap {
  reactKey: string | null;
  op: 'add' | 'clear';
  effect?: 'big';
  /** Where the tap came from, for the harness only. */
  source?: string;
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
  /** The chat the window shows and the messages in view (null: the chat closed). The receiver pulls these (stale ones too). */
  viewing(convId: number, serverIds: readonly number[] | null): void;
  /** The pill played the unplayed tap through `rev`. */
  played(convId: number, serverId: number, rev: number): void;
  /** The lane's queue depth (pending, inflight), for the harness's queue panel; zeros before the lane runs. */
  queue(): { pending: number; inflight: number };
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
      for (const [k, r] of counts) if (r.userId === me && (e.reactKey === null || r.reactKey === e.reactKey)) counts.delete(k);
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
  // What I have on each message, for the merge ("clear with nothing to remove is dropped") and a clear's amount hint: the rows the page
  // read from the store, each at its rev (the seq of the last log row applied), so an older read never replaces a newer one.
  const mineByMsg = new Map<string, { rev: number; emojis: Set<string>; counts: Map<string, number> }>();
  const setMine = (convId: number, serverId: number, rev: number, taps: ReadonlyMap<string, number>) => {
    const k = revKey(convId, serverId);
    const held = mineByMsg.get(k);
    if (held && held.rev > rev) return;
    mineByMsg.set(k, { rev, emojis: new Set(taps.keys()), counts: new Map(taps) });
  };
  // view() reads the lane's overlay after telling it what the page read; the lane's own "changed" must not notify from inside a render.
  let inView = 0;
  // The newest tap by another member not played yet, by message. Live only: a restart does not replay it.
  const unplayed = new Map<string, { reactKey: string; rev: number; effect?: 'big'; at: number }>();
  // The newest rev this Page has played per message (R5): a pull that jumps 5 to 7 plays 7 once, and never 6.
  const playedRevs = new Map<string, number>();
  // R4: the newest pulled state per message that the store may not have written yet. It stands in for the database set until the
  // page reads that rev (or a newer one) from the store, then it goes; it never plays (that waits for `reactsApplied`).
  const pulledByMsg = new Map<string, { rev: number; rows: ChatViewReacts['rows'] }>();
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
  let who: { user: string; device: string } | null = null;
  let pending: PendingReacts | null = null;
  let lane: ReactLane | null = null;
  let up = false;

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
      mineCount: (convId, serverId, emoji) => mineByMsg.get(revKey(convId, serverId))?.counts.get(emoji) ?? 0,
      pull: () => d.pull?.() ?? Promise.resolve(),
      overlayChanged: (convId) => { if (inView === 0) notify(convId); },
      device: me.device,
      ...(d.newId && { newId: d.newId }),
      ...(d.observe && { observe: d.observe, ...(d.afterPaint && { afterPaint: d.afterPaint }) }),
    });
    lane.hydrate();
    if (up) connectLane();
    else lane.onDisconnect('not_connected');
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
      else lane.onDisconnect(state);
    },

    event(e) {
      switch (e.type) {
        case 'ack': {
          if (!lane) return;
          // An ACK names seqs and no counts: what I have on a message is only what the page reads back from the store.
          lane.onAck(e.ack);
          return;
        }
        case 'reactsPulled': {
          for (const m of e.msgs) {
            const k = revKey(e.conv, m.msg);
            if (m.rev > (pulledByMsg.get(k)?.rev ?? 0)) pulledByMsg.set(k, { rev: m.rev, rows: m.rows });
          }
          if (e.msgs.length > 0) notify(e.conv);
          return;
        }
        case 'reactsApplied': {
          // R5 / R6: a pull stored newer states. An emoji that went up plays once, at the newest rev, when that rev was not played yet;
          // a clear (nothing added) or an older rev never plays. The SIGNAL's big effect rides along (D4).
          // Only a chat with a new animation redraws here: the rows were drawn from `reactsPulled`, and the store's re-read of these
          // messages (the delta after `changed`) draws whatever the write made different. A second redraw per pull costs long tasks.
          const playing = new Set<number>();
          for (const a of e.applied) {
            // Before the rev rule below: a SIGNAL's time is owed to the list row and the play even when this page already has the rev.
            if (a.signalAt !== undefined) d.signalSeen?.(a.conv, a.serverId, a.signalAt, a.effect === 'big');
            const k = revKey(a.conv, a.serverId);
            const reactKey = a.added.at(-1);
            // The newest change is a removal: play nothing, and do not fall back to an older add still waiting (receive rules 2026-12-07).
            if (a.cleared) {
              const held = unplayed.get(k);
              if (held && a.rev > held.rev) {
                unplayed.delete(k);
                playing.add(a.conv);
              }
              continue;
            }
            if (reactKey === undefined || a.rev <= (playedRevs.get(k) ?? 0)) continue;
            if (a.rev > (unplayed.get(k)?.rev ?? 0)) {
              unplayed.set(k, { reactKey, rev: a.rev, ...(a.effect && { effect: a.effect }), at: d.now() });
              playing.add(a.conv);
            }
          }
          for (const conv of playing) notify(conv);
          return;
        }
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
        op: t.op, ...(t.reactKey !== null && { emoji: t.reactKey }), ...(t.effect && { effect: t.effect }), ...(t.source && { source: t.source }),
      });
      return true;
    },

    observe(messages) {
      if (!lane) return;
      for (const m of messages) if (m.mine && m.seq !== null && m.clientMsgId !== null) lane.messageAcked(m.clientMsgId, m.seq);
    },

    view(m, stored, storedRev) {
      const clientId = clientIdOf(m);
      // R4: a pulled state newer than what the page read stands in for the store's set; once the store reaches its rev it goes.
      let db = stored;
      let dbRev = storedRev;
      const pulledKey = m.seq === null ? null : revKey(m.convId, m.seq);
      const pulled = pulledKey === null ? undefined : pulledByMsg.get(pulledKey);
      if (pulled) {
        if (storedRev !== undefined && storedRev >= pulled.rev) pulledByMsg.delete(pulledKey!);
        else {
          db = { rows: pulled.rows, pending: false, failed: false };
          dbRev = pulled.rev;
        }
      }
      if (m.seq !== null && dbRev !== undefined) {
        // What the page read is what the store holds: it clears the ACKed overlay up to that rev and is what I have on the message.
        if (who) setMine(m.convId, m.seq, dbRev, new Map((db?.rows ?? []).filter((r) => r.userId === who!.user).map((r) => [r.reactKey, r.count])));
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
      if (!db && entries.length === 0 && !sending && !play) return undefined;
      const rows = who && entries.length > 0 ? withOverlay(db?.rows ?? [], who.user, entries) : (db?.rows ?? []);
      return {
        rows, pending: entries.length > 0, failed: false,
        ...(sending && { sending: true }),
        ...(play && { unplayed: play }),
      };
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

    queue() {
      return lane?.counts() ?? { pending: 0, inflight: 0 };
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    dispose() {
      stopLane();
      listeners.clear();
    },
  };
}
