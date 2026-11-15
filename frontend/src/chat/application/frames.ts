import {
  KR1,
  type Actor,
  type AckFrame,
  type FrameChange,
  type FrameView,
  type ReactionHarnessClient,
  type RejectFrame,
  type ServerEvent,
  type ServerFrame,
  type WireOp,
} from './frame-contract';
import { messageKey, type FetchedMessage, type FrameStore, type MessageState, type OutboxOp } from './frame-store';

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

export type EventsReply = { ok: true; events: ServerEvent[]; highWater: number } | { ok: false };
export type MessageReply = { ok: true; frameId: string | null; revision: number } | { ok: false };

/**
 * The server as the frame engine sees it: a link carrying ops out and replies and live events in, and the two
 * catch-up reads. The harness spec server implements it directly; the app's adapter maps it onto the chat
 * protocol (FRAME_SELECT/REMOVE, FRAME_ACK/REJECT, EVENT, EVENT_SYNC).
 */
export interface FrameServer {
  connect(actor: Actor, onFrame: (f: ServerFrame) => void, onClose: () => void): { send(op: WireOp): void; close(): void };
  fetchEvents(actor: Actor, req: { convId: string; after: number; through: number; limit: number }, cb: (r: EventsReply) => void): void;
  /**
   * The frame of an uncached message, fetched before its event applies. Optional: a server whose events carry the
   * message's whole frame state (the chat server's do) needs no fetch, and the event's own state is stored.
   */
  fetchMessage?(actor: Actor, req: { convId: string; seq: number }, cb: (r: MessageReply) => void): void;
}

export interface FrameEngineDeps {
  actor: Actor;
  server: FrameServer;
  store: FrameStore;
  clock: FrameClock;
  random: () => number;
  // The conversations this client syncs; live events for any other conversation are ignored.
  convIds: string[];
  // Mutants for mutants.stress.ts: each switches on one deliberate bug. Unset, the client is correct.
  flags?: Partial<FrameFlags>;
}

/** Deliberate bugs the harness must catch, one behavior each. */
export interface FrameFlags {
  // Sends the op before the outbox commit, so a refused write leaves an unsaved op on the wire.
  ackBeforeSave: boolean;
  // Gives each retry a fresh op_id, so a lost ACK turns into a second action.
  retryWithNewId: boolean;
  // Sends every tap, one after another, with no coalescing and no throttle.
  noCoalesce: boolean;
  // Advances the cursor from an ACK alone, skipping events not yet applied.
  cursorOnAck: boolean;
  // Counts a play for every received and replayed frame_selected event.
  autoplayOnCatchup: boolean;
  // Applies a received event even when its revision is lower than the one shown.
  downgradeRevision: boolean;
}

export const NO_FLAGS: FrameFlags = {
  ackBeforeSave: false,
  retryWithNewId: false,
  noCoalesce: false,
  cursorOnAck: false,
  autoplayOnCatchup: false,
  downgradeRevision: false,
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

/** Per-message send state (spec 7: coalesce + throttle per message). */
interface Lane {
  convId: string;
  messageSeq: number;
  key: string;
  // The op awaiting its reply: transmitted, and retransmitted, whenever the throttle allows.
  head: OutboxOp | null;
  // The single unsent op queued behind it (latest tap wins).
  next: OutboxOp | null;
  // A FAILED op kept for this message until a later tap supersedes it.
  failed: string | null;
  sentAt: number;
  timer: (() => void) | null;
  // Mutant noCoalesce only: every further tap, in tap order, waiting to become `next`. Otherwise always empty.
  backlog: OutboxOp[];
}

/** Per-conversation receive state (spec seq 3: a contiguous event cursor). */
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
  // fetchMessage is in flight for the event at cursor + 1 (its message is not in the store).
  waiting: boolean;
  // A fetch or a store write failed, or a page made no progress: nothing applies until the catch-up is re-run
  // (by the retry timer while the link is up, or by the next connect).
  paused: boolean;
  // Cancels the scheduled re-run of a paused conversation's catch-up.
  retry: (() => void) | null;
  // Consecutive pauses without an applied event: drives the retry backoff.
  retries: number;
}

