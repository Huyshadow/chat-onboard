import type { ReactChange, ReactSnapshot } from '@shared/domain/chat-domain';
import {
  KR1,
  type Actor,
  type AckFrame,
  type ReactRow,
  type ReactsChange,
  type ReactsView,
  type ReactionHarnessClient,
  type RejectFrame,
  type ServerEvent,
  type ServerFrame,
  type WireOp,
} from './frame-contract';
import { messageKey, type FrameStore } from './frame-store';
import { applyChange as applyChangeTo, applySnapshot as applySnapshotTo, emptyReacts, mergeStored, rowsOf, unplayedOf, type MessageReacts } from './react-rows';

/** Runs fn once after ms; the returned function cancels it. */
export type FrameScheduler = (fn: () => void, ms: number) => () => void;

/**
 * Time for the engine. The app passes real time; the harness passes a fake clock with advance/pending, which
 * ready() and quiesce() then step instead of waiting.
 */
export interface FrameClock {
  now(): number;
  schedule: FrameScheduler;
  advance?(ms: number): void;
  pending?(): number;
}

// prunedThrough (RC-30): the server no longer keeps the events up to it, so the page starts past it.
export type EventsReply = { ok: true; events: ServerEvent[]; highWater: number; prunedThrough?: number } | { ok: false };

/**
 * The server as the react engine sees it: a link carrying ops out and replies and live events in, and the
 * catch-up read. The harness spec server implements it directly; the app's adapter maps it onto the chat
 * protocol (REACT_ADD/CLEAR, REACT_ACK/REJECT, EVENT, EVENT_SYNC).
 */
export interface FrameServer {
  connect(actor: Actor, onFrame: (f: ServerFrame) => void, onClose: () => void): { send(op: WireOp): void; close(): void };
  fetchEvents(actor: Actor, req: { convId: string; after: number; through: number; limit: number }, cb: (r: EventsReply) => void): void;
}

export interface FrameEngineDeps {
  actor: Actor;
  server: FrameServer;
  store: FrameStore;
  clock: FrameClock;
  random: () => number;
  // The conversations this client syncs; live events for any other conversation are ignored.
  convIds: string[];
  // The catalogue key of a react id (what counts are kept under), or null for an id it does not know.
  reactKeyOf: (reactId: string) => string | null;
  // RC-30: the events after this conversation's cursor were pruned (the device was away longer than the server
  // keeps them). The engine has moved the cursor past them; the app reloads the counts from message SYNC.
  onEventsPruned?: (convId: string) => void;
  // Another member's change landed on a message whose stored played revision the engine has not seen (no restore()
  // or markPlayed this session): the app reads what the device stored for it and calls restore(). Until then the
  // message shows no unplayed tap, so an old reaction never plays after a restart. Asked on every such change; the
  // app dedupes.
  needStored?: (convId: string, messageSeq: number) => void;
  // Mutants for mutants.stress.ts: each switches on one deliberate bug. Unset, the client is correct.
  flags?: Partial<FrameFlags>;
}

/** Deliberate bugs the harness must catch, one behavior each. */
export interface FrameFlags {
  // Gives each retry a fresh op_id, so a lost ACK turns into a second add.
  retryWithNewId: boolean;
  // Sends every tap as its own op, with no summing and no throttle.
  noCoalesce: boolean;
  // Advances the cursor from an ACK alone, skipping events not yet applied.
  cursorOnAck: boolean;
  // Counts a play for every received and replayed reaction_added event.
  autoplayOnCatchup: boolean;
  // Applies a received change even when its revision is not newer than the row's.
  downgradeRevision: boolean;
  // Compares one revision per message instead of per row (the bug the 15 Nov review found).
  perMessageRevision: boolean;
}

export const NO_FLAGS: FrameFlags = {
  retryWithNewId: false,
  noCoalesce: false,
  cursorOnAck: false,
  autoplayOnCatchup: false,
  downgradeRevision: false,
  perMessageRevision: false,
};

