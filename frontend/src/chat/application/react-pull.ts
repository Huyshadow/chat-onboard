import type { AppliedReact, PullReq, PullRes, ReactSignal, ReactView } from '@shared/domain/chat-domain';
import { REACT_PULL_DEBOUNCE_MS, REACT_PULL_MAX_MSGS } from '@shared/limits';
import { createReactQueues, type ReactQueues } from './react-queues';
import type { ReactionCache } from './reaction-cache';

export type { ReactView };

/**
 * The receiver (R0 to R6, the store side is `applyReactState`). A REACT_SIGNAL carries no counts: for a chat that is open its
 * message ids go into that chat's dirty set (R0), the first one starts a 300 ms timer and ONE pull asks for all of them (R2), one
 * pull in flight per chat and the signals during it give exactly one more after. For a chat that is not open the messages become
 * `react_stale` (R1, and the badge for another member's reaction on my message) and nothing is pulled. Opening a chat or
 * scrolling pulls what is in view plus the stale messages of that chat. The store applies an answer by the one rule `rev <= local
 * skips` (R3, R4); what it says went up is what the Page may play (R5, R6), with the SIGNAL's `big` effect (D4).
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
  /** The two pull queues. The scheduled sync (react-sync-schedule) runs its calls on the background one, so they share the pause. */
  readonly queues: ReactQueues;
  /** The chat is on screen: the priority pull owns it, the scheduled sync leaves it alone. */
  isOpen(conv: number): boolean;
}

export interface ReactPullDeps {
  api: ReactPullApi;
  store: Pick<ReactionCache, 'applyReactState' | 'markReactStale' | 'staleReacts' | 'knownRevs'>;
  setTimer(fn: () => void, ms: number): () => void;
  me(): string;
  /** What a pull applied, and which messages carry the SIGNAL's big effect (`${conv}:${serverId}`). Called only when something applied. */
  applied(applied: AppliedReact[], effects: Map<string, 'big'>): void;
  /** Messages of this chat were marked stale (the badge may have moved): the list reads its counts again. */
  marked?(conv: number): void;
  /** A pull or a write failed (the ids are stale again, so the next view or SIGNAL pulls them). */
  failed?(conv: number, err: unknown): void;
}

interface Dirty { rev: number; effect: 'big' | undefined; by: string }

interface Chat {
  /** R0: what SIGNALs named, newest rev (and the effect of that one) per message. */
  dirty: Map<number, Dirty>;
  /** Messages in view, to pull whatever their rev. */
  view: Set<number>;
  /** The Page showed this chat: its stale messages are pulled too, even when nothing is in view. */
  viewing: boolean;
  timer: (() => void) | null;
  /** The debounce ran out or the view asked: the next free moment pulls. */
  due: boolean;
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
  const queues = createReactQueues({ setTimer: deps.setTimer });

