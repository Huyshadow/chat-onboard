// The browser chat store's IndexedDB layout. Versioned like the settings migrations:
// one step per version, never edited once shipped.

import type { StoredAttachment, StoredMessage } from '@shared/domain/chat-domain';
import { ackedLocalId } from '@shared/domain/chat-events';

export const CHAT_DB_VERSION = 2;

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

export interface ConvRow {
  convId: number;
  cursor: number;
  lastSeq: number;
  readSeq: number;
}

export type MetaRow =
  | { k: 'lastClientId'; v: number }
  | { k: 'recentRequests'; v: [string, string][] }
  | { k: 'writerEpoch'; v: number };

/** Store 'messages' (v2), keyPath 'localId'. Optional fields stay absent, never null: that keeps the unique indexes partial. */
export interface MessageRow {
  localId: string;
  convId: number;
  messageSeq?: number;
  serverMsgId?: string;
  senderUserId: string;
  senderDeviceId?: string;
  clientMsgId?: string;
  requestKey?: string;
  body: string;
  attachment?: StoredAttachment | { name: string; size: number; mime: string; mediaId?: string };
  state: 'pending' | 'acked';
  createdAt: number;
}

/** Store 'clientOutbox', keyPath 'opId'. */
export interface ClientOutboxRow extends Omit<OutboxRow, 'clientMsgId'> {
  opId: string;
  kind: 'send';
  attempts: number;
  nextRetryAt?: number;
}

/** Store 'conversations', keyPath 'convId'. */
export interface ConversationRow {
  convId: number;
  kind?: 'direct' | 'group';
  title?: string;
  lastMsgSeq: number;
  updatedAt?: number;
}

/** Store 'readState', keyPath ['convId', 'userId']. */
export interface ReadStateRow {
  convId: number;
  userId: string;
  lastReadSeq: number;
}

/** An acked message row; its id must match ackedLocalId() so both engines name a server message the same way. */
export function ackedRow(message: StoredMessage): MessageRow {
  const { convId, seq, serverMsgId, sender, body, ts, attachment, clientMsgId } = message;
  return {
    localId: ackedLocalId(convId, seq),
    convId,
    messageSeq: seq,
    serverMsgId,
    senderUserId: sender,
    ...(clientMsgId !== undefined && { clientMsgId }),
    body,
    ...(attachment && { attachment }),
    state: 'acked',
    createdAt: ts,
  };
}

/** The local echo of an outbox entry: keyed by its client message id, and without the Blob (the outbox row keeps it). */
export function pendingRow(row: OutboxRow, user: string): MessageRow {
  const { attachment } = row;
  return {
    localId: row.clientMsgId,
    convId: row.convId,
    senderUserId: user,
    clientMsgId: row.clientMsgId,
    body: row.body,
    ...(attachment && { attachment: { name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.mediaId && { mediaId: attachment.mediaId }) } }),
    state: 'pending',
    createdAt: row.ts,
  };
}

export function clientOutboxRow(row: OutboxRow): ClientOutboxRow {
  const { clientMsgId, ...rest } = row;
  return { opId: clientMsgId, kind: 'send', attempts: 0, ...rest };
}

const isStringPairs = (v: unknown): v is [string, string][] =>
  Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string');

/** Same rule as the SQLite v4 backfill: each key goes on the acked row with that clientMsgId, else the pending one. */
function backfillRequestKeys(messages: MessageRow[], recent: unknown): void {
  if (!isStringPairs(recent)) return;
  for (const [key, clientMsgId] of recent) {
    const target = messages
      .filter((m) => m.clientMsgId === clientMsgId)
      .sort((a, b) => (a.state === b.state ? (a.localId < b.localId ? -1 : a.localId > b.localId ? 1 : 0) : a.state === 'acked' ? -1 : 1))[0];
    if (target) target.requestKey = key;
  }
}

