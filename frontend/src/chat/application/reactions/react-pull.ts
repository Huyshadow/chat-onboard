import type { AppliedReact, LogPage, ReactPulledMessage, ReactSignal, ReactView } from '@shared/domain/chat-domain';
import { foldLogRows, reactViewRows } from '@shared/domain/react-state';
import { REACT_BACKOFF_MAX_MS, REACT_PULL_MAX_MSGS, REACT_PULL_MIN_INTERVAL_MS, REACT_PULL_RETRY_MS } from '@shared/limits';
import { createReactQueues, type ReactQueues } from './react-queues';
import { noopObserver, type ReactObserver } from './react-observe';
import { errorFields } from '@shared/observe/counts-hash';
import type { ReactionCache } from './reaction-cache';

export type { ReactView };

/**
 * `react.diverged` deadline: a verify mismatch gets this long to be repaired (the same pull's apply, or the SIGNAL's follow-up pull).
 * When it runs out, the store is read again: still older than the seq the log showed at the mismatch is a divergence.
 */
export const REACT_DIVERGE_MS = 3_000;

/**
 * The receiver (protocol v11, the react log). A chat's reactions are its log: every pull asks `GET /reacts/log` for the rows after the
 * chat's cursor (`react_last_seq`) and the store adds them up per message (`foldLogRows`, in one transaction with the cursor), so a pull is
 * the same thing whoever asked: a REACT_SIGNAL, my own ACK, opening the chat, a reconnect or the scheduled sync.
 * What differs is only what a caller wants to learn from it (which signals converged, which view messages verified).
 *
 * A REACT_SIGNAL carries no counts. For a chat that is open its message ids go into that chat's dirty set and ONE pull follows in the
 * next microtask, so the signals of one tick go together; an idle receiver never waits for more work. One pull in flight per chat: what
 * arrives during it is collected and flushes at the next eligible start, at least 100 ms apart. For a chat that is not open the messages
 * become `react_stale` and ONE catch-up of the chat goes on the background queue (deduped per chat, no animation), so the chat
 * list's reaction line ("X reacted to your message", made from the stored rows) shows without opening the chat; opening the chat pulls its log
 * from the cursor, which brings everything missed. A log page of 500 rows is the unit: pages follow while `more` is true. Each page is
 * folded once in memory and drawn at once (`early`), while the store writes it (one transaction: rows, rev, cursor); a failed write
 * leaves the cursor where it was, so the retry takes the same page again and `seq <= reaction_rev` keeps the counts from doubling.
 *
 * `RESYNC_REQUIRED` (the server pruned rows this device never saw): the chat's messages are marked stale, the cursor moves to
 * `log_start_seq - 1` and the pull goes on from there. A failed pull of a chat on screen retries at 1, 2, 4 ... 30 seconds.
 * Closing the chat cancels its timers.
 *
 * Two queues (react-queues): everything above for a chat that is open is priority work and runs at once; `pullPriority()` is the one a
 * reconnect or app start waits for before it resends. The chats that are not open are the scheduled sync's (react-sync-schedule): its
 * pulls run on the background queue, which does not start while priority has work; so does the catch-up a SIGNAL queues for a closed chat.
 */

/** What a log catch-up gives back: how it ended, where the cursor is, and which messages the rows named (newest seq each). */
export interface CatchUpResult {
  status: 'ok' | 'forbidden' | 'aborted';
  cursor: number;
  /** Message -> the newest seq of the rows this catch-up saw for it. */
  seen: Map<number, number>;
}

export interface ReactPuller {
  /** A SIGNAL. A chat on screen collects the messages for one pull; any other chat marks them stale. */
  signal(s: ReactSignal, me: string): void;
  /** The ACK of my own REACT batch named `seq` (the highest of its ops): the chat is pulled until its cursor reaches it. */
  acked(conv: number, seq: number): void;
  /** Open chat / scroll: pulls the chats that are open, the active chat first. */
  view(v: ReactView): void;
  /** Reconnect / app start: the same pull for the view the Page last gave, and settles when it is done. */
  pullPriority(): Promise<void>;
  /**
   * One complete catch-up of a chat from its cursor (every page, `more` until false), outside the priority machinery: the scheduled sync
   * runs it on the background queue for chats that are not open. `gate` is asked before each request; false ends it as `aborted`.
   */
  catchUp(conv: number, opts: { reason: string; stamp: boolean; gate?(): boolean | Promise<boolean>; onApplied?(applied: AppliedReact[]): void }): Promise<CatchUpResult>;
  stop(): void;
  /** The two pull queues. The scheduled sync (react-sync-schedule) runs its calls on the background one, so they share the pause. */
  readonly queues: ReactQueues;
  /** The chat is on screen: the priority pull owns it, the scheduled sync leaves it alone. */
  isOpen(conv: number): boolean;
}

