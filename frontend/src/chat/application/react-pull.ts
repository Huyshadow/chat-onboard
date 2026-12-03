import type { AppliedReact, PulledMsg, PullReq, PullRes, ReactSignal, ReactView } from '@shared/domain/chat-domain';
import { REACT_BACKOFF_MAX_MS, REACT_PULL_MAX_MSGS, REACT_PULL_MIN_INTERVAL_MS, REACT_PULL_RETRY_MS } from '@shared/limits';
import { createReactQueues, type ReactQueues } from './react-queues';
import { noopObserver, type ReactObserver } from './react-observe';
import type { ReactionCache } from './reaction-cache';

export type { ReactView };

/**
 * The receiver (R0 to R6, the store side is `applyReactState`). A REACT_SIGNAL carries no counts: for a chat that is open its
 * message ids go into that chat's dirty set (R0) and ONE pull asks for all of them (R2). The pull starts at once, in the next
 * microtask, so the signals of one tick go together, and an idle receiver never waits for more work. One pull in flight per chat:
 * the signals that arrive during it collect (newest rev per message) and flush at the next eligible start, at least 100 ms apart. For a chat that is not open
 * the messages become `react_stale` (R1, and the badge for another member's reaction on my message) and nothing is pulled. Opening a
 * chat or scrolling pulls what is in view plus the stale messages of that chat. The store applies an answer by the one rule `rev <=
 * local skips` (R3, R4); what it says went up is what the Page may play (R5, R6), with the SIGNAL's `big` effect (D4).
 *
 * A failed pull keeps the requested revisions and retries at 1, 2, 4, 8, 16 or 30 seconds. Closing the chat cancels its timers.
 *
 * A dirty or visible-range pull never moves `last_react_sync_at`: only a sync that asks for every change since may (a delta would
 * otherwise skip what this one did not ask about).
 *
 * Two queues (react-queues): everything above for a chat that is open is priority work and runs at once; `pullPriority()` is the one
 * a reconnect or app start waits for before it resends. The chats that are not open are the scheduled sync's (react-sync-schedule):
 * its calls run on the background queue, which does not start while priority has work.
 */

export interface ReactPullApi {
  pull(req: PullReq): Promise<PullRes>;
}

export interface ReactPuller {
  /** R0: a SIGNAL. A chat on screen collects the ids for one pull; any other chat marks them stale. */
  signal(s: ReactSignal, me: string): void;
  /** Open chat / scroll: pulls the messages in view (stale ones included) of the open chats, the active chat first. */
  view(v: ReactView): void;
  /** Reconnect / app start: the same pull for the view the Page last gave, and settles when it is done. */
  pullPriority(): Promise<void>;
  stop(): void;
  /** The two pull queues. The scheduled sync (react-sync-schedule) runs its calls on the background one, so they share the pause. */
  readonly queues: ReactQueues;
  /** The chat is on screen: the priority pull owns it, the scheduled sync leaves it alone. */
  isOpen(conv: number): boolean;
}

export interface ReactPullDeps {
  api: ReactPullApi;
  store: Pick<ReactionCache, 'applyReactState' | 'markReactStale' | 'staleReacts' | 'knownRevs' | 'allKnownReactRevs'>;
  setTimer(fn: () => void, ms: number): () => void;
  now(): number;
  me(): string;
  /** What a pull applied, and which messages carry the SIGNAL's big effect (`${conv}:${serverId}`). Called only when something applied. */
  applied(applied: AppliedReact[], effects: Map<string, 'big'>): void;
  /**
   * R4, the draw: the states of an answer that are newer than what this device holds, handed over the moment the answer arrives
   * and not after its save. The save runs beside the draw; the window keeps the state until the store shows the same or a newer rev.
   */
  early?(conv: number, msgs: PulledMsg[]): void;
  /** Messages of this chat were marked stale (the badge may have moved): the list reads its counts again. */
  marked?(conv: number): void;
  /** A pull or its store write failed. */
  failed?(conv: number, err: unknown): void;
  /** Sync events for the test harness (signal_recv, signal_skipped, pull_start/end, verify, converged). Absent: nothing is emitted. */
  observe?: ReactObserver;
}