function createV2Stores(db: IDBDatabase): void {
  const messages = db.createObjectStore('messages', { keyPath: 'localId' });
  messages.createIndex('convSeq', ['convId', 'messageSeq'], { unique: true });
  messages.createIndex('serverMsgId', 'serverMsgId', { unique: true });
  messages.createIndex('senderClient', ['senderUserId', 'senderDeviceId', 'clientMsgId'], { unique: true });
  messages.createIndex('requestKey', 'requestKey', { unique: true });
  db.createObjectStore('clientOutbox', { keyPath: 'opId' }).createIndex('due', ['state', 'nextRetryAt']);
  db.createObjectStore('conversations', { keyPath: 'convId' }).createIndex('updatedAt', 'updatedAt');
  db.createObjectStore('conversationMembers', { keyPath: ['convId', 'userId'] });
  db.createObjectStore('messageReactions', { keyPath: ['convId', 'messageSeq', 'userId', 'reactKey'] });
  db.createObjectStore('readState', { keyPath: ['convId', 'userId'] });
  db.createObjectStore('syncCursors', { keyPath: 'convId' });
  db.createObjectStore('userSyncCursor', { keyPath: 'userId' });
}

/**
 * v1 -> v2. Reads are callback-chained, never awaited: a resolved promise can let the versionchange transaction
 * auto-commit midway. Every row goes in with add(), so a uniqueness clash aborts the whole upgrade and leaves v1 as it was.
 */
function migrateV2(db: IDBDatabase, tx: IDBTransaction, user: string): void {
  tx.objectStore('messages').name = 'messages_v1';
  tx.objectStore('outbox').name = 'outbox_v1';
  createV2Stores(db);
  const messagesRead = tx.objectStore('messages_v1').getAll() as IDBRequest<StoredMessage[]>;
  messagesRead.onsuccess = () => {
    const outboxRead = tx.objectStore('outbox_v1').getAll() as IDBRequest<OutboxRow[]>;
    outboxRead.onsuccess = () => {
      const convsRead = tx.objectStore('convs').getAll() as IDBRequest<ConvRow[]>;
      convsRead.onsuccess = () => {
        const recentRead = tx.objectStore('meta').get('recentRequests') as IDBRequest<MetaRow | undefined>;
        recentRead.onsuccess = () => {
          const acked = messagesRead.result.map(ackedRow);
          const pending = outboxRead.result.map((row) => pendingRow(row, user));
          backfillRequestKeys([...acked, ...pending], recentRead.result?.v);
          const messages = tx.objectStore('messages');
          for (const row of [...acked, ...pending]) messages.add(row);
          const outbox = tx.objectStore('clientOutbox');
          for (const row of outboxRead.result) outbox.add(clientOutboxRow(row));

          const updatedAt = new Map<number, number>();
          for (const m of acked) updatedAt.set(m.convId, Math.max(updatedAt.get(m.convId) ?? m.createdAt, m.createdAt));
          const conversations = tx.objectStore('conversations');
          const seen = new Set<number>();
          for (const c of convsRead.result) {
            const at = updatedAt.get(c.convId);
            conversations.add({ convId: c.convId, lastMsgSeq: c.lastSeq, ...(at !== undefined && { updatedAt: at }) } satisfies ConversationRow);
            seen.add(c.convId);
          }
          for (const { convId } of [...acked, ...pending]) {
            if (seen.has(convId)) continue;
            conversations.add({ convId, lastMsgSeq: 0 } satisfies ConversationRow);
            seen.add(convId);
          }
          const readState = tx.objectStore('readState');
          for (const c of convsRead.result) readState.add({ convId: c.convId, userId: user, lastReadSeq: c.readSeq } satisfies ReadStateRow);

          db.deleteObjectStore('messages_v1');
          db.deleteObjectStore('outbox_v1');
        };
      };
    };
  };
}

export function upgradeChatDb(db: IDBDatabase, tx: IDBTransaction, oldVersion: number, user: string): void {
  if (oldVersion < 1) {
    db.createObjectStore('messages', { keyPath: ['convId', 'seq'] });
    db.createObjectStore('convs', { keyPath: 'convId' });
    db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
    db.createObjectStore('meta', { keyPath: 'k' });
  }
  if (oldVersion < 2) migrateV2(db, tx, user);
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
