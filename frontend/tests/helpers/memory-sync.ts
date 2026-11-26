import type { DifferencePageIn, DifferencePort } from '../../src/chat/application/chat-engine';
import type { SyncStorage } from '../../src/chat/application/sync-storage';
import type { ReceiptRow, SyncPage } from '../../src/shared/domain/chat-domain';

/** The v1 sync tables in memory, for fakes of a session store: what was applied is kept in `pages`. */
export function memorySync(initial: { pts?: number } = {}) {
  let pts = initial.pts ?? 0;
  let offset = 0;
  const synced = new Map<number, number>();
  const receipts: ReceiptRow[] = [];
  const pages: SyncPage[] = [];
  const sync: SyncStorage & { pages: SyncPage[] } = {
    pages,
    async applyUpdates(page) {
      pages.push(page);
      pts = page.snapshot ? page.pts : Math.max(pts, page.pts);
      for (const [c, s] of page.syncedIds) synced.set(c, Math.max(synced.get(c) ?? 0, s));
    },
    loadPts: async () => pts,
    loadServerOffset: async () => offset,
    saveServerOffset: async (ms) => { offset = ms; },
    loadSyncedIds: async () => new Map(synced),
    saveReceipts: async (rows) => { receipts.push(...rows); },
    loadReceipts: async () => [...receipts],
    clearCacheKeepUnsent: async () => { synced.clear(); },
  };
  return sync;
}

/** A getDifference client that answers `pages` in order, then "nothing newer" at the pts it was asked from. */
export function fakeDifference(pages: DifferencePageIn[] = []): DifferencePort & { asked: number[]; pages: DifferencePageIn[] } {
  const asked: number[] = [];
  return {
    asked,
    pages,
    async getDifference(pts) {
      asked.push(pts);
      return pages.shift() ?? { updates: [], pts, more: false, receipts: [] };
    },
    reset() {},
  };
}

/** A wire message as a MSG_BATCH carries it. */
export interface PushedMessage { conv_id: number; server_id: number; server_msg_id: string; sender: string; body: string; ts: number; [k: string]: unknown }

/** A MSG_BATCH payload of one message update at `pts` (default: its server_id, one conversation counting from 0). */
export function pushOf(message: PushedMessage, pts = message.server_id) {
  return { updates: [{ pts, pts_count: 1, kind: 'message', conv_id: message.conv_id, server_id: message.server_id, message }] };
}