interface Dirty { rev: number; effect: 'big' | undefined; by: string; /** The core's clock when that rev committed (observability). */ commit: number | undefined }

interface Chat {
  /** R0: what SIGNALs named, newest rev (and the effect of that one) per message. */
  dirty: Map<number, Dirty>;
  /** Messages in view, to pull whatever their rev. */
  view: Set<number>;
  /** The Page showed this chat: its stale messages are pulled too, even when nothing is in view. */
  viewing: boolean;
  catchUp: boolean;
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
  /** SIGNALs that came while this chat was not open and a pull was in flight: marked again after it applies. */
  late: Map<number, { rev: number; by: string }>;
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export function createReactPuller(deps: ReactPullDeps): ReactPuller {
  const chats = new Map<number, Chat>();
  let open = new Set<number>();
  let active: number | null = null;
  let lastView: ReactView = { active: null, open: [], visible: {} };
  const now = deps.now;
  const queues = createReactQueues({ setTimer: deps.setTimer });
  const observe = deps.observe ?? noopObserver;
  const observing = observe !== noopObserver;

  const chatOf = (conv: number): Chat => {
    let c = chats.get(conv);
    if (!c) {
      c = { dirty: new Map(), view: new Set(), viewing: false, catchUp: false, kicked: false, due: false, retry: null, fails: 0, nextStart: -Infinity, throttle: null, resume: null, queued: null, flight: null, late: new Map() };
      chats.set(conv, c);
    }
    return c;
  };

  /** R1: messages of a chat that is not open: stale, and the badge when somebody else reacted. The store skips what it does not hold. */
  async function markStale(conv: number, items: { msg: number; rev: number; by: string }[], me: string): Promise<void> {
    if (items.length === 0) return;
    try {
      const known = new Map((await deps.store.knownRevs(conv, items.map((i) => i.msg))).map((k) => [k.msg, k.rev]));
      const stale = items.filter((i) => known.has(i.msg) && known.get(i.msg)! < i.rev).map((i) => ({ serverId: i.msg, badge: i.by !== me }));
      if (stale.length > 0) {
        await deps.store.markReactStale(conv, stale);
        deps.marked?.(conv);
      }
    } catch (err) {
      deps.failed?.(conv, err);
    }
  }

  /** The pull got an answer (or had nothing to ask): the failures before it are over. */
  function answered(c: Chat): void {
    c.fails = 0;
    c.retry?.();
    c.retry = null;
  }

  /** A failed pull of a chat on screen asks again after 1 s, 2 s, 4 s ... (REACT_BACKOFF_MAX_MS at most); the stale marks name what it asks. */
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

  /** One chat's pull: everything it is owed, one call per 200 messages. */
  async function pull(conv: number): Promise<void> {
    const c = chatOf(conv);
    const me = deps.me();
    const dirty = new Map(c.dirty);
    const wantView = new Set(c.view);
    const viewing = c.viewing;
    const catchUp = c.catchUp;
    c.dirty.clear();
    c.view.clear();
    c.viewing = false;
    c.catchUp = false;
    c.late.clear();
    /** A SIGNAL's one outcome besides a paint: it leaves `dirty`, so no later path (close, retry, failure) names it again. */
    const skip = (msg: number, reason: string): void => {
      const d = dirty.get(msg);
      if (!d) return;
      dirty.delete(msg);
      observe.emit('react.signal_skipped', { conv_id: conv, msg_id: msg, rev: d.rev, reason });
    };
    try {
      // The messages in view bring the chat's stale ones along (R2: open chat / scroll).
      const ids = new Set<number>([...dirty.keys(), ...wantView]);
      if (viewing) for (const s of await deps.store.staleReacts(conv)) ids.add(s.serverId);
      const allKnown = catchUp ? await deps.store.allKnownReactRevs?.(conv) : undefined;
      const known = allKnown ?? await deps.store.knownRevs(conv, [...ids]);
      // A SIGNAL for a message this device does not store has nothing to refresh: no pull is owed for it.
      const stored = new Set(known.map((k) => k.msg));
      for (const msg of [...dirty.keys()]) if (!stored.has(msg)) skip(msg, 'not_held');
      // A SIGNAL for a rev this device already holds (its own ACK, an earlier pull) needs no call.
      const msgs = known.filter((k) => {
        const d = dirty.get(k.msg);
        const asked = wantView.has(k.msg) || !d || d.rev > k.rev;
        if (!asked) skip(k.msg, 'rev_held');
        return asked;
      });
      if (msgs.length === 0) {
        answered(c);
        return;
      }
      const reason = dirty.size > 0 ? 'signal' : 'view';
      for (const part of chunk(msgs, REACT_PULL_MAX_MSGS)) {
        let after: number | undefined;
        let anchor: string | undefined;
        do {
          const wait = c.nextStart - now();
          if (wait > 0) await new Promise<void>((resolve) => {
            c.resume = resolve;
            c.throttle = deps.setTimer(resolve, wait);
          });
          c.throttle = null;
          c.resume = null;
          if (!open.has(conv)) {
            // The chat left the screen while this pull waited: what it still owed is stale now, and no paint follows.
            const owed = [...dirty].map(([msg, d]) => ({ msg, rev: d.rev, by: d.by }));
            for (const { msg } of owed) skip(msg, 'chat_closed');
            await markStale(conv, owed, me);
            return;
          }
          c.nextStart = now() + REACT_PULL_MIN_INTERVAL_MS;
          // One pull_start / pull_end pair per call, so a paged answer (max_bytes, next_after) shows as its pages.
          const began = now();
          observe.emit('react.pull_start', { conv_id: conv, reason, msgs_asked: part.length });
          let res: PullRes;
          try {
            res = await deps.api.pull({
              ...(viewing && { queue: 'priority' as const }),
              chats: [{ conv, ...(active === conv && { active: true }), msgs: part, ...(after !== undefined && { after, anchor: anchor! }) }],
            });
          } catch (err) {
            observe.emit('react.pull_end', { conv_id: conv, reason, msgs_asked: part.length, msgs_answered: 0, bytes: 0, status: 'error', ms: now() - began });
            throw err;
          }
          const answer = res.chats.find((x) => x.conv === conv);
          observe.emit('react.pull_end', {
            conv_id: conv, reason, msgs_asked: part.length, msgs_answered: answer && 'msgs' in answer ? answer.msgs.length : 0,
            bytes: observing ? JSON.stringify(res).length : 0,
            status: !answer ? 'error' : 'msgs' in answer ? 'ok' : answer.status.toLowerCase(), ms: now() - began,
          });
          if (!answer) throw new Error('reaction pull omitted its chat');
          if (!('msgs' in answer)) {
            // LOG_EXPIRED / FORBIDDEN: there is no state to apply, so no paint of what this chunk was owed.
            for (const { msg } of part) skip(msg, `pull_${answer.status.toLowerCase()}`);
            break;
          }
          const next = answer.next_after;
          if (next !== undefined && next <= (after ?? 0)) throw new Error('reaction pull cursor did not advance');
          const checked = part.filter(({ msg }) => msg > (after ?? 0) && (next === undefined || msg <= next)).map(({ msg }) => msg);
          // VERIFY: what was on screen, against what the server holds now (a message the answer leaves out is current).
          for (const k of part) {
            if (!wantView.has(k.msg) || !checked.includes(k.msg)) continue;
            const serverRev = answer.msgs.find((m) => m.msg === k.msg)?.rev ?? k.rev;
            observe.emit('react.verify', { conv_id: conv, msg_id: k.msg, local_rev: k.rev, server_rev: serverRev, match: serverRev <= k.rev });
          }
          if (deps.early) {
            // A message this device does not store is not drawn, and a rev it already holds is not news: the store's rule, in memory.
            const held = new Map(known.map((k) => [k.msg, k.rev]));
            const newer = answer.msgs.filter((m) => m.rev > (held.get(m.msg) ?? Number.POSITIVE_INFINITY));
            if (newer.length > 0) deps.early(conv, newer);
          }
          const applied = await deps.store.applyReactState(conv, answer.msgs, {
            ...(answer.latest_on_mine && { latestOnMine: answer.latest_on_mine }),
            checked,
          });
          const effects = new Map<string, 'big'>();
          const rendered = applied.map((a) => {
            const d = dirty.get(a.serverId);
            if (!d || a.rev < d.rev) return { ...a, added: [] };
            if (d.effect === 'big') effects.set(`${a.conv}:${a.serverId}`, 'big');
            return a;
          });
          if (rendered.length > 0) deps.applied(rendered, effects);
          // The store holds the rev: the window draws from it (an early draw came first, so this is the conservative end), against the commit the SIGNAL named.
          // Every SIGNAL this page answers ends here in one event: converged, or signal_skipped with the reason there is no paint to time.
          const painted = now();
          const appliedRev = new Map(applied.map((a) => [a.serverId, a.rev]));
          for (const msg of checked) {
            const d = dirty.get(msg);
            if (d) {
              const got = appliedRev.get(msg);
              if (got !== undefined && got >= d.rev) {
                // A SIGNAL that names no commit time (an older core, the test server) is painted but cannot be timed.
                if (d.commit !== undefined) {
                  dirty.delete(msg);
                  observe.emit('react.converged', { conv_id: conv, msg_id: msg, rev: d.rev, converge_ms: painted - d.commit, same_host: true });
                } else skip(msg, 'no_commit_time');
              } else {
                // Nothing newer was applied: the store already holds the rev (another pull got there first), or the answer is behind the SIGNAL.
                const seen = Math.max(got ?? 0, answer.msgs.find((m) => m.msg === msg)?.rev ?? 0, known.find((k) => k.msg === msg)?.rev ?? 0);
                skip(msg, seen >= d.rev ? 'rev_held' : 'answer_older');
              }
            }
            wantView.delete(msg);
            dirty.delete(msg);
          }
          anchor ??= res.synced_at;
          after = next;
        } while (after !== undefined);
      }
      answered(c);
    } catch (err) {
      deps.failed?.(conv, err);
      // What it still owed, named before the SIGNALs are skipped: a chat that is closed marks these stale below.
      const marks = [...new Set([...dirty.keys(), ...wantView])].map((msg) => ({ msg, rev: dirty.get(msg)?.rev ?? Number.MAX_SAFE_INTEGER, by: dirty.get(msg)?.by ?? me }));
      if (!open.has(conv)) for (const msg of [...dirty.keys()]) skip(msg, 'chat_closed');
      if (open.has(conv)) {
        for (const [msg, d] of dirty) {
          const pending = c.dirty.get(msg);
          if (!pending || d.rev > pending.rev) c.dirty.set(msg, d);
        }
        for (const msg of wantView) c.view.add(msg);
        c.viewing ||= viewing;
        c.catchUp ||= catchUp;
        retryLater(conv, c);
      }
      await markStale(conv, marks, me);
    }
    // Signals that came while this chat was closed and the pull was applying: the apply cleared their stale mark.
    const late = [...c.late].map(([msg, v]) => ({ msg, ...v }));
    c.late.clear();
    await markStale(conv, late, me);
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

  /** R2: something is owed. The pull starts in the next microtask, so every signal of this tick is in it; a pull already in flight picks the rest up after. */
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
  function close(conv: number, me: string): void {
    const c = chats.get(conv);
    if (!c) return;
    c.retry?.();
    c.retry = null;
    c.due = false;
    c.throttle?.();
    c.throttle = null;
    c.resume?.();
    c.fails = 0;
    const items = [...c.dirty].map(([msg, d]) => ({ msg, rev: d.rev, by: d.by }));
    for (const i of items) observe.emit('react.signal_skipped', { conv_id: conv, msg_id: i.msg, rev: i.rev, reason: 'chat_closed' });
    c.dirty.clear();
    c.view.clear();
    c.viewing = false;
    c.catchUp = false;
    // A pull in flight applies on; its answer may clear what is marked here, so the marks are repeated when it ends.
    if (c.flight) for (const i of items) c.late.set(i.msg, { rev: i.rev, by: i.by });
    void markStale(conv, items, me);
  }

  function viewAll(v: ReactView, catchUp = false): Promise<void> {
    const me = deps.me();
    const next = new Set([...v.open, ...(v.active === null ? [] : [v.active])]);
    for (const conv of open) if (!next.has(conv)) close(conv, me);
    open = next;
    active = v.active;
    lastView = { active: v.active, open: [...v.open], visible: { ...v.visible } };
    // The active chat first.
    const order = [...next].sort((a, b) => Number(b === v.active) - Number(a === v.active));
    const flights: Promise<void>[] = [];
    for (const conv of order) {
      const c = chatOf(conv);
      const visible = v.visible[conv] ?? [];
      for (const id of visible.slice(-REACT_PULL_MAX_MSGS)) c.view.add(id);
      // A chat with nothing in view still owes its stale messages.
      c.viewing = true;
      c.due = true;
      c.catchUp ||= catchUp;
      const current = c.flight;
      flights.push(catchUp && current ? current.then(() => run(conv)) : run(conv));
    }
    return Promise.all(flights).then(() => undefined);
  }

  return {
    signal(s, me) {
      const items = s.msgs.map((m) => ({ msg: m.msg, rev: m.rev, by: m.by, effect: m.effect, commit: m.commit_ms }));
      for (const i of items) observe.emit('react.signal_recv', { conv_id: s.conv, msg_id: i.msg, rev: i.rev, commit_ms: i.commit });
      if (!open.has(s.conv)) {
        // Not on screen: the SIGNAL only marks the message stale, so no paint of this rev is owed.
        for (const i of items) observe.emit('react.signal_skipped', { conv_id: s.conv, msg_id: i.msg, rev: i.rev, reason: 'chat_closed' });
        // R1: not on screen. If a pull of this chat is applying, its answer may clear the mark: it is repeated after.
        const c = chats.get(s.conv);
        if (c?.flight) for (const i of items) c.late.set(i.msg, { rev: i.rev, by: i.by });
        void markStale(s.conv, items, me);
        return;
      }
      const c = chatOf(s.conv);
      for (const i of items) {
        const held = c.dirty.get(i.msg);
        // A SIGNAL for a message that is already waiting for its pull is folded into it: the older rev is throttled (never pulled for itself).
        if (held) observe.emit('react.signal_skipped', { conv_id: s.conv, msg_id: i.msg, rev: Math.min(i.rev, held.rev), reason: 'throttled' });
        // The newest rev wins, with its own effect and commit time (a merged SIGNAL keeps the last effect per message).
        if (!held || i.rev >= held.rev) c.dirty.set(i.msg, { rev: i.rev, effect: i.effect, by: i.by, commit: i.commit });
      }
      kick(s.conv);
    },
    view(v) {
      void viewAll(v);
    },
    pullPriority() {
      return viewAll(lastView, deps.store.allKnownReactRevs !== undefined);
    },
    stop() {
      const previous = open;
      open = new Set();
      for (const conv of previous) close(conv, deps.me());
    },
    queues,
    isOpen: (conv) => open.has(conv),
  };
}
