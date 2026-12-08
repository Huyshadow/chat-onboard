import type { AppliedReact } from '@shared/domain/chat-domain';
import { MAX_REACT_VIEW_CHATS } from '@shared/limits';
import type { ReactPuller } from './react-pull';
import { noopObserver, type ReactObserver } from './react-observe';
import { errorFields } from '@shared/observe/counts-hash';
import type { ReactQueues } from './react-queues';
import type { ReactionCache } from './reaction-cache';

/**
 * The scheduled sync (spec §6): the safety net under SIGNALs. 30 s after start, then every 10 min, it catches up every chat that was not
 * synced for 24 h (never synced first, oldest first; past the 2 d hard limit ahead of the rest) on the background queue, at most 20 chats
 * a run. With the react log a catch-up is the same thing for every chat, whatever its age: pull the log from the chat's cursor, page by
 * page, and fold it (a chat the server has pruned past its cursor answers RESYNC_REQUIRED, which the pull itself handles). There is no
 * delta or snapshot any more. `last_react_sync_at` moves to this device's clock when a catch-up completes, in the transaction of its last
 * page. A chat that is open is the priority pull's; one I left (FORBIDDEN) is not asked again. A failed catch-up ends the run: the chats
 * are still due, and the next run asks again.
 */

export const REACT_SYNC_FIRST_MS = 30_000;
export const REACT_SYNC_EVERY_MS = 600_000;
export const REACT_SYNC_TARGET_MS = 86_400_000;
export const REACT_SYNC_HARD_MS = 172_800_000;
/** Chats caught up in one run. */
export const REACT_SYNC_CHATS = 20;

export interface ReactSyncSchedule {
  /** First run after REACT_SYNC_FIRST_MS, then one every REACT_SYNC_EVERY_MS. */
  start(): void;
  stop(): void;
  /** One run now; settles when its catch-ups are done. A run that is already going is the one returned. */
  runOnce(): Promise<void>;
}

export interface ReactSyncDeps {
  store: Pick<ReactionCache, 'dueReactChats'>;
  /** The receiver's queues: each catch-up runs on the background one, which waits while a priority pull has work. */
  queues: Pick<ReactQueues, 'background'>;
  /** The receiver's log catch-up (`ReactPuller.catchUp`). */
  catchUp: ReactPuller['catchUp'];
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  /** False when the app is in the background, on low power, on a metered link, or while priority has work. */
  canRun(): boolean;
  /** The chat is on screen: its priority pull owns it. */
  isOpen(conv: number): boolean;
  /** What a catch-up applied (the Page re-reads it). Called only when something applied. */
  applied(applied: AppliedReact[]): void;
  /** A catch-up or its apply failed; `conv` is the chat. */
  failed?(err: unknown, conv?: number): void;
  /** Observability events (the `error` row of a failed catch-up). */
  observe?: ReactObserver;
}

export function createReactSyncSchedule(deps: ReactSyncDeps): ReactSyncSchedule {
  const observe = deps.observe ?? noopObserver;
  /** A failure of the sync: the host hears it, and the harness gets an `error` row (the stack's hash, never its message). */
  const failed = (err: unknown, conv?: number): void => {
    deps.failed?.(err, conv);
    observe.emit('error', { ...(conv !== undefined && { conv_id: conv }), ...errorFields(err, { type: 'sync_failed', component: 'react-sync', retryable: true }) });
  };
  let cancel: (() => void) | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  // FORBIDDEN: I am not in the chat any more. Its conv_state stays due, so it is skipped here for the rest of the session.
  const left = new Set<number>();

  /** One chat's catch-up waits its turn on the background queue; the queue never starts it while a priority pull has work. true: the run goes on. */
  const queued = (conv: number): Promise<boolean> => new Promise((resolve) => {
    deps.queues.background(async () => {
      if (stopped || !deps.canRun()) { resolve(false); return; }
      // At its turn a chat that got opened meanwhile is left out; the run goes on with the next one.
      if (deps.isOpen(conv)) { resolve(true); return; }
      try {
        const result = await deps.catchUp(conv, {
          reason: 'scheduled', stamp: true,
          gate: () => !stopped && deps.canRun() && !deps.isOpen(conv),
          onApplied: (applied) => { if (applied.length > 0) deps.applied(applied.map((a) => ({ ...a, added: [] }))); },
        });
        if (result.status === 'forbidden') left.add(conv);
        resolve(result.status !== 'aborted' || (!stopped && deps.canRun()));
      } catch (err) {
        failed(err, conv);
        resolve(false);
      }
    });
  });

  async function run(): Promise<void> {
    if (!deps.canRun()) return;
    const now = deps.now();
    // Open chats and chats I left take slots in the store's list without being asked for: ask for that many more.
    const due = (await deps.store.dueReactChats(now, REACT_SYNC_CHATS + MAX_REACT_VIEW_CHATS + left.size))
      .filter((d) => !left.has(d.conv) && !deps.isOpen(d.conv));
    const overdue = (last: number | null) => last === null || now - last > REACT_SYNC_HARD_MS;
    const rest = [...due.filter((d) => overdue(d.lastReactSyncAt)), ...due.filter((d) => !overdue(d.lastReactSyncAt))].slice(0, REACT_SYNC_CHATS);
    for (const d of rest) {
      if (!(await queued(d.conv))) return;
    }
  }

  function runOnce(): Promise<void> {
    if (!running) {
      running = run().catch((err) => { failed(err); }).finally(() => { running = null; });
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