export interface ReactLogPort {
  log(conv: number, since: number, limit?: number): Promise<LogPage>;
}

export interface ReactPullDeps {
  api: ReactLogPort;
  store: Pick<ReactionCache, 'applyReactLog' | 'reactLastSeq' | 'markReactResync' | 'reactStates' | 'markReactStale' | 'knownRevs'>;
  setTimer(fn: () => void, ms: number): () => void;
  now(): number;
  me(): string;
  /** What a pull applied, and which messages carry the SIGNAL's big effect (`${conv}:${serverId}`). Called only when something applied. */
  applied(applied: AppliedReact[], effects: Map<string, 'big'>, signalAt?: Map<string, number>): void;
  /**
   * R4, the draw: the folded state of the messages a page moves, as the rows the chat view draws, handed over the moment the page
   * arrives and not after its save. The save runs beside the draw; the window keeps the state until the store shows the same or a newer rev.
   */
  early?(conv: number, msgs: ReactPulledMessage[]): void;
  /** A pull or its store write failed. */
  failed?(conv: number, err: unknown): void;
  /** Sync events for the test harness (signal_recv, signal_skipped, pull_start/end, verify, diverged, apply.batch, converged, resync_required, restore, clear_mismatch, error). Absent: nothing is emitted. */
  observe?: ReactObserver;
  /** Observability only: how many writes wait in the store's queue (`apply.batch`). Absent: 0. */
  queueDepth?(): number;
}

interface Dirty {
  seq: number; effect: 'big' | undefined; by: string;
  /** The core's clock when that seq committed (observability). */
  commit: number | undefined;
  /** When the SIGNAL reached this process (`now()`), for `ms_since_signal` on the page's events (observability). */
  recv: number;
}

interface Chat {
  /** What SIGNALs named, newest seq (and the effect of that one) per message. */
  dirty: Map<number, Dirty>;
  /** Messages in view, to verify against what the log says. */
  view: Set<number>;
  /** The highest seq of my own ACKed ops that the cursor has not reached yet. */
  needSeq: number;
  needTries: number;
  needTimer: (() => void) | null;
  /** The next pull is waiting for the microtask that gathers the signals of this tick. */
  kicked: boolean;
  /** Something is owed: the next free moment pulls. */
  due: boolean;
  /** The timer of the retry after a failed pull, and how many pulls in a row failed (the backoff step). */
  retry: (() => void) | null;
  fails: number;
  nextStart: number;
  throttle: (() => void) | null;
  resume: (() => void) | null;
  queued: Promise<void> | null;
  flight: Promise<void> | null;
  /** SIGNALs that came while this chat was not open and a pull was in flight: marked again after it ends. */
  late: Map<number, { seq: number; by: string }>;
}

/** A pull whose own ACK seq is not in the log yet is asked again this often (a row can be held back a moment), at most this many times. */
const ACK_RETRY_MS = 400;
const ACK_RETRY_MAX = 6;

