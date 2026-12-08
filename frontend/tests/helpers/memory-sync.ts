import type { DifferencePageIn, DifferencePort } from '../../src/chat/application/engine/chat-engine';
import type { HistoryPageIn } from '../../src/chat/application/sync/history-sync';
import type { SyncStorage } from '../../src/chat/application/sync/sync-storage';
import type { ReceiptRow, StoredMessage, SyncPage } from '../../src/shared/domain/chat-domain';

/** The v1 sync tables in memory, for fakes of a session store: what was applied is kept in `pages`. */
export function memorySync(initial: { pts?: number } = {}) {
  let pts = initial.pts ?? 0;
  let offset = 0;
  const synced = new Map<number, number>();
  const receipts: ReceiptRow[] = [];
  const pages: SyncPage[] = [];
  // history_from per conversation and every history page saved (G7: only these, never pts or synced_id).
  const history = new Map<number, number | null>();
  const historyPages: { convId: number; messages: StoredMessage[]; historyFrom: number }[] = [];
  const sync: SyncStorage & { pages: SyncPage[]; history: Map<number, number | null>; historyPages: typeof historyPages } = {
    pages,
    history,
    historyPages,
    async applyUpdates(page) {
      pages.push(page);
      pts = page.snapshot ? page.pts : Math.max(pts, page.pts);
      for (const [c, s] of page.syncedIds) synced.set(c, Math.max(synced.get(c) ?? 0, s));
      for (const h of page.heads ?? []) {
        if (h.lastServerId <= (synced.get(h.convId) ?? 0)) continue;
        synced.set(h.convId, h.lastServerId);
        history.set(h.convId, null);
      }
    },
    loadHistoryFrom: async (convId) => history.get(convId) ?? null,
    async saveHistory(convId, messages, historyFrom) {
      historyPages.push({ convId, messages, historyFrom });
      const old = history.get(convId) ?? null;
      history.set(convId, old === null ? historyFrom : Math.min(old, historyFrom));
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
export function fakeDifference(pages: DifferencePageIn[] = []): DifferencePort & {
  asked: number[]; pages: DifferencePageIn[]; historyAsked: [number, number | undefined][]; historyPages: HistoryPageIn[]; resets: number;
} {
  const asked: number[] = [];
  const historyAsked: [number, number | undefined][] = [];
  const historyPages: HistoryPageIn[] = [];
  return {
    asked,
    pages,
    historyAsked,
    historyPages,
    resets: 0,
    async history(convId, before) {
      historyAsked.push([convId, before]);
      return historyPages.shift() ?? { messages: [], receipts: [] };
    },
    async getDifference(pts) {
      asked.push(pts);
      return pages.shift() ?? { updates: [], pts, more: false, receipts: [] };
    },
    reset() { this.resets++; },
  };
}

/** A wire message as a MSG_BATCH carries it. */
export interface PushedMessage { conv_id: number; server_id: number; server_msg_id: string; sender: string; body: string; ts: number; [k: string]: unknown }

/** A MSG_BATCH payload of one message update at `pts` (default: its server_id, one conversation counting from 0). */
export function pushOf(message: PushedMessage, pts = message.server_id) {
  return { updates: [{ pts, pts_count: 1, kind: 'message', conv_id: message.conv_id, server_id: message.server_id, message }] };
}
