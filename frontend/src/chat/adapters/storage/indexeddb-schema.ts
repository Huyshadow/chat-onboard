// The browser chat store's IndexedDB layout.

import type { ConversationRecord, MemberRecord, ReactRecord, StoredMessage } from '@shared/domain/chat-domain';

export const CHAT_DB_VERSION = 4;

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
  /** v3 reaction fields, absent read as 0: the newest revision seen and the last full set's revision. */
  reactionRev?: number;
  reactsBaseRev?: number;
  /** v4 Snowflake id, order only; absent until the server has one. */
  serverId?: number;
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
}

export type ConversationRow = ConversationRecord;

export type ReactRow = ReactRecord;

export type MetaRow =
  | { k: 'lastClientId'; v: number }
  | { k: 'recentRequests'; v: [string, string][] }
  | { k: 'writerEpoch'; v: number };

/** v4. Same as SQLite conv_receipts: what one member has delivered / read, only goes up. */
export interface ConvReceiptRow {
  convId: number;
  userId: string;
  deliveredId: number;
  readId: number;
  readAt?: number;
}

/** v4. One row per stream ('msgs' = messages + reacts); `verifyList` = unverified action_id ranges, first id = ack point. */
export interface SyncCursorRow {
  stream: string;
  lastActionId: number;
  verifyList: [number, number][];
}

/**
 * One layout, no upgrade steps: the store is a cache of the server, so any older version is deleted and created
 * again (unsent rows in it are lost too). Change the layout in place and bump CHAT_DB_VERSION.
 * v4 adds the v2 sync stores (Snowflake serverId, per-device queue cursor) next to the seq ones.
 */
export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion > 0) for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
  const messages = db.createObjectStore('messages', { keyPath: ['convId', 'seq'] });
  // Rows without a serverId are left out of the index, so unsent rows never collide.
  messages.createIndex('serverId', ['convId', 'serverId'], { unique: true });
  db.createObjectStore('convs', { keyPath: 'convId' });
  db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
  db.createObjectStore('meta', { keyPath: 'k' });
  db.createObjectStore('conversations', { keyPath: 'convId' });
  db.createObjectStore('reacts', { keyPath: 'reactId' });
  db.createObjectStore('messageReacts', { keyPath: ['convId', 'seq', 'userId', 'reactKey'] });
  db.createObjectStore('members', { keyPath: ['convId', 'userId'] });
  db.createObjectStore('convReceipts', { keyPath: ['convId', 'userId'] });
  db.createObjectStore('syncCursor', { keyPath: 'stream' }).put({ stream: 'msgs', lastActionId: 0, verifyList: [] } satisfies SyncCursorRow);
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