export function createReactPuller(deps: ReactPullDeps): ReactPuller {
  const chats = new Map<number, Chat>();
  // The chats this session has caught up at least once: their next rows are news (they may animate). A chat with a cursor of 0 that
  // was never caught up here is a first look at its log: whatever it holds is history and never animates.
  const caughtUpOnce = new Set<number>();
  let open = new Set<number>();
  let lastView: ReactView = { active: null, open: [], visible: {} };
  const now = deps.now;
  const queues = createReactQueues({ setTimer: deps.setTimer });
  // Closed chats with a catch-up waiting on the background queue (queueClosed), and whether stop() ran.
  const closedQueued = new Set<number>();
  let halted = false;
  // Observability: when the first SIGNAL of each message of a closed chat reached us, until its one background catch-up has applied.
  const closedRecv = new Map<number, Map<number, number>>();
  const observe = deps.observe ?? noopObserver;
  const observing = observe !== noopObserver;

  const chatOf = (conv: number): Chat => {
    let c = chats.get(conv);
    if (!c) {
      c = { dirty: new Map(), view: new Set(), needSeq: 0, needTries: 0, needTimer: null, kicked: false, due: false, retry: null, fails: 0, nextStart: -Infinity, throttle: null, resume: null, queued: null, flight: null, late: new Map() };
      chats.set(conv, c);
    }
    return c;
  };

  /** A chat that is not open: its messages become stale. The store skips what it does not hold. */
  async function markStale(conv: number, items: { msg: number; seq: number; by: string }[]): Promise<void> {
    if (items.length === 0) return;
    try {
      const known = new Map((await deps.store.knownRevs(conv, items.map((i) => i.msg))).map((k) => [k.msg, k.rev]));
      const stale = items.filter((i) => known.has(i.msg) && known.get(i.msg)! < i.seq).map((i) => i.msg);
      if (stale.length > 0) await deps.store.markReactStale(conv, stale);
    } catch (err) {
      deps.failed?.(conv, err);
      observe.emit('error', { conv_id: conv, ...errorFields(err, { type: 'mark_stale_failed', component: 'react-pull', retryable: true }) });
    }
  }

  /** The pull got an answer (or had nothing to ask): the failures before it are over. */
  function answered(c: Chat): void {
    c.fails = 0;
    c.retry?.();
    c.retry = null;
  }

  // The deadline timers of verify mismatches, cancelled with the receiver.
  const checks = new Set<() => void>();

  /**
   * A verify mismatch has REACT_DIVERGE_MS to be repaired. Then the store is read again against the seq the log showed at the mismatch:
   * still older than it is `react.diverged` (this device never caught up with what the server holds); at or past it is not.
   */
  function watchDivergence(conv: number, msg: number, serverSeq: number): void {
    const cancel = deps.setTimer(() => {
      checks.delete(cancel);
      void deps.store.knownRevs(conv, [msg]).then((held) => {
        const rev = held[0]?.rev;
        if (rev !== undefined && rev < serverSeq) observe.emit('react.diverged', { conv_id: conv, msg_id: msg, local_rev: rev, server_rev: serverSeq });
      }, () => undefined);
    }, REACT_DIVERGE_MS);
    checks.add(cancel);
  }

  /** A failed pull of a chat on screen asks again after 1 s, 2 s, 4 s ... (REACT_BACKOFF_MAX_MS at most); the cursor names what it asks. */
  function retryLater(conv: number, c: Chat): void {
    c.fails += 1;
    if (!open.has(conv) || c.retry) return;
    const wait = Math.min(REACT_PULL_RETRY_MS * 2 ** (c.fails - 1), REACT_BACKOFF_MAX_MS);
    c.retry = deps.setTimer(() => {
      c.retry = null;
      if (!open.has(conv)) return;
      kick(conv);
    }, wait);
  }

  /**
   * One complete catch-up of a chat from its cursor: log pages, each folded and written (rows, rev, cursor in one transaction), until
   * `more` is false. Throws on a failed request or write; the cursor then stays where the last good page left it.
   */
  async function catchUp(conv: number, o: {
    reason: string;
    stamp: boolean;
    msgsAsked?: number;
    gate?(): boolean | Promise<boolean>;
    onApplied?(applied: AppliedReact[]): void;
  }): Promise<CatchUpResult> {
    const seen = new Map<number, number>();
    const me = deps.me();
    let since = await deps.store.reactLastSeq(conv);
    // A first pull from a cursor of 0 reads rows this device has never drawn: they never animate. After a first catch-up (even of an empty
    // log) or from a later cursor, rows are news.
    let play = since > 0 || caughtUpOnce.has(conv);
    let resynced = -1;
    for (;;) {
      if (o.gate && !(await o.gate())) return { status: 'aborted', cursor: since, seen };
      const began = now();
      observe.emit('react.pull_start', { conv_id: conv, reason: o.reason, msgs_asked: o.msgsAsked ?? 0, since });
      let page: LogPage;
      try {
        page = await deps.api.log(conv, since);
      } catch (err) {
        observe.emit('react.pull_end', { conv_id: conv, reason: o.reason, msgs_asked: o.msgsAsked ?? 0, msgs_answered: 0, since, rows: 0, last_seq: since, bytes: 0, status: 'error', ms: now() - began });
        throw err;
      }
      const rows = page.status === 'OK' ? page.rows : [];
      const msgs = new Set(rows.map((r) => r.msg));
      observe.emit('react.pull_end', {
        conv_id: conv, reason: o.reason, msgs_asked: o.msgsAsked ?? 0, msgs_answered: msgs.size, since, rows: rows.length,
        last_seq: page.status === 'FORBIDDEN' ? since : page.lastSeq, bytes: observing ? JSON.stringify(page).length : 0,
        status: page.status === 'OK' ? 'ok' : page.status.toLowerCase(), ms: now() - began,
      });
      if (page.status === 'FORBIDDEN') return { status: 'forbidden', cursor: since, seen };
      if (page.status === 'RESYNC_REQUIRED') {
        // The server pruned rows this device never saw. A second RESYNC at the same log start would loop for ever: that is an error.
        if (resynced === page.logStartSeq) throw new Error('reaction log resync did not advance');
        resynced = page.logStartSeq;
        observe.emit('react.resync_required', { conv_id: conv, since: page.since, log_start_seq: page.logStartSeq, last_seq: page.lastSeq });
        await deps.store.markReactResync(conv, page.logStartSeq);
        since = Math.max(0, page.logStartSeq - 1);
        observe.emit('react.restore', { conv_id: conv, from_seq: since });
        play = false;
        continue;
      }
      if (rows.length === 0) {
        if (page.status === 'OK' && page.more) throw new Error('reaction log page is empty but not the last');
        // Nothing new. A scheduled sync still stamps the chat as synced (one small write); a pull for the screen does not write at all.
        if (o.stamp) await deps.store.applyReactLog(conv, [], since, { syncedAt: now() });
        caughtUpOnce.add(conv);
        return { status: 'ok', cursor: since, seen };
      }
      // The rows are in seq order and strictly after `since`; anything else is a broken server, and the cursor must never go backwards.
      let last = since;
      for (const r of rows) {
        if (r.seq <= last) throw new Error('reaction log rows are not in seq order');
        last = r.seq;
      }
      for (const r of rows) seen.set(r.msg, r.seq);
      if (deps.early) {
        // Fold only stored messages. An operation ID can reconcile an overlay even if the store already has that row.
        const held = await deps.store.reactStates(conv, [...msgs]);
        const drawn: ReactPulledMessage[] = [];
        for (const h of held) {
          const messageRows = rows.filter((r) => r.msg === h.msg);
          const fold = foldLogRows(h.rows, h.rev, messageRows, me);
          const ownOps = messageRows.flatMap((r) => r.user === me && r.clientReactId
            ? [{ id: r.clientReactId, seq: r.seq }] : []);
          if (fold.rev > h.rev || ownOps.length > 0) {
            drawn.push({ msg: h.msg, rev: fold.rev, rows: reactViewRows(fold.rows), ...(ownOps.length > 0 && { ownOps }) });
          }
        }
        if (drawn.length > 0) deps.early(conv, drawn);
      }
      const final = page.status === 'OK' && !page.more;
      const storeBegan = now();
      const applied = await deps.store.applyReactLog(conv, rows, last, { play, ...(o.stamp && final && { syncedAt: now() }) });
      observe.emit('apply.batch', { conv_id: conv, n_msgs: msgs.size, store_ms: now() - storeBegan, queue_depth: deps.queueDepth?.() ?? 0 });
      for (const a of applied) {
        if (a.mismatch) observe.emit('react.clear_mismatch', { conv_id: conv, msg_id: a.serverId, clamped: a.mismatch });
      }
      o.onApplied?.(applied);
      since = last;
      if (final) {
        caughtUpOnce.add(conv);
        return { status: 'ok', cursor: since, seen };
      }
    }
  }

  /** One chat's pull for the screen: the log from its cursor, with what the SIGNALs and the view want to learn from it. */
  async function pull(conv: number): Promise<void> {
    const c = chatOf(conv);
    const dirty = new Map(c.dirty);
    const wantView = new Set(c.view);
    const need = c.needSeq;
    c.dirty.clear();
    c.view.clear();
    c.late.clear();
    /** A SIGNAL's one outcome besides a paint: it leaves `dirty`, so no later path (close, retry, failure) names it again. */
    const skip = (msg: number, reason: string): void => {
      const d = dirty.get(msg);
      if (!d) return;
      dirty.delete(msg);
      observe.emit('react.signal_skipped', { conv_id: conv, msg_id: msg, rev: d.seq, seq: d.seq, reason });
    };
    const reason = dirty.size > 0 ? 'signal' : need > 0 ? 'ack' : 'view';
    const effects = new Map<string, 'big'>();
    try {
      // The messages in view are verified against the log: what this device held, against what the rows say.
      const before = wantView.size > 0 ? new Map((await deps.store.knownRevs(conv, [...wantView])).map((k) => [k.msg, k.rev])) : new Map<number, number>();
      const result = await catchUp(conv, {
        reason, stamp: false, msgsAsked: new Set([...dirty.keys(), ...wantView]).size,
        gate: async () => {
          const wait = c.nextStart - now();
          if (wait > 0) await new Promise<void>((resolve) => {
            c.resume = resolve;
            c.throttle = deps.setTimer(resolve, wait);
          });
          c.throttle = null;
          c.resume = null;
          if (!open.has(conv)) return false;
          c.nextStart = now() + REACT_PULL_MIN_INTERVAL_MS;
          return true;
        },
        onApplied: (applied) => {
          for (const a of applied) if (dirty.get(a.serverId)?.effect === 'big') effects.set(`${a.conv}:${a.serverId}`, 'big');
          if (applied.length === 0) return;
          // Only while observing, and only with something to say: the page's `ms_since_signal` starts from when the SIGNAL reached us.
          const signalAt = observing ? new Map(applied.flatMap((a): [string, number][] => { const d = dirty.get(a.serverId); return d ? [[`${a.conv}:${a.serverId}`, d.recv]] : []; })) : null;
          if (signalAt && signalAt.size > 0) deps.applied(applied, effects, signalAt);
          else deps.applied(applied, effects);
        },
      });
      if (result.status === 'aborted') {
        // The chat left the screen while this pull waited: what it still owed is stale now, and no paint follows.
        const owed = [...dirty].map(([msg, d]) => ({ msg, seq: d.seq, by: d.by }));
        for (const { msg } of owed) skip(msg, 'chat_closed');
        await markStale(conv, owed);
        return;
      }
      if (result.status === 'forbidden') {
        for (const msg of [...dirty.keys()]) skip(msg, 'pull_forbidden');
        answered(c);
        return;
      }
      // VERIFY: what was on screen, against what the log says now (a message the rows leave out is current).
      for (const [msg, local] of before) {
        const server = Math.max(local, result.seen.get(msg) ?? 0);
        const match = server <= local;
        observe.emit('react.verify', { conv_id: conv, msg_id: msg, local_rev: local, server_rev: server, match });
        if (!match && observing) watchDivergence(conv, msg, server);
      }
      // Every SIGNAL this pull answers ends here in one event: converged, or signal_skipped with the reason there is no paint to time.
      const painted = now();
      const stored = dirty.size > 0 ? new Set((await deps.store.knownRevs(conv, [...dirty.keys()])).map((k) => k.msg)) : new Set<number>();
      for (const [msg, d] of [...dirty]) {
        if (!stored.has(msg)) skip(msg, 'not_held');
        else if (result.cursor < d.seq) skip(msg, 'answer_older');
        else if (!result.seen.has(msg)) skip(msg, 'rev_held');
        else if (d.commit === undefined) skip(msg, 'no_commit_time'); // an older core or the test server names no commit time: painted, but it cannot be timed.
        else {
          dirty.delete(msg);
          observe.emit('react.converged', { conv_id: conv, msg_id: msg, rev: d.seq, seq: d.seq, converge_ms: painted - d.commit, same_host: true });
        }
      }
      answered(c);
      // My own ACKed ops are rows of this log: until the cursor has reached the highest of them (a row can be held back a moment) it asks again.
      if (need > 0 && result.cursor < need) {
        c.needSeq = Math.max(c.needSeq, need);
        if (c.needTries < ACK_RETRY_MAX && open.has(conv) && !c.needTimer) {
          c.needTries += 1;
          c.needTimer = deps.setTimer(() => {
            c.needTimer = null;
            if (open.has(conv)) kick(conv);
          }, ACK_RETRY_MS * c.needTries);
        }
      } else if (c.needSeq <= result.cursor) {
        c.needSeq = 0;
        c.needTries = 0;
      }
    } catch (err) {
      deps.failed?.(conv, err);
      observe.emit('error', { conv_id: conv, ...errorFields(err, { type: 'pull_failed', component: 'react-pull', retryable: true }) });
      // What it still owed, named before the SIGNALs are skipped: a chat that is closed marks these stale below.
      const marks = [...dirty].map(([msg, d]) => ({ msg, seq: d.seq, by: d.by }));
      if (!open.has(conv)) for (const msg of [...dirty.keys()]) skip(msg, 'chat_closed');
      if (open.has(conv)) {
        for (const [msg, d] of dirty) {
          const pending = c.dirty.get(msg);
          if (!pending || d.seq > pending.seq) c.dirty.set(msg, d);
        }
        for (const msg of wantView) c.view.add(msg);
        c.needSeq = Math.max(c.needSeq, need);
        retryLater(conv, c);
      }
      await markStale(conv, marks);
    }
    // Signals that came while this chat was closed and the pull was applying: the apply cleared their stale mark.
    const late = [...c.late].map(([msg, v]) => ({ msg, ...v }));
    c.late.clear();
    await markStale(conv, late);
  }

  /** Starts the chat's pull when it is due and none is in flight; the next one starts when the flight ends. */
  function run(conv: number): Promise<void> {
    const c = chatOf(conv);
    if (c.flight) return c.flight;
    if (!c.due || !open.has(conv)) return Promise.resolve();
    if (c.retry) return Promise.resolve();
    const wait = c.nextStart - now();
    if (wait > 0) {
      c.queued ??= new Promise<void>((resolve) => {
        const wake = () => {
          c.throttle = null;
          c.resume = null;
          c.queued = null;
          resolve(run(conv));
        };
        c.resume = wake;
        c.throttle = deps.setTimer(wake, wait);
      });
      return c.queued;
    }
    c.due = false;
    const flight = queues.priority(() => pull(conv)).finally(() => {
      c.flight = null;
      if (c.due) void run(conv);
    });
    c.flight = flight;
    return flight;
  }

  /** Something is owed. The pull starts in the next microtask, so every signal of this tick is in it; a pull already in flight picks the rest up after. */
  function kick(conv: number): void {
    const c = chatOf(conv);
    c.due = true;
    if (c.kicked) return;
    c.kicked = true;
    queueMicrotask(() => {
      c.kicked = false;
      void run(conv);
    });
  }

  /** A chat that closed: what it collected is stale now, nothing is pulled for it. */
  function close(conv: number): void {
    const c = chats.get(conv);
    if (!c) return;
    c.retry?.();
    c.retry = null;
    c.needTimer?.();
    c.needTimer = null;
    c.needSeq = 0;
    c.needTries = 0;
    c.due = false;
    c.throttle?.();
    c.throttle = null;
    c.resume?.();
    c.fails = 0;
    const items = [...c.dirty].map(([msg, d]) => ({ msg, seq: d.seq, by: d.by }));
    for (const i of items) observe.emit('react.signal_skipped', { conv_id: conv, msg_id: i.msg, rev: i.seq, seq: i.seq, reason: 'chat_closed' });
    c.dirty.clear();
    c.view.clear();
    // A pull in flight applies on; its answer may clear what is marked here, so the marks are repeated when it ends.
    if (c.flight) for (const i of items) c.late.set(i.msg, { seq: i.seq, by: i.by });
    void markStale(conv, items);
  }

  function viewAll(v: ReactView): Promise<void> {
    const next = new Set([...v.open, ...(v.active === null ? [] : [v.active])]);
    for (const conv of open) if (!next.has(conv)) close(conv);
    open = next;
    lastView = { active: v.active, open: [...v.open], visible: { ...v.visible } };
    // The active chat first.
    const order = [...next].sort((a, b) => Number(b === v.active) - Number(a === v.active));
    const flights: Promise<void>[] = [];
    for (const conv of order) {
      const c = chatOf(conv);
      for (const id of (v.visible[conv] ?? []).slice(-REACT_PULL_MAX_MSGS)) c.view.add(id);
      c.due = true;
      flights.push(run(conv));
    }
    return Promise.all(flights).then(() => undefined);
  }

  /**
   * A SIGNAL for a chat that is not open: one catch-up of it on the background queue, so the list's reaction line comes from the rows
   * it stores. SIGNALs that come while it waits fold into it. Nothing animates (`added` is emptied), like the scheduled sync.
   */
  function queueClosed(conv: number): void {
    if (closedQueued.has(conv)) return;
    closedQueued.add(conv);
    queues.background(async () => {
      closedQueued.delete(conv);
      if (halted || open.has(conv)) return;
      try {
        await catchUp(conv, {
          reason: 'signal_closed', stamp: false,
          gate: () => !halted && !open.has(conv),
          onApplied: (applied) => {
            const recv = closedRecv.get(conv);
            closedRecv.delete(conv);
            if (applied.length === 0) return;
            const signalAt = observing && recv ? new Map(applied.flatMap((a): [string, number][] => (recv.has(a.serverId) ? [[`${a.conv}:${a.serverId}`, recv.get(a.serverId)!]] : []))) : null;
            if (signalAt && signalAt.size > 0) deps.applied(applied.map((a) => ({ ...a, added: [] })), new Map(), signalAt);
            else deps.applied(applied.map((a) => ({ ...a, added: [] })), new Map());
          },
        });
      } catch (err) {
        deps.failed?.(conv, err);
        observe.emit('error', { conv_id: conv, ...errorFields(err, { type: 'closed_catch_up_failed', component: 'react-pull', retryable: true }) });
      }
    });
  }

  return {
    signal(s) {
      // One seq per frame: every message of it is owed up to the chat's log at that seq.
      const items = s.msgs.map((m) => ({ msg: m.msg, seq: s.seq, by: m.by, effect: m.effect, commit: m.commit_ms }));
      for (const i of items) {
        observe.emit('react.signal_recv', {
          conv_id: s.conv, msg_id: i.msg, rev: i.seq, seq: i.seq, commit_ms: i.commit, by: i.by, effect: i.effect, enqueued_ms: s.enqueued_ms, written_ms: s.written_ms,
        });
      }
      if (!open.has(s.conv)) {
        // Not on screen: the SIGNAL only marks the message stale, so no paint of this seq is owed.
        for (const i of items) observe.emit('react.signal_skipped', { conv_id: s.conv, msg_id: i.msg, rev: i.seq, seq: i.seq, reason: 'chat_closed' });
        // If a pull of this chat is applying, its answer may clear the mark: it is repeated after.
        const c = chats.get(s.conv);
        if (c?.flight) for (const i of items) c.late.set(i.msg, { seq: i.seq, by: i.by });
        if (observing) {
          const recv = closedRecv.get(s.conv) ?? new Map<number, number>();
          for (const i of items) if (!recv.has(i.msg)) recv.set(i.msg, now()); // the first SIGNAL waits longest: that is the one timed
          closedRecv.set(s.conv, recv);
        }
        void markStale(s.conv, items);
        queueClosed(s.conv);
        return;
      }
      const c = chatOf(s.conv);
      for (const i of items) {
        const held = c.dirty.get(i.msg);
        // A SIGNAL for a message that is already waiting for its pull is folded into it: the older seq is throttled (never pulled for itself).
        if (held) observe.emit('react.signal_skipped', { conv_id: s.conv, msg_id: i.msg, rev: Math.min(i.seq, held.seq), seq: Math.min(i.seq, held.seq), reason: 'throttled' });
        // The newest seq wins, with its own effect and commit time (a merged SIGNAL keeps the last effect per message).
        if (!held || i.seq >= held.seq) c.dirty.set(i.msg, { seq: i.seq, effect: i.effect, by: i.by, commit: i.commit, recv: now() });
      }
      kick(s.conv);
    },
    acked(conv, seq) {
      if (!open.has(conv)) return;
      const c = chatOf(conv);
      c.needSeq = Math.max(c.needSeq, seq);
      c.needTries = 0;
      kick(conv);
    },
    view(v) {
      void viewAll(v);
    },
    pullPriority() {
      return viewAll(lastView);
    },
    catchUp(conv, opts) {
      return catchUp(conv, { reason: opts.reason, stamp: opts.stamp, ...(opts.gate && { gate: opts.gate }), ...(opts.onApplied && { onApplied: opts.onApplied }) });
    },
    stop() {
      halted = true;
      for (const cancel of checks) cancel();
      checks.clear();
      const previous = open;
      open = new Set();
      for (const conv of previous) close(conv);
    },
    queues,
    isOpen: (conv) => open.has(conv),
  };
}