type Link = ReturnType<FrameServer['connect']>;
type ViewTarget = Pick<Lane, 'convId' | 'messageSeq' | 'key'>;

/** The frame engine: the harness client contract, plus what the app feeds it from outside the frame path. */
export type FrameEngine = ReactionHarnessClient & {
  crashAndRestart(): void;
  /**
   * A message seen in history or live delivery, with the frame it carries. Merged like an event (never lowering a
   * revision), so a message whose frame events this device never applied still shows the right frame.
   */
  observeMessage(convId: string, messageSeq: number, frameId: string | null, revision: number): void;
  /**
   * Starts syncing a conversation the app just learned of, from `cursor` (its stored event cursor) unless the
   * store already holds one. With a link up, its catch-up starts at once.
   */
  addConversation(convId: string, cursor: number): void;
};

/**
 * The Reaction Framing client (RF-1), correct by the harness spec: coalesce + throttle per message, resend the
 * same op on a lost reply, retry a CONFLICT once, show the owner's frame on FORBIDDEN, apply events strictly in
 * event_seq order from a stored cursor, and catch up by pages through a fixed high-water mark. All logic runs
 * synchronously inside calls, timer callbacks and link callbacks; only ready() and quiesce() await. The harness
 * runs it as its reference client against the spec server; the app runs it against the chat server.
 */
