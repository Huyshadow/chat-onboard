import type { StoredMessage } from '@shared/domain/chat-domain';
import { backoffDelay } from './backoff';
import type { ReactOp } from './react-apply';

/** One row of my update log, from a MSG_BATCH push, a getDifference page or an ACK. It covers (pts − ptsCount, pts]. */
export interface Update {
  pts: number; ptsCount: number; kind: string; convId: number; serverId?: number; message?: StoredMessage;
  /** conv, member_add, member_remove: the conversation as it is now. Not in `members` after a member_remove: I left. */
  conv?: { convId: number; kind: string; title: string | null; members: string[] };
  /** kind recall: the server_id it withdrew (G5). */
  refSeq?: number;
  /** A message that was recalled since: its body and attachment are gone. */
  recalled?: boolean;
  /** kind read (v1/3): my read id in the chat now and when it moved (ms; 0 when never said). */
  read?: { upTo: number; readAt: number };
  /** kind react (v1/4, §8.8): the message's full reaction set at `rev`, and the tap that wrote it (see react-apply.ts). */
  /** kind react_read (v1/5): the message and the rev my REACT_READ saw; my other devices apply it as "read" (no animation). */
  reactRead?: { serverId: number; rev: number };
  react?: { serverId: number; rev: number; rows: { userId: string; reactKey: string; count: number }[]; op?: ReactOp };
}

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
  /** Resolves true once the updates are saved (or were already), false when their save failed (a retry is scheduled). */
  push(updates: Update[]): Promise<boolean>;
  difference(page: { updates: Update[]; pts: number; more: boolean }): Promise<void>;
  /** The fetch failed. The wait is max(retryAfterMs, backoff), so an HTTP 429's Retry-After is honoured, even by reconnect. */
  differenceFailed(retryAfterMs?: number): void;
  trigger(reason: 'login' | 'reconnect' | 'idle' | 'front' | 'sync_needed'): void;
}

export const GAP_MS = 500, FAR_GAP = 20;
/** Applied-ahead updates kept at most; beyond that the holes are too many to wait out, so getDifference runs now. */
export const AHEAD_MAX = 1000;

type RetryReason = 'network' | 'server' | 'save';
/** A second failure during a wait keeps the stricter reason. */
const RETRY_RANK: Record<RetryReason, number> = { network: 0, server: 1, save: 2 };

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
  // 'network' (the fetch failed) may be skipped by reconnect/login. 'server' (a 429 Retry-After) and 'save' (the local
  // DB failed) never are.
  let retryReason: RetryReason | null = null;
  // A loop ended with only holes left: onCaughtUp fires once a push fills them.
  let owedCaughtUp = false;
  let attempt = 0;
  let chain: Promise<void> = Promise.resolve();

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task);
    chain = next.then(() => undefined, () => undefined);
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
    // The new loop fires onCaughtUp on its own.
    owedCaughtUp = false;
    deps.getDifference(committedPts);
  }

  function request(skipNetworkWait = false) {
    if (inFlight) { again = true; return; }
    if (retryTimer) {
      // Skipping a save's wait would loop on a failing DB; skipping a 429's would ignore the server.
      if (!skipNetworkWait || retryReason !== 'network') return;
      cancelRetry();
    }
    startDifference();
  }

  function retryLater(reason: RetryReason, minMs = 0) {
    cancelHoles();
    if (retryTimer) {
      if (RETRY_RANK[reason] > RETRY_RANK[retryReason ?? 'network']) retryReason = reason;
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
      owedCaughtUp = false;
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
      owedCaughtUp = false;
      if (inFlight) again = true;
      else { cancelRetry(); startDifference(); }
      return true;
    }
    if (owedCaughtUp && ahead.size === 0 && !inFlight && !retryTimer) {
      owedCaughtUp = false;
      deps.onCaughtUp?.();
    }
    // Spec §6.3: missing = pts − pts_count − my pts, for each update still waiting on a hole. A fetch in flight
    // re-checks the holes when its loop ends, so it is not asked twice.
    if (!inFlight && fresh.some((u) => ahead.get(u.pts - u.ptsCount) === u && u.pts - u.ptsCount - committedPts >= FAR_GAP)) {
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
        if (await take(updates, committedPts)) return true;
        if (inFlight) again = true;
        else retryLater('save');
        return false;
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
          // A hole left over from the loop asks now when ≥ FAR_GAP are missing, else it is timed from now.
          let lowestStart = Infinity, highestStart = 0;
          for (const start of ahead.keys()) {
            lowestStart = Math.min(lowestStart, start);
            highestStart = Math.max(highestStart, start);
          }
          if (lowestStart - committedPts >= FAR_GAP) { startDifference(); return; }
          armHole(highestStart);
          owedCaughtUp = true;
          return;
        }
        deps.onCaughtUp?.();
      });
    },

    differenceFailed(retryAfterMs) {
      inFlight = false;
      again = false;
      retryLater(retryAfterMs === undefined ? 'network' : 'server', retryAfterMs);
    },

    trigger(reason) {
      request(reason === 'reconnect' || reason === 'login');
    },
  };
}