const RETRY_FIRST_MS = 300;
const RETRY_MAX_MS = 5000;
const RETRY_JITTER = 0.2;
// quiesce() steps virtual time and gives up past either bound, so a client that never settles fails instead of hanging.
const QUIESCE_STEP_MS = 100;
const QUIESCE_MAX_MS = 600_000;
const QUIESCE_ROUNDS = 10_000;
const EVENT_PAGE = 50;
// Future events held per conversation while a gap before them is filled; past this the buffer is dropped.
const EVENT_BUFFER_MAX = 1000;
// `through` of a catch-up's first page, whose reply supplies the high-water mark H used by every later page.
const THROUGH_UNKNOWN = Number.MAX_SAFE_INTEGER;

/** A queued op, not sent yet: taps on one react of one message sum into one add. */
type Entry =
  | { kind: 'add'; convId: string; messageSeq: number; reactId: string; reactKey: string; delta: number; effect?: 'big' }
  | { kind: 'clear'; convId: string; messageSeq: number };

/** The op on the wire, waiting for its answer; resent unchanged (same op_id) until it comes. */
interface InFlight {
  entry: Entry;
  op: WireOp;
  attempts: number;
}

/**
 * Per-message send state: its queued ops, the one in flight, and its throttle. One op in flight and one send
 * every frameOpThrottleMs per message (KR2 on a message); taps on other messages do not wait (KR3). Whether the
 * limit should be per user instead is open with the PO; the server's per-session bucket bounds a whole device.
 */
interface Lane {
  convId: string;
  messageSeq: number;
  queue: Entry[];
  inFlight: InFlight | null;
  sentAt: number;
  timer: (() => void) | null;
}

/** Per-conversation receive state (a contiguous event cursor). */
interface ConvSync {
  convId: string;
  // Mirrors the stored cursor: the last event applied, with every event before it applied.
  cursor: number;
  // Events past cursor + 1, by event_seq, held until the gap before them is filled.
  buffer: Map<number, ServerEvent>;
  // Highest event_seq known to exist (live events and fetch replies' high-water marks).
  target: number;
  // The open catch-up's fixed high-water mark H: its pages are fetched through H and it ends once the
  // events through H are held. Null when no catch-up is open, or until its first page reply sets H.
  through: number | null;
  fetching: boolean;
  // A fetch or a store write failed, or a page made no progress: nothing applies until the catch-up is re-run
  // (by the retry timer while the link is up, or by the next connect).
  paused: boolean;
  retry: (() => void) | null;
  retries: number;
}

type Link = ReturnType<FrameServer['connect']>;

/** The react engine: the harness client contract, plus what the app feeds it from outside the react path. */
export type FrameEngine = ReactionHarnessClient & {
  crashAndRestart(): void;
  /** A message seen in history, with every member's counts at `rev`: stored like a history set. */
  observeMessage(convId: string, messageSeq: number, rows: ReactSnapshot['rows'], rev: number): void;
  /**
   * What the device stored for a message, read with its history page: merged under what the engine holds (nothing is
   * written back), so the view and later taps carry every member's counts after a reload.
   */
  restore(convId: string, messageSeq: number, stored: MessageReacts): void;
  /**
   * Starts syncing a conversation the app just learned of, from `cursor` (its stored event cursor) unless the
   * store already holds one. With a link up, its catch-up starts at once.
   */
  addConversation(convId: string, cursor: number): void;
};

/** The change an EVENT (or the ACK standing for it) makes, or null for one that changes no count. */
function changeOf(e: ServerEvent): ReactChange | null {
  if (e.is_noop || e.kind === 'message_created') return null;
  const base = { seq: Number(e.message_seq), userId: e.actor_user_id, rev: Number(e.revision) };
  if (e.kind === 'reactions_cleared') return { kind: 'clear', ...base };
  if (e.react_key === null) return null;
  return { kind: 'set', ...base, reactKey: e.react_key, count: Number(e.count) };
}

