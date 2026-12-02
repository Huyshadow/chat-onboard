import type { AppliedReact, PullChatReq, PullRes } from '@shared/domain/chat-domain';
import { MAX_REACT_VIEW_CHATS, REACT_PULL_MAX_MSGS } from '@shared/limits';
import type { ReactPullApi } from './react-pull';
import { noopObserver, type ReactObserver } from './react-observe';
import type { ReactQueues } from './react-queues';
import type { ReactionCache, ReactionSyncCheckpoint } from './reaction-cache';

/**
 * The scheduled sync (spec §6): the safety net under SIGNALs. 30 s after start, then every 10 min, it asks the server about every
 * chat that was not synced for 24 h (never synced first, oldest first; past the 2 d hard limit ahead of the rest) on the
 * background queue, at most 3 calls a run. A chat last synced at most 7 d ago (the server's log keeps 7 d) gets a delta: every
 * message changed since, whether this device asked about it or not. Any other chat gets a snapshot of its newest 200 messages (at
 * most 2 chats per call, only messages with reactions come back). A delta that answers LOG_EXPIRED keeps `last_react_sync_at` and the
 * chat is snapshotted next; so is one whose snapshot did not happen. `last_react_sync_at` only moves to the server's `synced_at`,
 * in the same transaction as the apply. A chat that is open is the priority pull's; one I left (FORBIDDEN) is not asked again.
 * A failed call ends the run: the chats are still due, and the next run asks again.
 */

export const REACT_SYNC_FIRST_MS = 30_000;
export const REACT_SYNC_EVERY_MS = 600_000;
export const REACT_SYNC_TARGET_MS = 86_400_000;
export const REACT_SYNC_HARD_MS = 172_800_000;
/** What the server's react log keeps: a delta from an older `since` answers LOG_EXPIRED. */
export const REACT_LOG_MS = 604_800_000;
export const REACT_SYNC_CALLS = 3;
export const REACT_SYNC_CHATS = 20;
export const REACT_SNAPSHOT_CHATS = 2;
export const REACT_SNAPSHOT_MAX = 200;

export interface ReactSyncSchedule {
  /** First run after REACT_SYNC_FIRST_MS, then one every REACT_SYNC_EVERY_MS. */
  start(): void;
  stop(): void;
  /** One run now; settles when its calls are done. A run that is already going is the one returned. */
  runOnce(): Promise<void>;
}

export interface ReactSyncDeps {
  store: Pick<ReactionCache, 'dueReactChats' | 'applyReactState' | 'staleReacts'>;
  /** The receiver's queues: the calls run on the background one, which waits while a priority pull has work. */
  queues: Pick<ReactQueues, 'background'>;
  api: ReactPullApi;
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  /** False when the app is in the background, on low power, on a metered link, or while priority has work. */
  canRun(): boolean;
  /** The chat is on screen: its priority pull owns it. */
  isOpen(conv: number): boolean;
  /** What a call applied (the Page plays and re-reads it). Called only when something applied. */
  applied(applied: AppliedReact[]): void;
  /** A call or an apply failed; `conv` is set when only that chat's apply did. */
  failed?(err: unknown, conv?: number): void;
  /** Sync events for the test harness (pull_start / pull_end of each call). Absent: nothing is emitted. */
  observe?: ReactObserver;
}

type Kind = 'delta' | 'snapshot';

interface Due { conv: number; last: number | null; checkpoint?: ReactionSyncCheckpoint }

interface Outcome {
  /** The call did not happen or did not get an answer: the run ends. */
  ended: boolean;
  /** Chats whose delta is older than the server's log: snapshotted next. */
  expired: Due[];
}

