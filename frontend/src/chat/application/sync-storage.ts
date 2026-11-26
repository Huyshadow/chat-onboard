import type { ReceiptRow, SyncPage } from '@shared/domain/chat-domain';

export type { ReceiptRow, SyncPage };

/**
 * The v1 ERD's `account_store`, `conv_state` and `conv_receipts`, as the client stores see them (SQLite behind the DAL,
 * IndexedDB in the browser). The engine's inbound queue writes every page through `applyUpdates`.
 */
export interface SyncStorage {
  /**
   * One transaction: messages (first copy kept), synced_id and pts (raised), the view head (cursor, last_seq) of every
   * conversation a message lands in, my read id (`readIds`) and recalls. Idempotent: the queue re-applies after a rewind.
   * Rejects when nothing was written; a full disk rejects with a QuotaExceededError / E_STORAGE_FULL.
   */
  applyUpdates(page: SyncPage): Promise<void>;
  /** The committed pts; 0 on a new file. */
  loadPts(): Promise<number>;
  /** The server clock minus the device clock, in ms, from HELLO_OK; 0 until saved. */
  loadServerOffset(): Promise<number>;
  saveServerOffset(offsetMs: number): Promise<void>;
  /** conv_id -> synced_id for every conversation that has one. */
  loadSyncedIds(): Promise<Map<number, number>>;
  saveReceipts(rows: ReceiptRow[]): Promise<void>;
  loadReceipts(): Promise<ReceiptRow[]>;
  /**
   * too_far: empties messages, conv_state and conv_receipts (and the reaction rows of the dropped messages) in one
   * transaction. The outbox, drafts and the account row (pts, server offset) stay.
   */
  clearCacheKeepUnsent(): Promise<void>;
}
