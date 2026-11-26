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
  /** One fetch per call; the caller hands the page to difference() or calls differenceFailed(). The queue follows `more` itself. */
  getDifference(pts: number): void;
  schedule(fn: () => void, ms: number): () => void;
  /** For backoffDelay's jitter; tests pin it. */
  random?: () => number;
  /** A getDifference loop ended with `more: false`, no open hole and no follow-up owed (spec D3 catch-up gate). */
  onCaughtUp?(): void;
}

export interface InboundQueue {
  /** The committed pts: the last one whose save succeeded. */
  readonly pts: number;
  push(updates: Update[]): Promise<void>;
  difference(page: { updates: Update[]; pts: number; more: boolean }): Promise<void>;
  /** The fetch failed. The wait is max(retryAfterMs, backoff), so an HTTP 429's Retry-After is honoured. */
  differenceFailed(retryAfterMs?: number): void;
  trigger(reason: 'login' | 'reconnect' | 'idle' | 'front' | 'sync_needed'): void;
}

export const GAP_MS = 500, FAR_GAP = 20;
/** Applied-ahead updates kept at most; beyond that the holes are too many to wait out, so getDifference runs now. */
export const AHEAD_MAX = 1000;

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
 * - Each hole gets its own 500 ms timer from the moment it was first seen, so the timer follows the lowest open hole.
 * - On a failed save pts rewinds to `committedPts`, `ahead` is dropped and getDifference runs again with backoff.
 * - getDifference always asks from `committedPts`, so an update whose save is still in flight is fetched again rather
 *   than lost if that save fails.
 */
export function createInboundQueue(deps: InboundQueueDeps, pts: number): InboundQueue {
  let committedPts = pts;
  const ahead = new Map<number, Update>();
  // Keyed by the start of the ahead update that revealed the hole below it; it fires only if pts is still below that.
  const holeTimers = new Map<number, () => void>();
  let inFlight = false;
  // A trigger or a failed push while a getDifference runs: ask once more when it ends.
  let again = false;
  let retryTimer: (() => void) | null = null;
  // 'network' (the fetch failed) may be skipped by reconnect/login; 'save' (the local DB failed) never is.
  let retryReason: 'network' | 'save' | null = null;
  let attempt = 0;
  let chain: Promise<void> = Promise.resolve();

  function serial(task: () => Promise<void>): Promise<void> {
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    return next;
  }

  function cancelHoles() {
    for (const cancel of holeTimers.values()) cancel();
    holeTimers.clear();
  }

  function cancelRetry() {
    retryTimer?.();
    retryTimer = null;
    retryReason = null;
  }

  function startDifference() {
    cancelHoles();
    inFlight = true;
    again = false;
    deps.getDifference(committedPts);
  }

  function request(skipNetworkWait = false) {
    if (inFlight) { again = true; return; }
    if (retryTimer) {
      // Skipping a save's wait would loop on a failing DB.
      if (!skipNetworkWait || retryReason !== 'network') return;
      cancelRetry();
    }
    startDifference();
  }

  function retryLater(reason: 'network' | 'save', minMs = 0) {
    cancelHoles();
    if (retryTimer) {
      if (reason === 'save') retryReason = 'save';
      return;
    }
    retryReason = reason;
    retryTimer = deps.schedule(() => {
      retryTimer = null;
      retryReason = null;
      startDifference();
    }, Math.max(minMs, backoffDelay(attempt++, deps.random)));
  }

  function armHole(start: number) {
    if (inFlight || retryTimer || holeTimers.has(start)) return;
    holeTimers.set(start, deps.schedule(() => {
      holeTimers.delete(start);
      if (committedPts < start) request();
    }, GAP_MS));
  }

  function raise(syncedIds: Map<number, number>, update: Update) {
    const serverId = update.message?.serverId ?? update.serverId;
    if (!ROW_KINDS.has(update.kind) || serverId === undefined) return;
    syncedIds.set(update.convId, Math.max(syncedIds.get(update.convId) ?? 0, serverId));
  }

  /** Saves the new updates of one page. `floor` is a getDifference page's pts: nothing below it is missing. */
  async function take(updates: Update[], floor: number): Promise<boolean> {
    const pending = new Map(ahead);
    // The highest pts already known; a fresh update starting above it reveals a new hole.
    let knownTop = Math.max(committedPts, floor);
    for (const update of ahead.values()) knownTop = Math.max(knownTop, update.pts);

    const fresh: Update[] = [];
    const newHoles: number[] = [];
    for (const update of [...updates].sort((a, b) => a.pts - b.pts)) {
      const start = update.pts - update.ptsCount;
      if (check(committedPts, update) === 'dup' || pending.get(start)?.pts === update.pts) continue;
      fresh.push(update);
      pending.set(start, update);
      if (start > knownTop) newHoles.push(start);
      knownTop = Math.max(knownTop, update.pts);
    }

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
    ahead.clear();
    if (!saved) {
      cancelHoles();
      return false;
    }
    attempt = 0;
    committedPts = pendingPts;
    for (const [start, update] of pending) ahead.set(start, update);
    for (const [start, cancel] of holeTimers) {
      if (start <= committedPts) { cancel(); holeTimers.delete(start); }
    }

    if (ahead.size >= AHEAD_MAX) {
      ahead.clear();
      cancelHoles();
      if (inFlight) again = true;
      else { cancelRetry(); startDifference(); }
      return true;
    }
    // Spec §6.3: missing = pts − pts_count − my pts, for each update still waiting on a hole.
    if (fresh.some((u) => ahead.get(u.pts - u.ptsCount) === u && u.pts - u.ptsCount - committedPts >= FAR_GAP)) {
      request();
      return true;
    }
    for (const start of newHoles) if (ahead.has(start)) armHole(start);
    return true;
  }

  return {
    get pts() { return committedPts; },

    push(updates) {
      return serial(async () => {
        if (await take(updates, committedPts)) return;
        if (inFlight) again = true;
        else retryLater('save');
      });
    },

    difference(page) {
      return serial(async () => {
        const saved = await take(page.updates, page.pts);
        if (!saved) { inFlight = false; retryLater('save'); return; }
        attempt = 0;
        if (!inFlight) return;
        if (page.more || again) { startDifference(); return; }
        inFlight = false;
        if (ahead.size > 0) {
          // A hole left over from the loop is timed from now.
          let highestStart = 0;
          for (const start of ahead.keys()) highestStart = Math.max(highestStart, start);
          armHole(highestStart);
          return;
        }
        deps.onCaughtUp?.();
      });
    },

    differenceFailed(retryAfterMs) {
      inFlight = false;
      again = false;
      retryLater('network', retryAfterMs);
    },

    trigger(reason) {
      request(reason === 'reconnect' || reason === 'login');
    },
  };
}