export function createReactSyncSchedule(deps: ReactSyncDeps): ReactSyncSchedule {
  const observe = deps.observe ?? noopObserver;
  const observing = observe !== noopObserver;
  let cancel: (() => void) | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  // LOG_EXPIRED answered and no snapshot applied yet: the next run asks for the snapshot, not another delta.
  const snapshotOwed = new Set<number>();
  // FORBIDDEN: I am not in the chat any more. Its conv_state stays due, so it is skipped here for the rest of the session.
  const left = new Set<number>();

  const kindOf = (d: Due, now: number): Kind => (d.checkpoint?.kind === 'snapshot' || snapshotOwed.has(d.conv) || d.last === null || now - d.last > REACT_LOG_MS ? 'snapshot' : 'delta');

  /** One call, on the background queue: at its turn a chat that got opened meanwhile is left out, and a run that must not go on ends. */
  async function call(kind: Kind, chats: Due[]): Promise<Outcome> {
    const asked: { due: Due; msgs: { msg: number; rev: number }[] }[] = [];
    for (const due of chats) {
      if (deps.isOpen(due.conv)) continue;
      try {
        // A delta carries what is stale here (the server answers those it changed since, and these too); a snapshot has no rev filter.
        const stale = kind === 'delta' ? (await deps.store.staleReacts(due.conv)).slice(0, REACT_PULL_MAX_MSGS) : [];
        asked.push({ due, msgs: stale.map((s) => ({ msg: s.serverId, rev: s.rev })) });
      } catch (err) {
        deps.failed?.(err, due.conv);
      }
    }
    if (asked.length === 0) return { ended: false, expired: [] };
    const expired: Due[] = [];
    while (asked.length > 0) {
      const reqChats = asked.map(({ due, msgs }): PullChatReq => ({
        conv: due.conv,
        ...(kind === 'snapshot' ? { max: REACT_SNAPSHOT_MAX } : { since: new Date(due.last!).toISOString() }),
        ...(due.checkpoint?.kind === kind && { after: due.checkpoint.after, anchor: due.checkpoint.anchor }),
        msgs,
      }));
      let res: PullRes;
      const reason = `scheduled_${kind}`;
      const asking = asked.reduce((n, a) => n + a.msgs.length, 0);
      const began = deps.now();
      observe.emit('react.pull_start', { reason, msgs_asked: asking });
      try {
        res = await deps.api.pull({ queue: 'scheduled', ...(kind === 'snapshot' && { mode: 'snapshot' as const }), chats: reqChats });
        if (res.chats.length === 0) throw new Error('empty reaction sync page');
      } catch (err) {
        observe.emit('react.pull_end', { reason, msgs_asked: asking, msgs_answered: 0, bytes: 0, status: 'error', ms: deps.now() - began });
        deps.failed?.(err);
        return { ended: true, expired };
      }
      observe.emit('react.pull_end', {
        reason, msgs_asked: asking, msgs_answered: res.chats.reduce((n, c) => n + ('msgs' in c ? c.msgs.length : 0), 0),
        bytes: observing ? JSON.stringify(res).length : 0, status: 'ok', ms: deps.now() - began,
      });
      let progressed = false;
      const updates: AppliedReact[] = [];
      for (const answer of res.chats) {
        const index = asked.findIndex((a) => a.due.conv === answer.conv);
        if (index < 0) continue;
        const a = asked[index]!;
        const checkpoint = a.due.checkpoint?.kind === kind ? a.due.checkpoint : undefined;
        const next = 'msgs' in answer ? answer.next_after : undefined;
        if (next !== undefined && next <= (checkpoint?.after ?? 0)) {
          deps.failed?.(new Error('reaction sync cursor did not advance'), a.due.conv);
          return { ended: true, expired };
        }
        if (!('msgs' in answer)) {
          if (answer.status === 'FORBIDDEN') left.add(a.due.conv);
          else if (kind === 'delta') {
            snapshotOwed.add(a.due.conv);
            expired.push({ conv: a.due.conv, last: a.due.last });
          }
        } else {
          try {
            const anchor = checkpoint?.anchor ?? res.synced_at;
            const syncedAt = Date.parse(anchor);
            const checked = a.msgs.filter(({ msg }) => msg > (checkpoint?.after ?? 0) && (next === undefined || msg <= next)).map(({ msg }) => msg);
            const applied = await deps.store.applyReactState(a.due.conv, answer.msgs, {
              ...(next === undefined && Number.isFinite(syncedAt) && { syncedAt }),
              ...(next !== undefined ? { checkpoint: { after: next, anchor, kind } } : (checkpoint && { checkpoint: null })),
              ...(kind === 'snapshot' && { snapshot: true }),
              ...(answer.latest_on_mine && { latestOnMine: answer.latest_on_mine }),
              ...(kind === 'delta' && { checked }),
            });
            updates.push(...applied.map((item) => ({ ...item, added: [] })));
            if (next !== undefined) {
              a.due.checkpoint = { after: next, anchor, kind };
              progressed = true;
              continue;
            }
            snapshotOwed.delete(a.due.conv);
          } catch (err) {
            deps.failed?.(err, a.due.conv);
          }
        }
        progressed = true;
        asked.splice(index, 1);
      }
      if (updates.length > 0) deps.applied(updates);
      if (!progressed || stopped || !deps.canRun()) return { ended: true, expired };
      for (let i = asked.length - 1; i >= 0; i--) {
        if (deps.isOpen(asked[i]!.due.conv)) asked.splice(i, 1);
      }
    }
    return { ended: false, expired };
  }

  /** The call waits its turn on the background queue; the queue never starts it while a priority pull has work. */
  const queued = (kind: Kind, chats: Due[]): Promise<Outcome> => new Promise((resolve) => {
    deps.queues.background(async () => {
      resolve(stopped || !deps.canRun() ? { ended: true, expired: [] } : await call(kind, chats));
    });
  });

  async function run(): Promise<void> {
    if (!deps.canRun()) return;
    const now = deps.now();
    // Open chats and chats I left take slots in the store's list without being asked for: ask for that many more.
    const due = (await deps.store.dueReactChats(now, REACT_SYNC_CALLS * REACT_SYNC_CHATS + MAX_REACT_VIEW_CHATS + left.size))
      .filter((d) => !left.has(d.conv) && !deps.isOpen(d.conv))
      .map((d): Due => ({ conv: d.conv, last: d.lastReactSyncAt, ...(d.checkpoint && { checkpoint: d.checkpoint }) }));
    const overdue = (d: Due) => d.last === null || now - d.last > REACT_SYNC_HARD_MS;
    const rest = [...due.filter(overdue), ...due.filter((d) => !overdue(d))];
    for (let calls = 0; calls < REACT_SYNC_CALLS && rest.length > 0; calls++) {
      // The first chat decides the call's kind; the next chats of that kind (in order) fill it.
      const kind = kindOf(rest[0]!, now);
      const cap = kind === 'snapshot' ? REACT_SNAPSHOT_CHATS : REACT_SYNC_CHATS;
      const take: Due[] = [];
      for (let i = 0; i < rest.length && take.length < cap;) {
        if (kindOf(rest[i]!, now) === kind) take.push(...rest.splice(i, 1));
        else i += 1;
      }
      const outcome = await queued(kind, take);
      if (outcome.ended) return;
      rest.unshift(...outcome.expired);
    }
  }

  function runOnce(): Promise<void> {
    if (!running) {
      running = run().catch((err) => { deps.failed?.(err); }).finally(() => { running = null; });
    }
    return running;
  }

  function arm(ms: number): void {
    cancel = deps.setTimer(() => {
      arm(REACT_SYNC_EVERY_MS);
      void runOnce();
    }, ms);
  }

  return {
    start() {
      if (cancel) return;
      stopped = false;
      arm(REACT_SYNC_FIRST_MS);
    },
    stop() {
      stopped = true;
      cancel?.();
      cancel = null;
    },
    runOnce,
  };
}