  const chatOf = (conv: number): Chat => {
    let c = chats.get(conv);
    if (!c) {
      c = { dirty: new Map(), view: new Set(), viewing: false, timer: null, due: false, flight: null, late: new Map() };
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

  /** One chat's pull: everything it is owed, one call per 200 messages. */
  async function pull(conv: number): Promise<void> {
    const c = chatOf(conv);
    const me = deps.me();
    const dirty = new Map(c.dirty);
    const wantView = new Set(c.view);
    const viewing = c.viewing;
    c.dirty.clear();
    c.view.clear();
    c.viewing = false;
    c.late.clear();
    const effects = new Map<string, 'big'>();
    try {
      // The messages in view bring the chat's stale ones along (R2: open chat / scroll).
      const ids = new Set<number>([...dirty.keys(), ...wantView]);
      if (viewing) for (const s of await deps.store.staleReacts(conv)) ids.add(s.serverId);
      const known = await deps.store.knownRevs(conv, [...ids]);
      // A SIGNAL for a rev this device already holds (its own ACK, an earlier pull) needs no call.
      const msgs = known.filter((k) => {
        const d = dirty.get(k.msg);
        return wantView.has(k.msg) || !d || d.rev > k.rev;
      });
      if (msgs.length === 0) return;
      const applied: AppliedReact[] = [];
      for (const part of chunk(msgs, REACT_PULL_MAX_MSGS)) {
        const res = await deps.api.pull({ ...(viewing && { queue: 'priority' as const }), chats: [{ conv, ...(active === conv && { active: true }), msgs: part }] });
        const answer = res.chats.find((x) => x.conv === conv);
        // FORBIDDEN (I left the chat) or nothing for it: there is nothing to apply, and nothing to keep stale either.
        if (!answer || !('msgs' in answer)) continue;
        applied.push(...await deps.store.applyReactState(conv, answer.msgs, {
          ...(answer.latest_on_mine && { latestOnMine: answer.latest_on_mine }),
          checked: part.map((k) => k.msg),
        }));
      }
      // D4: the effect rides with the dirty id and plays once the pull has applied that rev.
      for (const a of applied) {
        const d = dirty.get(a.serverId);
        if (d?.effect === 'big' && a.rev >= d.rev) effects.set(`${a.conv}:${a.serverId}`, 'big');
      }
      if (applied.length > 0) deps.applied(applied, effects);
    } catch (err) {
      // Not lost: these messages are stale, and the next view or SIGNAL pulls them.
      deps.failed?.(conv, err);
      await markStale(conv, [...new Set([...dirty.keys(), ...wantView])].map((msg) => ({ msg, rev: Number.MAX_SAFE_INTEGER, by: dirty.get(msg)?.by ?? me })), me);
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
    c.due = false;
    const flight = queues.priority(() => pull(conv)).finally(() => {
      c.flight = null;
      if (c.due) void run(conv);
    });
    c.flight = flight;
    return flight;
  }

  /** R2: the first dirty id starts the timer; whatever collects until it runs goes into one pull. */
  function arm(conv: number): void {
    const c = chatOf(conv);
    if (c.timer) return;
    c.timer = deps.setTimer(() => {
      c.timer = null;
      c.due = true;
      void run(conv);
    }, REACT_PULL_DEBOUNCE_MS);
  }

  /** A chat that closed: what it collected is stale now, nothing is pulled for it. */
  function close(conv: number, me: string): void {
    const c = chats.get(conv);
    if (!c) return;
    c.timer?.();
    c.timer = null;
    c.due = false;
    const items = [...c.dirty].map(([msg, d]) => ({ msg, rev: d.rev, by: d.by }));
    c.dirty.clear();
    c.view.clear();
    c.viewing = false;
    // A pull in flight applies on; its answer may clear what is marked here, so the marks are repeated when it ends.
    if (c.flight) for (const i of items) c.late.set(i.msg, { rev: i.rev, by: i.by });
    void markStale(conv, items, me);
  }

  function viewAll(v: ReactView): Promise<void> {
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
      flights.push(run(conv));
    }
    return Promise.all(flights).then(() => undefined);
  }

  return {
    signal(s, me) {
      const items = s.msgs.map((m) => ({ msg: m.msg, rev: m.rev, by: m.by, effect: m.effect }));
      if (!open.has(s.conv)) {
        // R1: not on screen. If a pull of this chat is applying, its answer may clear the mark: it is repeated after.
        const c = chats.get(s.conv);
        if (c?.flight) for (const i of items) c.late.set(i.msg, { rev: i.rev, by: i.by });
        void markStale(s.conv, items, me);
        return;
      }
      const c = chatOf(s.conv);
      for (const i of items) {
        const held = c.dirty.get(i.msg);
        // The newest rev wins, with its own effect (a merged SIGNAL keeps the last effect per message).
        if (!held || i.rev >= held.rev) c.dirty.set(i.msg, { rev: i.rev, effect: i.effect, by: i.by });
      }
      arm(s.conv);
    },
    view(v) {
      void viewAll(v);
    },
    pullPriority() {
      return viewAll(lastView);
    },
    queues,
    isOpen: (conv) => open.has(conv),
  };
}
