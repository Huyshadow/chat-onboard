import type { StoredMessage } from '@shared/domain/chat-domain';
import { backoffDelay } from './backoff';

/** One row of my update log, from a MSG_BATCH push, a getDifference page or an ACK. It covers (pts − ptsCount, pts]. */
export interface Update { pts: number; ptsCount: number; kind: string; convId: number; serverId?: number; message?: StoredMessage }

export type Check = 'dup' | 'next' | 'gap';

export interface InboundQueueDeps {
  /**
   * Draws and saves `updates` with `newPts` and the raised `synced_id`s in ONE transaction. False (or a rejection) means
   * the save failed and none of it is stored.
   */
  apply(updates: Update[], newPts: number, syncedIds: Map<number, number>): Promise<boolean>;
  /** The caller runs the HTTP loop, then calls difference() per page or differenceFailed(). */
  getDifference(pts: number): void;
  schedule(fn: () => void, ms: number): () => void;
  /** For backoffDelay's jitter; tests pin it. */
  random?: () => number;
}

export interface InboundQueue {
  /** The committed pts: the last one whose save succeeded. */
  readonly pts: number;
  push(updates: Update[]): Promise<void>;
  difference(page: { updates: Update[]; pts: number; more: boolean }): Promise<void>;
  differenceFailed(): void;
  trigger(reason: 'login' | 'reconnect' | 'idle' | 'front' | 'sync_needed'): void;
}

export const GAP_MS = 500, FAR_GAP = 20;

/** Kinds that add a row to the conversation, so their server_id counts towards `synced_id`. */
const ROW_KINDS = new Set(['message', 'recall']);

/** Already have it, next in line, or a hole before it (spec §6.3). */
export function check(pts: number, update: Update): Check {
  const start = update.pts - update.ptsCount;
  return start < pts ? 'dup' : start === pts ? 'next' : 'gap';
}

/**
 * The client's inbound pts state machine (spec §6.3, F4). Pages are applied one at a time, in arrival order.
 *
 * - A gap update is applied (drawn and saved) at once, but pts and `synced_id` stay below the hole. It waits in
 *   `ahead`, keyed by the pts it starts after, and is passed once the hole fills.
 * - On a failed save pts rewinds to `committedPts`, `ahead` is dropped and getDifference runs again with backoff.
 * - getDifference always asks from `committedPts`, so an update whose save is still in flight is fetched again rather
 *   than lost if that save fails.
 */
export function createInboundQueue(deps: InboundQueueDeps, pts: number): InboundQueue {
  let committedPts = pts;
  const ahead = new Map<number, Update>();
  let inFlight = false;
  // A trigger or a failed push while a getDifference runs: ask once more when it ends.
  let again = false;
  let gapTimer: (() => void) | null = null;
  let retryTimer: (() => void) | null = null;
  let attempt = 0;
  let chain: Promise<void> = Promise.resolve();

  function serial(task: () => Promise<void>): Promise<void> {
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    return next;
  }

  function cancelGap() {
    gapTimer?.();
    gapTimer = null;
  }

  function startDifference() {
    cancelGap();
    inFlight = true;
    again = false;
    deps.getDifference(committedPts);
  }

  function request() {
    if (inFlight) again = true;
    // A pending backoff retry already owes one; skipping its wait would loop on a failing save.
    else if (!retryTimer) startDifference();
  }

  function retryLater() {
    cancelGap();
    if (retryTimer) return;
    retryTimer = deps.schedule(() => {
      retryTimer = null;
      startDifference();
    }, backoffDelay(attempt++, deps.random));
  }

  /** Re-arms or clears the gap timer after `ahead` changed. A hole of FAR_GAP or more asks right away. */
  function watchGap() {
    if (ahead.size === 0) { cancelGap(); return; }
    if (inFlight || retryTimer) return;
    const hole = Math.min(...ahead.keys()) - committedPts;
    if (hole >= FAR_GAP) { startDifference(); return; }
    gapTimer ??= deps.schedule(() => {
      gapTimer = null;
      request();
    }, GAP_MS);
  }

  function raise(syncedIds: Map<number, number>, update: Update) {
    const serverId = update.message?.serverId ?? update.serverId;
    if (!ROW_KINDS.has(update.kind) || serverId === undefined) return;
    syncedIds.set(update.convId, Math.max(syncedIds.get(update.convId) ?? 0, serverId));
  }

  /** Saves the new updates of one page. `floor` is a getDifference page's pts: nothing below it is missing. */
  async function take(updates: Update[], floor: number): Promise<boolean> {
    const fresh: Update[] = [];
    for (const update of [...updates].sort((a, b) => a.pts - b.pts)) {
      const start = update.pts - update.ptsCount;
      if (check(committedPts, update) === 'dup' || ahead.get(start)?.pts === update.pts) continue;
      if (fresh.some((u) => u.pts === update.pts)) continue;
      fresh.push(update);
    }
    const pending = new Map(ahead);
    for (const update of fresh) pending.set(update.pts - update.ptsCount, update);

    // pts only moves across contiguous updates, so `synced_id` never passes a hole (F9).
    let pendingPts = Math.max(committedPts, floor);
    const syncedIds = new Map<number, number>();
    for (const [start, update] of pending) {
      if (update.pts <= pendingPts) { raise(syncedIds, update); pending.delete(start); }
    }
    for (let next = pending.get(pendingPts); next; next = pending.get(pendingPts)) {
      pending.delete(pendingPts);
      raise(syncedIds, next);
      pendingPts = next.pts;
    }
    if (fresh.length === 0 && pendingPts === committedPts && syncedIds.size === 0) return true;

    let saved = false;
    try { saved = await deps.apply(fresh, pendingPts, syncedIds); }
    catch { /* A rejected save is a failed save. */ }
    if (!saved) {
      ahead.clear();
      return false;
    }
    attempt = 0;
    committedPts = pendingPts;
    ahead.clear();
    for (const [start, update] of pending) ahead.set(start, update);
    return true;
  }

  return {
    get pts() { return committedPts; },

    push(updates) {
      return serial(async () => {
        if (await take(updates, committedPts)) { watchGap(); return; }
        if (inFlight) again = true;
        else retryLater();
      });
    },

    difference(page) {
      return serial(async () => {
        const saved = await take(page.updates, page.pts);
        if (!inFlight) { if (saved) watchGap(); else retryLater(); return; }
        if (!saved) { inFlight = false; retryLater(); return; }
        if (page.more || again) { startDifference(); return; }
        inFlight = false;
        watchGap();
      });
    },

    differenceFailed() {
      inFlight = false;
      again = false;
      retryLater();
    },

    trigger() {
      request();
    },
  };
}
