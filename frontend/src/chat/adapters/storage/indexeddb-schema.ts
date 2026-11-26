// The browser chat store's IndexedDB layout. Versioned like the settings migrations:
// one step per version, never edited once shipped.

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
  /**
   * v3 reaction fields, absent read as 0: the newest revision seen and the last full set's revision. A stored row's
   * `reactionRev` is NOT the wire baseline `StoredMessage.reactionRev`: the store moves that to `reactionPlayedRev`.
   */
  reactionRev?: number;
  reactsBaseRev?: number;
  /** v4, absent reads as 0: the newest revision the receiver has played (the wire baseline on first store). */
  reactionPlayedRev?: number;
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

/** `tx` is the open request's versionchange transaction (`request.transaction`), used by steps that rewrite rows. */
export function upgradeChatDb(db: IDBDatabase, oldVersion: number, tx: IDBTransaction): void {
  if (oldVersion < 1) {
    db.createObjectStore('messages', { keyPath: ['convId', 'serverId'] });
    db.createObjectStore('convs', { keyPath: 'convId' });
    db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
    db.createObjectStore('meta', { keyPath: 'k' });
  }
  if (oldVersion < 2) {
    db.createObjectStore('conversations', { keyPath: 'convId' });
    db.createObjectStore('reacts', { keyPath: 'reactId' });
  }
  if (oldVersion < 3) {
    db.createObjectStore('messageReacts', { keyPath: ['convId', 'seq', 'userId', 'reactKey'] });
    db.createObjectStore('members', { keyPath: ['convId', 'userId'] });
  }
  if (oldVersion < 4) {
    // Reactions already stored count as played, so an upgrade never plays old reactions.
    const cursorRequest = tx.objectStore('messages').openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const row = cursor.value as MessageRow;
      cursor.update({ ...row, reactionPlayedRev: row.reactionRev ?? 0 } satisfies MessageRow);
      cursor.continue();
    };
  }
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