/**
 * The multi-react client (MR-1, Notion "Multi-react redesign"), correct by the harness spec:
 *   - Send: taps sum per message and react; one op in flight per message, at most one every frameOpThrottleMs; a
 *     lost answer is resent with the same op_id; taps made meanwhile go in the next op, with a new op_id. A clear
 *     drops the message's unsent taps and is sent only once the op in flight there is answered.
 *   - Show: the server's absolute counts, with my unanswered taps added on top (pending).
 *   - Receive: events strictly in event_seq order from a stored cursor, each change kept per row (react-rows);
 *     catch-up by pages through a fixed high-water mark. An ACK applies its count at once but moves the cursor
 *     only when it is the next event.
 * All logic runs synchronously inside calls, timer callbacks and link callbacks; only ready() and quiesce() await.
 */
export function createFrameEngine(d: FrameEngineDeps): FrameEngine {
  const { actor, server, store, clock, random, reactKeyOf } = d;
  const convIds = [...d.convIds];
  const flags: FrameFlags = { ...NO_FLAGS, ...d.flags };
  const listeners = new Set<(c: ReactsChange) => void>();
  let wireFrames = 0;
  let playCalls = 0;
  let online = true;
  let started = false;

  // In-memory state: dropped by reload()/crashAndRestart() and rebuilt from the store.
  let confirmed = new Map<string, MessageReacts>();
  let lanes = new Map<string, Lane>();
  // Refused, per message: cleared by the next tap there.
  let failed = new Set<string>();
  let views = new Map<string, ReactsView>();
  // Messages whose stored played revision is merged in (restore() or markPlayed ran): only these show unplayed.
  let known = new Set<string>();
  let syncs = new Map<string, ConvSync>();
  let link: Link | null = null;
  let generation = 0;
  let reconnectTimer: (() => void) | null = null;
  let reconnects = 0;

  // ---------------------------------------------------------------- views

  const confirmedOf = (key: string): MessageReacts => confirmed.get(key) ?? emptyReacts();

  function laneOf(convId: string, messageSeq: number): Lane {
    const key = messageKey(convId, messageSeq);
    let lane = lanes.get(key);
    if (!lane) {
      lane = { convId, messageSeq, queue: [], inFlight: null, sentAt: -Infinity, timer: null };
      lanes.set(key, lane);
    }
    return lane;
  }

  /** My unanswered work on a message: whether a clear is pending, and the taps per react key on top. */
  function pendingOf(convId: string, messageSeq: number): { clearing: boolean; taps: Map<string, number>; any: boolean } {
    const taps = new Map<string, number>();
    let clearing = false;
    let any = false;
    const add = (e: Entry) => {
      any = true;
      if (e.kind === 'clear') {
        clearing = true;
        taps.clear();
      } else {
        taps.set(e.reactKey, (taps.get(e.reactKey) ?? 0) + e.delta);
      }
    };
    const lane = lanes.get(messageKey(convId, messageSeq));
    if (lane?.inFlight) add(lane.inFlight.entry);
    for (const e of lane?.queue ?? []) add(e);
    return { clearing, taps, any };
  }

  function viewOf(convId: string, messageSeq: number): ReactsView {
    const key = messageKey(convId, messageSeq);
    const m = confirmedOf(key);
    const p = pendingOf(convId, messageSeq);
    const rows: ReactRow[] = rowsOf(m).filter((r) => !(p.clearing && r.userId === actor.userId));
    for (const [reactKey, taps] of p.taps) {
      const mine = rows.find((r) => r.userId === actor.userId && r.reactKey === reactKey);
      if (mine) mine.count += taps;
      else rows.push({ userId: actor.userId, reactKey, count: taps });
    }
    rows.sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1));
    const unplayed = known.has(key) ? unplayedOf(m, actor.userId) : null;
    return { rows, revision: m.reactionRev, pending: p.any, failed: failed.has(key), unplayed };
  }

  function refresh(convId: string, messageSeq: number) {
    const key = messageKey(convId, messageSeq);
    const view = viewOf(convId, messageSeq);
    const current = views.get(key);
    if (current && JSON.stringify(current) === JSON.stringify(view)) return;
    views.set(key, view);
    for (const l of [...listeners]) l({ convId, messageSeq, view: structuredClone(view) });
  }

  // ---------------------------------------------------------------- send path

  function newOpId(): string {
    // Two 32-bit draws from the seeded random: no counter, so a restart never reuses an id.
    const word = () => Math.floor(random() * 2 ** 32).toString(36).padStart(7, '0');
    return `${actor.deviceId}:${word()}${word()}`;
  }

  function wireOp(e: Entry): WireOp {
    const common = { schema_version: 1 as const, op_id: newOpId(), conversation_id: e.convId, message_seq: String(e.messageSeq) };
    return e.kind === 'clear'
      ? { ...common, type: 'REACT_CLEAR' }
      : { ...common, type: 'REACT_ADD', react_id: e.reactId, delta: String(e.delta), ...(e.effect && { effect: e.effect }) };
  }

  function tap(convId: string, messageSeq: number, reactId: string, effect?: 'big') {
    const reactKey = reactKeyOf(reactId);
    if (reactKey === null) return;
    const lane = laneOf(convId, messageSeq);
    failed.delete(messageKey(convId, messageSeq));
    // Taps sum into the last queued op when it adds the same react, up to the server's per-op limit; a clear queued
    // after an add stays after it.
    const last = lane.queue.at(-1);
    // A long press among summed taps makes the whole op a long press: the author plays the big play once.
    if (!flags.noCoalesce && last?.kind === 'add' && last.reactId === reactId && last.delta < KR1.maxDelta) {
      last.delta += 1;
      if (effect) last.effect = effect;
    } else lane.queue.push({ kind: 'add', convId, messageSeq, reactId, reactKey, delta: 1, ...(effect && { effect }) });
    refresh(convId, messageSeq);
    pump(lane);
  }

  function clearMine(convId: string, messageSeq: number) {
    const key = messageKey(convId, messageSeq);
    const lane = laneOf(convId, messageSeq);
    failed.delete(key);
    lane.queue = [{ kind: 'clear', convId, messageSeq }];
    refresh(convId, messageSeq);
    pump(lane);
  }

  function backoff(attempts: number): number {
    const base = Math.min(RETRY_FIRST_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
    return base * (1 + (random() * 2 - 1) * RETRY_JITTER);
  }

  function cancelSend(lane: Lane) {
    lane.timer?.();
    lane.timer = null;
  }

  function armSend(lane: Lane, ms: number) {
    cancelSend(lane);
    lane.timer = clock.schedule(() => {
      lane.timer = null;
      pump(lane);
    }, ms);
  }

  // Sends what is due on the lane: the op in flight again once its retry time has come, otherwise the next queued
  // op, both only once the lane's throttle allows.
  function pump(lane: Lane) {
    if (!link) return;
    if (lane.inFlight && lane.timer) return; // waiting for its answer or its retry time
    if (!lane.inFlight && lane.queue.length === 0) return;
    const wait = flags.noCoalesce ? 0 : lane.sentAt + KR1.frameOpThrottleMs - clock.now();
    if (wait > 0) {
      armSend(lane, wait);
      return;
    }
    if (!lane.inFlight) {
      const entry = lane.queue.shift() as Entry;
      lane.inFlight = { entry, op: wireOp(entry), attempts: 0 };
    }
    transmit(lane, lane.inFlight);
  }

  function transmit(lane: Lane, f: InFlight) {
    if (flags.retryWithNewId && f.attempts > 0) f.op = { ...f.op, op_id: newOpId() };
    f.attempts += 1;
    (link as Link).send(f.op);
    wireFrames += 1;
    lane.sentAt = clock.now();
    // Resend unchanged if no answer comes in time.
    armSend(lane, Math.max(backoff(f.attempts), KR1.frameOpThrottleMs));
  }

  function laneWithOp(opId: string): Lane | undefined {
    for (const lane of lanes.values()) if (lane.inFlight?.op.op_id === opId) return lane;
    return undefined;
  }

  function onReply(f: AckFrame | RejectFrame) {
    const lane = laneWithOp(f.op_id);
    if (!lane) return; // a duplicate or stale reply
    const { entry } = lane.inFlight as InFlight;
    if (f.type === 'ACK') {
      if (!settle(lane, entry, f)) return; // not stored: the retry resends, the server replays the same answer
    } else if (f.code === 'RATE_LIMITED') {
      // Keep the taps: they go again, first in line, as a new op once the server lets us.
      lane.queue.unshift(entry);
      lane.inFlight = null;
      lane.sentAt = clock.now() + (f.retry_after_ms ?? backoff(2)) - KR1.frameOpThrottleMs;
    } else {
      lane.inFlight = null;
      failed.add(messageKey(entry.convId, entry.messageSeq));
    }
    if (!lane.inFlight) cancelSend(lane);
    refresh(entry.convId, entry.messageSeq);
    pump(lane);
  }

  // ACK: the server's absolute count, stored at once (so the screen ends on the server's answer). It stands for
  // the op's event: held in the event buffer, it moves the cursor once every event before it is applied.
  function settle(lane: Lane, entry: Entry, f: AckFrame): boolean {
    const e: ServerEvent = {
      schema_version: 1,
      type: 'EVENT',
      conversation_id: f.conversation_id,
      event_seq: f.event_seq,
      kind: entry.kind === 'clear' ? 'reactions_cleared' : 'reaction_added',
      message_seq: f.message_seq,
      actor_user_id: actor.userId,
      actor_device_id: actor.deviceId,
      op_id: f.op_id,
      react_key: f.react_key,
      count: f.count,
      revision: f.revision,
      is_noop: f.outcome === 'NOOP',
    };
    const change = changeOf(e);
    const sync = syncs.get(f.conversation_id);
    const seq = Number(f.event_seq);
    const jump = flags.cursorOnAck ? seq : 0;
    if (!store.applyChanges(f.conversation_id, change ? [change] : [], jump, flags.downgradeRevision)) return false;
    lane.inFlight = null;
    if (change) applyConfirmed(f.conversation_id, change);
    if (sync) {
      if (flags.cursorOnAck && seq > sync.cursor) {
        sync.cursor = seq;
        sync.target = Math.max(sync.target, seq);
        for (const held of [...sync.buffer.keys()]) if (held <= seq) sync.buffer.delete(held);
      } else {
        accept(sync, e);
        drain(sync);
      }
    }
    return true;
  }

  function applyConfirmed(convId: string, c: ReactChange): boolean {
    const key = messageKey(convId, c.seq);
    let m = confirmed.get(key);
    if (!m) {
      m = emptyReacts();
      confirmed.set(key, m);
    }
    if (flags.perMessageRevision && !flags.downgradeRevision && c.rev <= m.reactionRev) return false;
    return applyChangeTo(m, c, flags.downgradeRevision);
  }

  function markBig(convId: string, messageSeq: number, rev: number) {
    const m = confirmed.get(messageKey(convId, messageSeq));
    if (m) m.bigRev = Math.max(m.bigRev, rev);
  }

  /** Another member changed the message: ask for its stored played revision unless it is already merged in. */
  function askStored(convId: string, messageSeq: number) {
    if (!known.has(messageKey(convId, messageSeq))) d.needStored?.(convId, messageSeq);
  }

  // ---------------------------------------------------------------- receive path
  //
  // Cursor rule: only the event at cursor + 1 applies, in one store write together with its change and the new
  // cursor. Events at or below the cursor are duplicates; later ones wait in the buffer while the gap is fetched.
  //
  // Catch-up (on every connect, and whenever a gap is seen): the first page is fetched through THROUGH_UNKNOWN
  // and its reply fixes H; every later page of that catch-up is fetched through the same H. A failed fetch, a
  // refused write or a page that makes no progress pauses the conversation at its contiguous cursor; while the
  // link is up the catch-up is re-run from that cursor, with a fresh H, after a backoff.

  function onFrame(f: ServerFrame) {
    if (f.type !== 'EVENT') {
      onReply(f);
      return;
    }
    const sync = syncs.get(f.conversation_id);
    if (!sync) return;
    accept(sync, f);
    drain(sync);
  }

  function accept(sync: ConvSync, e: ServerEvent) {
    const seq = Number(e.event_seq);
    if (seq <= sync.cursor) return; // a duplicate
    sync.target = Math.max(sync.target, seq);
    if (sync.buffer.size >= EVENT_BUFFER_MAX && !sync.buffer.has(seq) && seq !== sync.cursor + 1) sync.buffer.clear();
    sync.buffer.set(seq, e);
  }

  function contiguousEnd(sync: ConvSync): number {
    let end = sync.cursor;
    while (sync.buffer.has(end + 1)) end += 1;
    return end;
  }

  function applyReady(sync: ConvSync) {
    while (!sync.paused) {
      const e = sync.buffer.get(sync.cursor + 1);
      if (!e || !commit(sync, e)) break;
    }
  }

  function drain(sync: ConvSync) {
    applyReady(sync);
    if (sync.fetching || sync.paused) return;
    const end = contiguousEnd(sync);
    if (sync.through !== null && end >= sync.through) sync.through = null;
    if (sync.through !== null || end < sync.target) fetchPage(sync);
  }

  function fetchPage(sync: ConvSync) {
    if (!link) return;
    const gen = generation;
    sync.fetching = true;
    const req = { convId: sync.convId, after: contiguousEnd(sync), through: sync.through ?? THROUGH_UNKNOWN, limit: EVENT_PAGE };
    server.fetchEvents(actor, req, (r) => {
      if (gen !== generation) return;
      sync.fetching = false;
      if (!r.ok) {
        pause(sync);
        return;
      }
      reconnects = 0;
      if (r.prunedThrough !== undefined && r.prunedThrough > contiguousEnd(sync)) {
        // What happened in the pruned events is gone from the log, but not from the messages: their counts come
        // back with message SYNC (history sets replace a message's rows when the revision is newer).
        if (!store.applyChanges(sync.convId, [], r.prunedThrough)) {
          pause(sync);
          return;
        }
        sync.cursor = r.prunedThrough;
        for (const held of [...sync.buffer.keys()]) if (held <= sync.cursor) sync.buffer.delete(held);
        d.onEventsPruned?.(sync.convId);
      }
      sync.through ??= r.highWater;
      sync.target = Math.max(sync.target, r.highWater);
      for (const e of r.events) {
        accept(sync, e);
        applyReady(sync);
      }
      if (contiguousEnd(sync) <= req.after && req.after < Math.min(r.highWater, req.through)) {
        pause(sync);
        return;
      }
      drain(sync);
    });
  }

  function commit(sync: ConvSync, e: ServerEvent): boolean {
    const seq = Number(e.event_seq);
    const change = changeOf(e);
    if (!store.applyChanges(sync.convId, change ? [change] : [], seq, flags.downgradeRevision)) {
      pause(sync);
      return false;
    }
    sync.cursor = seq;
    sync.retries = 0;
    sync.buffer.delete(seq);
    if (change) {
      const changed = applyConfirmed(sync.convId, change);
      const own = e.actor_user_id === actor.userId && e.actor_device_id === actor.deviceId;
      if (flags.autoplayOnCatchup && e.kind === 'reaction_added' && !own) playCalls += 1;
      // Arrival never plays: a tap by another member only becomes unplayed in the view (spec 5.6). A long press is
      // kept in memory only, for the play: after a restart it plays as a click.
      if (changed && change.userId !== actor.userId) {
        if (change.kind === 'set' && e.effect === 'big') markBig(sync.convId, change.seq, change.rev);
        askStored(sync.convId, change.seq);
      }
      refresh(sync.convId, change.seq);
    }
    return true;
  }

  function pause(sync: ConvSync) {
    sync.paused = true;
    cancelRetry(sync);
    if (!link) return;
    sync.retries += 1;
    sync.retry = clock.schedule(() => {
      sync.retry = null;
      resync(sync);
    }, backoff(sync.retries));
  }

  function cancelRetry(sync: ConvSync) {
    sync.retry?.();
    sync.retry = null;
  }

  function resync(sync: ConvSync) {
    cancelRetry(sync);
    sync.paused = false;
    sync.fetching = false;
    sync.through = null;
    fetchPage(sync);
    drain(sync);
  }

  // ---------------------------------------------------------------- connection

  function connect() {
    cancelReconnect();
    if (link || !online || !started) return;
    const gen = ++generation;
    link = server.connect(
      actor,
      (f) => {
        if (gen !== generation) return;
        reconnects = 0;
        onFrame(f);
      },
      () => {
        if (gen !== generation) return;
        // Server-side close while online: taps stay queued, the ops in flight are resent on the next link (same
        // op_id), conversations keep their cursors, and the client reconnects after a backoff.
        link = null;
        stopTimers();
        reconnects += 1;
        reconnectTimer = clock.schedule(() => {
          reconnectTimer = null;
          connect();
        }, backoff(reconnects));
      },
    );
    for (const lane of lanes.values()) pump(lane);
    for (const sync of syncs.values()) resync(sync);
  }

  function cancelReconnect() {
    reconnectTimer?.();
    reconnectTimer = null;
  }

  function stopTimers() {
    for (const lane of lanes.values()) cancelSend(lane);
    for (const sync of syncs.values()) cancelRetry(sync);
  }

  function disconnect() {
    generation += 1;
    cancelReconnect();
    link?.close();
    link = null;
    stopTimers();
  }

  // Drops all in-memory state, unanswered taps included (for 19 Nov they are not stored), and rebuilds the
  // counts and cursors from the store alone.
  function restart() {
    disconnect();
    load();
    connect();
  }

  function load() {
    lanes = new Map();
    failed = new Set();
    known = new Set();
    views = new Map();
    const snap = store.snapshot();
    confirmed = snap.messages;
    syncs = new Map();
    for (const convId of convIds) syncs.set(convId, newSync(convId, snap.cursors.get(convId) ?? 0));
    for (const key of confirmed.keys()) {
      const at = key.lastIndexOf(':');
      const convId = key.slice(0, at);
      const messageSeq = Number(key.slice(at + 1));
      views.set(key, viewOf(convId, messageSeq));
    }
  }

  function newSync(convId: string, cursor: number): ConvSync {
    return { convId, cursor, buffer: new Map(), target: cursor, through: null, fetching: false, paused: false, retry: null, retries: 0 };
  }

  load();

  function caughtUp(sync: ConvSync): boolean {
    return !sync.fetching && !sync.paused && sync.through === null && sync.buffer.size === 0 && sync.cursor >= sync.target;
  }

  function busy(): boolean {
    if (reconnectTimer) return true;
    if (!link) return false;
    for (const lane of lanes.values()) if (lane.inFlight || lane.queue.length > 0) return true;
    for (const sync of syncs.values()) {
      if (sync.retry || sync.fetching || sync.through !== null || sync.buffer.size > 0) return true;
    }
    return false;
  }

  async function step() {
    if (clock.advance) {
      clock.advance(QUIESCE_STEP_MS);
      await Promise.resolve();
    } else {
      await new Promise<void>((resolve) => clock.schedule(resolve, QUIESCE_STEP_MS));
    }
  }

  return {
    addConversation(convId, cursor) {
      if (syncs.has(convId)) return;
      const stored = store.snapshot().cursors.get(convId);
      if (stored === undefined && cursor > 0 && !store.applyChanges(convId, [], cursor)) return;
      convIds.push(convId);
      const sync = newSync(convId, stored ?? cursor);
      syncs.set(convId, sync);
      if (link) resync(sync);
    },
    observeMessage(convId, messageSeq, rows, rev) {
      const key = messageKey(convId, messageSeq);
      const current = confirmed.get(key);
      if (rev === 0 || (current && current.baseRev >= rev)) return;
      const snap: ReactSnapshot = { seq: messageSeq, rev, rows };
      if (!store.applySnapshots(convId, [snap])) return;
      let m = current;
      if (!m) {
        m = emptyReacts();
        confirmed.set(key, m);
      }
      applySnapshotTo(m, snap);
      if (rows.some((r) => r.userId !== actor.userId)) askStored(convId, messageSeq);
      refresh(convId, messageSeq);
    },
    restore(convId, messageSeq, stored) {
      const key = messageKey(convId, messageSeq);
      const m = confirmed.get(key) ?? emptyReacts();
      // Known even when the merge changed nothing: the stored played revision is now in.
      known.add(key);
      if (mergeStored(m, stored)) confirmed.set(key, m);
      if (confirmed.has(key) || views.has(key)) refresh(convId, messageSeq);
    },
    markPlayed(convId, messageSeq, rev) {
      const key = messageKey(convId, messageSeq);
      // The play already happened: a refused store write still marks it played for this session.
      store.markPlayed(convId, messageSeq, rev);
      let m = confirmed.get(key);
      if (!m) {
        m = emptyReacts();
        confirmed.set(key, m);
      }
      m.playedRev = Math.max(m.playedRev, rev);
      known.add(key);
      refresh(convId, messageSeq);
    },
    async ready() {
      started = true;
      connect();
      const start = clock.now();
      for (let round = 0; round < QUIESCE_ROUNDS && clock.now() - start <= QUIESCE_MAX_MS; round += 1) {
        if (!online || (link && [...syncs.values()].every(caughtUp))) return;
        await step();
      }
      throw new Error('did not catch up');
    },
    tap(convId, messageSeq, reactId, effect) {
      tap(convId, messageSeq, reactId, effect);
    },
    clear(convId, messageSeq) {
      clearMine(convId, messageSeq);
    },
    reactsOf(convId, messageSeq) {
      const key = messageKey(convId, messageSeq);
      if (!views.has(key) && !confirmed.has(key)) return null;
      return structuredClone(views.get(key) ?? viewOf(convId, messageSeq));
    },
    onReactsChange(l) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    setOnline(next) {
      online = next;
      if (next) connect();
      else disconnect();
      return Promise.resolve();
    },
    reload() {
      restart();
      return Promise.resolve();
    },
    crashAndRestart() {
      restart();
    },
    async quiesce() {
      const start = clock.now();
      for (let round = 0; round < QUIESCE_ROUNDS && clock.now() - start <= QUIESCE_MAX_MS; round += 1) {
        await step();
        if ((clock.pending?.() ?? 0) === 0 && !busy()) return;
      }
      throw new Error('did not settle');
    },
    stats() {
      const cursors = [...syncs.values()].map((s) => s.cursor);
      const eventCursor = cursors.length === 0 ? 0 : Math.min(...cursors);
      let outboxSize = 0;
      for (const lane of lanes.values()) outboxSize += lane.queue.length + (lane.inFlight ? 1 : 0);
      return { wireFrames, playCalls, outboxSize, eventCursor };
    },
  };
}
