// The browser chat store's IndexedDB layout. A version bump wipes the old database, no migration.

import type { ConversationRecord, MemberRecord, ReactRecord, StoredMessage } from '@shared/domain/chat-domain';

export const CHAT_DB_VERSION = 5;

export const chatDbName = (user: string, deviceId: string): string => `chat-${user}-${deviceId}`;

export interface OutboxRow {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
  state: 'uploading' | 'pending' | 'failed';
  position: number;
  attachment?: { blob: Blob; name: string; size: number; mime: string; sha256?: string; mediaId?: string };
}

export interface MessageRow extends StoredMessage {
  /**
   * v3 reaction fields, absent read as 0: the newest revision seen and the last full set's revision. A stored row's
   * `reactionRev` is NOT the wire baseline `StoredMessage.reactionRev`: the store moves that to `reactionPlayedRev`.
   */
  reactionRev?: number;
  reactsBaseRev?: number;
  /** v4, absent reads as 0: the newest revision the receiver has played (the wire baseline on first store). */
  reactionPlayedRev?: number;
  /** G5: the message was recalled (its body and attachment are gone); not counted as unread. Absent reads as false. */
  recalled?: boolean;
}

/** v3. One member's count of one react; `reactKey` '' with `count` 0 marks "this member cleared at `rev`". */
export interface MessageReactRow {
  convId: number;
  seq: number;
  userId: string;
  reactKey: string;
  count: number;
  rev: number;
}

export interface MemberRow extends MemberRecord {
  convId: number;
}

export interface ConvRow {
  convId: number;
  cursor: number;
  lastSeq: number;
  readSeq: number;
  /** v2; absent reads as 0. */
  eventCursor?: number;
  /** G6: the others' messages above readSeq (recalled ones not counted), recounted in every write that changes them. Absent reads as 0. */
  unread?: number;
}

export type ConversationRow = ConversationRecord;

export type ReactRow = ReactRecord;

/** v5 `account_store`: one row per database. `pts` only goes up; `serverOffset` is the server clock minus the device clock, in ms. */
export interface AccountRow {
  userId: string;
  deviceId: string;
  pts: number;
  serverOffset: number;
}

/** v5 `conv_state`: `syncedId` is the highest server_id with no gap below it; `historyFrom` is the oldest server_id loaded (null: none yet). */
export interface ConvStateRow {
  convId: number;
  syncedId: number;
  historyFrom: number | null;
}

/** v5 `conv_receipts`; my own row holds my `readId`. */
export interface ConvReceiptRow {
  convId: number;
  userId: string;
  deliveredId: number;
  readId: number;
  readAt: number | null;
}

export type MetaRow =
  | { k: 'lastClientId'; v: number }
  | { k: 'recentRequests'; v: [string, string][] }
  | { k: 'writerEpoch'; v: number };

/**
 * v5 is the v1 ERD. Any older database is wiped (every store deleted, none migrated): the server is the source of
 * truth and the client reloads through getDifference. The legacy stores (`convs`, `meta`, `reacts`) stay until the
 * engine moves to the new ones.
 */
export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion > 0) for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
  db.createObjectStore('messages', { keyPath: ['convId', 'serverId'] });
  db.createObjectStore('convs', { keyPath: 'convId' });
  db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
  db.createObjectStore('meta', { keyPath: 'k' });
  db.createObjectStore('conversations', { keyPath: 'convId' });
  db.createObjectStore('reacts', { keyPath: 'reactId' });
  db.createObjectStore('messageReacts', { keyPath: ['convId', 'seq', 'userId', 'reactKey'] });
  db.createObjectStore('members', { keyPath: ['convId', 'userId'] });
  db.createObjectStore('accountStore', { keyPath: 'userId' });
  db.createObjectStore('convState', { keyPath: 'convId' });
  db.createObjectStore('convReceipts', { keyPath: ['convId', 'userId'] });
}

export function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}
