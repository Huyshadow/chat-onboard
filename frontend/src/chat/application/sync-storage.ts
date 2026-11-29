import type { ReactSaved, ReceiptRow, StoredMessage, SyncPage } from '@shared/domain/chat-domain';

export type { ReactSaved, ReceiptRow, SyncPage };

/**
 * The v1 ERD's `account_store`, `conv_state` and `conv_receipts`, as the client stores see them (SQLite behind the DAL,
 * IndexedDB in the browser). The engine's inbound queue writes every page through `applyUpdates`.
 */
export interface SyncStorage {
  /**
   * One transaction: messages (first copy kept), synced_id and pts (raised), the view head (cursor, last_seq) of every
   * conversation a message lands in, my read id (`readIds`) and recalls. Idempotent: the queue re-applies after a rewind.
   * Rejects when nothing was written; a full disk rejects with a QuotaExceededError / E_STORAGE_FULL.
   * Unread (G6: the others' messages above my read id, recalled ones not counted) is recounted in the same transaction.
   * With `snapshot` + `heads` it is the too_far reload (spec D2).
   * `reactSets` (F8, §8.8) are written in the same transaction: each replaces its message's rows when its rev is newer. The
   * result lists the sets that were stored, for `reactsSaved`; a store (or a test fake) that keeps no reactions may resolve
   * with nothing.
   */
  applyUpdates(page: SyncPage): Promise<ReactSaved[] | void>;
  /** conv_state.history_from: the oldest server_id history loaded; null when none yet, 0 when nothing older is left. */
  loadHistoryFrom(convId: number): Promise<number | null>;
  /**
   * One history page (G7) in one transaction: the rows (first copy kept, `reactionRev` as their played baseline, F8) and
   * their reaction sets (`reactions` at `reactionRev`, replacing the stored set when newer),
   * history_from (lowered to `historyFrom`, never raised), the view head and unread. Never synced_id or pts.
   */
  saveHistory(convId: number, messages: StoredMessage[], historyFrom: number): Promise<void>;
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