export function createFrameEngine(d: FrameEngineDeps): FrameEngine {
  const { actor, server, store, clock, random } = d;
  // Grows when the app learns of a conversation (addConversation); load() rebuilds a sync state for each.
  const convIds = [...d.convIds];
  const flags: FrameFlags = { ...NO_FLAGS, ...d.flags };
  const listeners = new Set<(c: FrameChange) => void>();
  let wireFrames = 0;
  let playCalls = 0;
  let online = true;
  let started = false;

  // In-memory state: dropped by reload()/crashAndRestart() and rebuilt from the store.
  let lanes = new Map<string, Lane>();
  let confirmed = new Map<string, MessageState>();
  let views = new Map<string, FrameView>();
  let syncs = new Map<string, ConvSync>();
  let link: Link | null = null;
  let generation = 0;
  // After a server-side close while online: the scheduled reconnect and the closes since the link last worked.
  let reconnectTimer: (() => void) | null = null;
  let reconnects = 0;

  // ---------------------------------------------------------------- views

  function confirmedOf(key: string): MessageState {
    return confirmed.get(key) ?? { frameId: null, revision: 0 };
  }

  function mergeConfirmed(key: string, s: MessageState) {
    const current = confirmed.get(key);
    if (!current || s.revision > current.revision) confirmed.set(key, { frameId: s.frameId, revision: s.revision });
  }

  function show(target: ViewTarget, view: FrameView) {
    views.set(target.key, view);
    for (const l of [...listeners]) l({ convId: target.convId, messageSeq: target.messageSeq, view: { ...view } });
  }

  const targetOf = (op: WireOp) => (op.type === 'FRAME_SELECT' ? op.frame_asset_id : null);
  const pendingView = (lane: Lane, op: WireOp): FrameView => ({
    frameId: targetOf(op),
    revision: confirmedOf(lane.key).revision,
    status: 'pending',
  });
  const settledView = (lane: Lane, status: 'confirmed' | 'failed'): FrameView => ({ ...confirmedOf(lane.key), status });

  function laneOf(convId: string, messageSeq: number): Lane {
    const key = messageKey(convId, messageSeq);
    let lane = lanes.get(key);
    if (!lane) {
      lane = { convId, messageSeq, key, head: null, next: null, failed: null, sentAt: -Infinity, timer: null, backlog: [] };
      lanes.set(key, lane);
    }
    return lane;
  }

  const laneOfOp = (o: OutboxOp) => laneOf(o.op.conversation_id, Number(o.op.message_seq));

  // ---------------------------------------------------------------- send path

  function newOpId(): string {
    // Two 32-bit draws from the seeded random: no counter, so a restart never reuses an id.
    const word = () => Math.floor(random() * 2 ** 32).toString(36).padStart(7, '0');
    return `${actor.deviceId}:${word()}${word()}`;
  }

  function wireOp(lane: Lane, target: string | null, baseRevision: number): WireOp {
    const common = {
      schema_version: 1 as const,
      op_id: newOpId(),
      conversation_id: lane.convId,
      message_seq: String(lane.messageSeq),
      base_revision: String(baseRevision),
    };
    return target === null ? { ...common, type: 'FRAME_REMOVE' } : { ...common, type: 'FRAME_SELECT', frame_asset_id: target };
  }

  function tap(convId: string, messageSeq: number, target: string | null) {
    const lane = laneOf(convId, messageSeq);
    const base = confirmedOf(lane.key);
    show(lane, { frameId: target, revision: base.revision, status: 'pending' });
    // Busy: an op is in flight, an unsent one is queued, or the throttle window is open.
    const throttled = !flags.noCoalesce && clock.now() < lane.sentAt + KR1.frameOpThrottleMs;
    const queued = lane.head !== null || lane.next !== null || throttled;
    const o: OutboxOp = {
      op: wireOp(lane, target, base.revision),
      status: 'PENDING',
      attempts: 0,
      dependsOn: lane.head?.op.op_id ?? null,
    };
    const replaces = (flags.noCoalesce ? undefined : lane.next?.op.op_id) ?? lane.failed ?? undefined;
    if (flags.ackBeforeSave && link && !queued) transmit(lane, o);
    if (!store.putOp(o, replaces)) {
      show(lane, settledView(lane, 'failed'));
      return;
    }
    if (replaces !== undefined && replaces === lane.failed) lane.failed = null;
    if (queued && flags.noCoalesce) lane.backlog.push(o);
    else if (queued) lane.next = o;
    else lane.head = o;
    // With a head in flight its reply (or retry timer) drives the lane; otherwise start it now.
    if (!lane.head || lane.head === o) pump(lane);
  }

  function backoff(attempts: number): number {
    const base = Math.min(RETRY_FIRST_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
    return base * (1 + (random() * 2 - 1) * RETRY_JITTER);
  }

  function cancelTimer(lane: Lane) {
    lane.timer?.();
    lane.timer = null;
  }

  function arm(lane: Lane, ms: number) {
    cancelTimer(lane);
    lane.timer = clock.schedule(() => {
      lane.timer = null;
      pump(lane);
    }, ms);
  }

  // Makes the queued op sendable: final base_revision, no dependency, and drops a FAILED op it supersedes.
  // Only valid while nothing is in flight for the lane.
  function finalize(lane: Lane): boolean {
    const next = lane.next;
    if (!next || (next.dependsOn === null && lane.failed === null)) return true;
    const o: OutboxOp =
      next.dependsOn === null
        ? next
        : { ...next, op: { ...next.op, base_revision: String(confirmedOf(lane.key).revision) }, dependsOn: null };
    const ok = lane.failed !== null ? store.putOp(o, lane.failed) : store.updateOp(o.op.op_id, { op: o.op, dependsOn: null });
    if (!ok) return false;
    lane.next = o;
    lane.failed = null;
    return true;
  }

  // Sends the lane's head (promoting the queued op when idle) once the per-message throttle allows.
  function pump(lane: Lane) {
    cancelTimer(lane);
    if (!lane.head && !lane.next) lane.next = lane.backlog.shift() ?? null;
    if (!link || (!lane.head && !lane.next)) return;
    const wait = flags.noCoalesce ? 0 : lane.sentAt + KR1.frameOpThrottleMs - clock.now();
    if (wait > 0) {
      arm(lane, wait);
      return;
    }
    if (!lane.head) {
      if (!finalize(lane)) {
        arm(lane, backoff(1));
        return;
      }
      lane.head = lane.next;
      lane.next = null;
    }
    transmit(lane, lane.head as OutboxOp);
  }

  function transmit(lane: Lane, op: OutboxOp) {
    let head = op;
    if (flags.retryWithNewId && head.attempts > 0) {
      const renamed: OutboxOp = { ...head, op: { ...head.op, op_id: newOpId() } };
      if (store.putOp(renamed, head.op.op_id)) head = lane.head = renamed;
    }
    const attempts = head.attempts + 1;
    // A refused status write does not block the send: the op row itself is already durable.
    if (store.updateOp(head.op.op_id, { status: 'SENDING', attempts })) lane.head = { ...head, status: 'SENDING', attempts };
    (link as Link).send(head.op);
    wireFrames += 1;
    lane.sentAt = clock.now();
    arm(lane, backoff(attempts));
  }

  function laneWithHead(opId: string): Lane | undefined {
    for (const lane of lanes.values()) if (lane.head?.op.op_id === opId) return lane;
    return undefined;
  }

  function onReply(f: AckFrame | RejectFrame) {
    const lane = laneWithHead(f.op_id);
    if (!lane) return; // a duplicate or stale reply
    if (f.type === 'ACK') {
      if (flags.cursorOnAck) jumpCursor(lane.convId, Number(f.event_seq));
      settle(lane, { frameId: f.frame_asset_id, revision: Number(f.frame_revision) });
    } else if (f.code === 'CONFLICT' && f.current) {
      conflict(lane, { frameId: f.current.frame_asset_id, revision: Number(f.current.frame_revision) });
    } else {
      // FORBIDDEN carries the owner's frame; other codes carry nothing.
      fail(lane, f.current && { frameId: f.current.frame_asset_id, revision: Number(f.current.frame_revision) });
    }
  }

  // ACK with the server's state. A refused write consumes nothing: the head stays in flight, its retry
  // resends the same op and the server replays the same answer. Never touches a cursor.
  function settle(lane: Lane, state: MessageState) {
    const head = lane.head as OutboxOp;
    if (!store.settleOp(head.op.op_id, lane.convId, lane.messageSeq, state)) return;
    lane.head = null;
    mergeConfirmed(lane.key, state);
    afterSettle(lane);
  }

  // Spec (owner rule, 13 Nov): a CONFLICT is retried once on the server's revision, never rolled back silently.
  // A tap queued behind the head is the newer intent, so it becomes the retry (rebased by finalize). Otherwise
  // the head is resent once with a new op_id; the swap and the merged state are one write. A second CONFLICT
  // fails like a FORBIDDEN. The server then answers FORBIDDEN if someone else set the frame meanwhile.
  function conflict(lane: Lane, state: MessageState) {
    const head = lane.head as OutboxOp;
    if (lane.next) {
      settle(lane, state);
      return;
    }
    if (head.retried) {
      fail(lane, state);
      return;
    }
    const retry: OutboxOp = {
      op: { ...head.op, op_id: newOpId(), base_revision: String(state.revision) },
      status: 'PENDING',
      attempts: 0,
      dependsOn: null,
      retried: true,
    };
    if (!store.settleOp(head.op.op_id, lane.convId, lane.messageSeq, state, retry)) return;
    lane.head = retry;
    mergeConfirmed(lane.key, state);
    cancelTimer(lane);
    show(lane, pendingView(lane, retry.op));
    pump(lane);
  }

  // The lane's head is settled (ACK or its own event) and its state merged: move the lane on.
  function afterSettle(lane: Lane) {
    cancelTimer(lane);
    if (lane.next) {
      finalize(lane);
      show(lane, pendingView(lane, lane.next.op));
    } else {
      show(lane, settledView(lane, lane.failed !== null ? 'failed' : 'confirmed'));
    }
    pump(lane);
  }

  // A REJECT that ends the op (FORBIDDEN, a second CONFLICT, UNKNOWN_*): it is FAILED, with the server's frame
  // merged in the same write when the reply carries one; a queued later tap supersedes it and carries on.
  function fail(lane: Lane, state?: MessageState) {
    const head = lane.head as OutboxOp;
    const failed: OutboxOp = { ...head, status: 'FAILED' };
    const ok = state
      ? store.settleOp(head.op.op_id, lane.convId, lane.messageSeq, state, failed)
      : store.updateOp(head.op.op_id, { status: 'FAILED' });
    if (!ok) return;
    if (state) mergeConfirmed(lane.key, state);
    lane.head = null;
    cancelTimer(lane);
    lane.failed = head.op.op_id;
    if (lane.next) finalize(lane);
    else show(lane, settledView(lane, 'failed'));
    pump(lane);
  }

  // Mutant cursorOnAck: stores an ACK's event_seq as the cursor, so the events before it are never applied.
  function jumpCursor(convId: string, seq: number) {
    const sync = syncs.get(convId);
    if (!sync || seq <= sync.cursor || !store.applyEvents(convId, [], seq, [])) return;
    sync.cursor = seq;
    sync.target = Math.max(sync.target, seq);
    for (const held of [...sync.buffer.keys()]) if (held <= seq) sync.buffer.delete(held);
  }

  // ---------------------------------------------------------------- receive path
  //
  // Cursor rule: only the event at cursor + 1 applies, in one store write together with its message state,
  // the new cursor and the reconcile of the own op it commits. Events at or below the cursor are duplicates;
  // later ones wait in the buffer while the gap is fetched. An ACK never moves the cursor.
  //
  // Catch-up (on every connect, and whenever a gap is seen): the first page is fetched through THROUGH_UNKNOWN
  // and its reply fixes H; every later page of that catch-up is fetched through the same H. Live events
  // arriving meanwhile wait in the buffer and drain in order once the events through H are applied. A failed
  // fetch, a refused write or a page that makes no progress pauses the conversation at its contiguous cursor;
  // while the link is up the catch-up is re-run from that cursor, with a fresh H, after a backoff.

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
    // Overflow: drop what is held and refetch from the cursor instead. The event at cursor + 1 is exempt:
    // it applies at once and never grows the buffer.
    if (sync.buffer.size >= EVENT_BUFFER_MAX && !sync.buffer.has(seq) && seq !== sync.cursor + 1) sync.buffer.clear();
    sync.buffer.set(seq, e);
  }

  // The last event_seq held without a gap: applied or buffered.
  function contiguousEnd(sync: ConvSync): number {
    let end = sync.cursor;
    while (sync.buffer.has(end + 1)) end += 1;
    return end;
  }

  // Applies buffered events in order for as long as the one at cursor + 1 is held.
  function applyReady(sync: ConvSync) {
    while (!sync.paused && !sync.waiting) {
      const e = sync.buffer.get(sync.cursor + 1);
      if (!e || !applyNext(sync, e)) break;
    }
  }

  // Applies what it can, then fetches the next page: of the open catch-up while its H is not yet held,
  // otherwise of a new catch-up while a known event is missing.
  function drain(sync: ConvSync) {
    applyReady(sync);
    if (sync.fetching || sync.paused || sync.waiting) return;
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
      sync.through ??= r.highWater;
      sync.target = Math.max(sync.target, r.highWater);
      // One at a time, so each page event lands at cursor + 1 and applies before the next is held.
      for (const e of r.events) {
        accept(sync, e);
        applyReady(sync);
      }
      // No progress although the reply itself says later events exist: asking again at once would loop.
      // A reply built before a live event this client already holds (its high-water <= after) is only stale;
      // drain() then simply asks again with a fresh H.
      if (contiguousEnd(sync) <= req.after && req.after < Math.min(r.highWater, req.through)) {
        pause(sync);
        return;
      }
      drain(sync);
    });
  }

  // Applies the event at cursor + 1. False when it could not apply now (fetching its message, or paused).
  function applyNext(sync: ConvSync, e: ServerEvent): boolean {
    const messageSeq = Number(e.message_seq);
    if (server.fetchMessage && e.kind !== 'message_created' && !confirmed.has(messageKey(sync.convId, messageSeq))) {
      fetchMissing(sync, e, messageSeq);
      return false;
    }
    return commit(sync, e, []);
  }

  // An uncached old message: fetch it first, then store it with the event and the cursor in one write.
  function fetchMissing(sync: ConvSync, e: ServerEvent, messageSeq: number) {
    if (!link) {
      pause(sync);
      return;
    }
    const gen = generation;
    sync.waiting = true;
    server.fetchMessage?.(actor, { convId: sync.convId, seq: messageSeq }, (r) => {
      if (gen !== generation) return;
      sync.waiting = false;
      if (!r.ok) {
        pause(sync);
        return;
      }
      if (commit(sync, e, [{ messageSeq, state: { frameId: r.frameId, revision: r.revision } }])) drain(sync);
    });
  }

  function commit(sync: ConvSync, e: ServerEvent, fetched: FetchedMessage[]): boolean {
    const seq = Number(e.event_seq);
    const messageSeq = Number(e.message_seq);
    const key = messageKey(sync.convId, messageSeq);
    // This device's op, committed: reconcile it by op id here, whether or not its ACK has arrived.
    const own = e.actor_user_id === actor.userId && e.actor_device_id === actor.deviceId;
    const lane = own ? laneWithHead(e.op_id) : undefined;
    if (!store.applyEvents(sync.convId, [e], seq, lane ? [e.op_id] : [], fetched)) {
      // Nothing applied: re-synced from the stored cursor by the retry or the next connect.
      pause(sync);
      return false;
    }
    sync.cursor = seq;
    sync.retries = 0;
    sync.buffer.delete(seq);
    for (const m of fetched) mergeConfirmed(messageKey(sync.convId, m.messageSeq), m.state);
    // A stale revision changes nothing here but has still consumed its event.
    const state = { frameId: e.frame_asset_id, revision: Number(e.frame_revision) };
    if (flags.downgradeRevision) confirmed.set(key, state);
    else mergeConfirmed(key, state);
    if (flags.autoplayOnCatchup && e.kind === 'frame_selected') playCalls += 1;
    if (lane) {
      lane.head = null;
      afterSettle(lane);
    } else {
      refresh({ convId: sync.convId, messageSeq, key });
    }
    return true;
  }

  // Shows the confirmed state of a message after a received event, unless a local choice is still pending:
  // then the pending view stays and the confirmed state has only been updated underneath.
  function refresh(target: ViewTarget) {
    const lane = lanes.get(target.key);
    if (lane && (lane.head || lane.next)) return;
    const failed = lane !== undefined && lane.failed !== null;
    const view: FrameView = { ...confirmedOf(target.key), status: failed ? 'failed' : 'confirmed' };
    const current = views.get(target.key);
    if (current?.frameId === view.frameId && current.revision === view.revision && current.status === view.status) return;
    show(target, view);
  }

  // Stops applying at the contiguous cursor. While the link is up, the catch-up is re-run after a backoff;
  // without a link, the next connect re-runs it.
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

  // On every connect, and on a paused conversation's retry: a new catch-up from what is held, with a fresh H.
  function resync(sync: ConvSync) {
    cancelRetry(sync);
    sync.paused = false;
    sync.waiting = false;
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
        // Server-side close while online: ops stay queued, conversations keep their cursors, and the client
        // reconnects (running the catch-up) after a backoff.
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
    for (const lane of lanes.values()) cancelTimer(lane);
    for (const sync of syncs.values()) cancelRetry(sync);
  }

  function disconnect() {
    generation += 1;
    cancelReconnect();
    link?.close();
    link = null;
    stopTimers();
  }

  // Drops all in-memory state and rebuilds views, cursors and the queue from the store alone.
  function restart() {
    disconnect();
    load();
    connect();
  }

  function load() {
    lanes = new Map();
    confirmed = new Map();
    views = new Map();
    const snap = store.snapshot();
    syncs = new Map();
    for (const convId of convIds) syncs.set(convId, newSync(convId, snap.cursors.get(convId) ?? 0));
    for (const [key, s] of snap.messages) {
      confirmed.set(key, s);
      views.set(key, { ...s, status: 'confirmed' });
    }
    for (const o of snap.ops) {
      if (o.status !== 'FAILED') continue;
      const lane = laneOfOp(o);
      lane.failed = o.op.op_id;
      views.set(lane.key, settledView(lane, 'failed'));
    }
    // Store order puts a message's in-flight op (or its CONFLICT retry) before its dependent. Beside a FAILED
    // op, a live op is a later tap and goes through finalize(), which drops the FAILED op in the same write
    // before anything is sent.
    for (const o of snap.ops) {
      if (o.status === 'FAILED') continue;
      const lane = laneOfOp(o);
      const canLead = o.dependsOn === null && lane.failed === null;
      if (!lane.head && !lane.next && canLead) lane.head = o;
      else if (lane.next && flags.noCoalesce) lane.backlog.push(o);
      else lane.next = o;
      views.set(lane.key, pendingView(lane, o.op));
    }
  }

  function newSync(convId: string, cursor: number): ConvSync {
    return { convId, cursor, buffer: new Map(), target: cursor, through: null, fetching: false, waiting: false, paused: false, retry: null, retries: 0 };
  }

  load();

  // A conversation that holds every event it knows of: nothing fetching, paused or buffered, and the cursor at the target.
  function caughtUp(sync: ConvSync): boolean {
    return !sync.fetching && !sync.waiting && !sync.paused && sync.through === null && sync.buffer.size === 0 && sync.cursor >= sync.target;
  }

  // Work this client still has to do: a reconnect pending, or with the link up, an op to send or a
  // conversation that is catching up, paused with a retry scheduled, or holding buffered events.
  function inFlight(): boolean {
    if (reconnectTimer) return true;
    if (!link) return false;
    for (const lane of lanes.values()) if (lane.head || lane.next) return true;
    for (const sync of syncs.values()) {
      if (sync.retry || sync.fetching || sync.waiting || sync.through !== null || sync.buffer.size > 0) return true;
    }
    return false;
  }

  // One step of ready()/quiesce(): a fake clock is advanced, real time is waited for.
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
      if (stored === undefined && !store.applyEvents(convId, [], cursor, [])) return;
      convIds.push(convId);
      const sync = newSync(convId, stored ?? cursor);
      syncs.set(convId, sync);
      if (link) resync(sync);
    },
    observeMessage(convId, messageSeq, frameId, revision) {
      const key = messageKey(convId, messageSeq);
      const state = { frameId, revision };
      const current = confirmed.get(key);
      if (current && current.revision >= revision) return;
      const sync = syncs.get(convId);
      if (!store.applyEvents(convId, [], sync?.cursor ?? 0, [], [{ messageSeq, state }])) return;
      mergeConfirmed(key, state);
      refresh({ convId, messageSeq, key });
    },
    // Connects, then waits (or steps a fake clock) until every synced conversation has caught up, bounded.
    // While the app is offline there is nothing to catch up on, so it resolves at once.
    // While the app is offline there is nothing to catch up on, so it resolves at once.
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
    select(convId, messageSeq, frameId) {
      tap(convId, messageSeq, frameId);
    },
    remove(convId, messageSeq) {
      tap(convId, messageSeq, null);
    },
    frameOf(convId, messageSeq) {
      const view = views.get(messageKey(convId, messageSeq));
      return view ? { ...view } : null;
    },
    onFrameChange(l) {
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
        if ((clock.pending?.() ?? 0) === 0 && !inFlight()) return;
      }
      throw new Error('did not settle');
    },
    stats() {
      const cursors = [...syncs.values()].map((s) => s.cursor);
      const eventCursor = cursors.length === 0 ? 0 : Math.min(...cursors);
      // Nothing plays on receive or catch-up: playCalls stays 0 (unless the autoplayOnCatchup mutant is on).
      return { wireFrames, playCalls, outboxSize: store.snapshot().ops.length, eventCursor };
    },
  };
}
