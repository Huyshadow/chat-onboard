// The browser chat store's IndexedDB layout. A version bump wipes the old database, no migration.

import type { ConversationRecord, MemberRecord, ReactRecord, ReactUploadRecord, StoredAttachment, UnsentStatus } from '@shared/domain/chat-domain';
import type { PackedReacts } from '@shared/domain/react-state';

/** v12 (one record per reacted message, the same change as SQLite v14): `messageReacts` is keyed [convId, serverId] and holds the message's `PackedReacts` (reacts, reactedAt); the new `convLastReact` keeps per chat the newest timed `who` entry on a stored, not recalled message of mine (the chat list's "X reacted" line). A version bump wipes the old database, no migration. v11 (react log, the same change as SQLite v13): `convState.reactLastSeq` (the seq of the last react log row applied for the chat), `messages.reactionRev` is the seq of the last row applied to the message, and `messageReacts` is the sum of those rows. A version bump wipes the old database (no migration; the server is the source of truth), so every chat pulls its log from the start. v10 (react SIGNAL + pull): `reactStale` and the `byReactStale` index on messages, `reactedAt` on `messageReacts`, `lastReactSyncAt` on `convState`; the seen/other revs and `convs.reactUnread` are gone. v9 (v1/5a): `reacts` keyed by reactKey with the `ownerId` index ("My reacts"); v8 (v1/4) re-keyed `messageReacts`; v7 (v1/3) dropped `convs.readSeq`. */
export const CHAT_DB_VERSION = 12;

export const chatDbName = (user: string, deviceId: string): string => `chat-${user}-${deviceId}`;

/** An unsent row's file, kept as the Blob itself until the upload is done and the row is sent. */
export interface UnsentFile { blob: Blob; name: string; size: number; mime: string; sha256?: string; mediaId?: string }

/**
 * v6 (spec §6.2): one store for sent and unsent rows, keyed by [sender, senderDeviceId, clientMsgId] like the SQLite
 * table. `serverId` and `serverMsgId` are absent until the row is sent, so an unsent row is not in the `byServer` index.
 * A row whose client_msg_id the wire did not carry is keyed '~conv:server_id'.
 */
export interface MessageRow {
  convId: number;
  serverId?: number;
  serverMsgId?: string;
  sender: string;
  senderDeviceId: string;
  clientMsgId: string;
  status: UnsentStatus | 'sent';
  /** Send fails counted so far (unsent rows). */
  attempts?: number;
  body: string;
  ts: number;
  /** A sent row's attachment. */
  attachment?: StoredAttachment;
  /** An unsent row's file. */
  file?: UnsentFile;
  /**
   * Reaction fields, absent read as 0: `reactionRev` is the seq of the last react log row applied to this message (the rows are folded
   * in); `reactionPlayedRev` is the newest seq the receiver has played.
   */
  reactionRev?: number;
  reactionPlayedRev?: number;
  /**
   * v10: a newer reaction state is known but not pulled yet (1). A 2 (the old reaction badge, gone: the chat list shows the newest
   * reaction on my messages instead) still reads as stale. Absent when fresh, so the `byReactStale` index holds the stale messages only.
   */
  reactStale?: 1 | 2;
  /** G5: the message was recalled (its body and attachment are gone); not counted as unread. Absent reads as false. */
  recalled?: boolean;
}

/**
 * v12: one message's reactions, the record replaced as a whole with its `reactionRev` (`reacts`: every member's taps per emoji on
 * every message, user '' = taps this device cannot name; `reactedAt`: the ms of each member's last add). A message with no reactions left has no record.
 */
export interface MessageReactRow extends PackedReacts {
  convId: number;
  serverId: number;
}

/** v12: the newest timed `who` entry on a stored, not recalled message of mine in the chat (the chat list's "X reacted" line). */
export interface ConvLastReactRow {
  convId: number;
  serverId: number;
  by: string;
  emoji: string;
  at: number;
}

export interface MemberRow extends MemberRecord {
  convId: number;
}

export interface ConvRow {
  convId: number;
  cursor: number;
  lastSeq: number;
  /** G6: the others' messages above my read id, my own `convReceipts` row (recalled ones not counted), recounted in every write that changes them. Absent reads as 0. */
  unread?: number;
}

export type ConversationRow = ConversationRecord;

export type ReactRow = ReactRecord;

export type ReactUploadRow = ReactUploadRecord;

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
  /** v10: when the last reaction catch-up of this chat completed (ms, this device's clock); absent: never synced. */
  lastReactSyncAt?: number;
  /** v11: the seq of the last react log row applied for this chat; absent reads as 0 (pull from the start of the log). */
  reactLastSeq?: number;
}

/** v5 `conv_receipts`, the only receipt store since v7; my own row holds my `readId`. */
export interface ConvReceiptRow {
  convId: number;
  userId: string;
  deliveredId: number;
  readId: number;
  readAt: number | null;
}

export type MetaRow =
  | { k: 'writerEpoch'; v: number }
  /** v8: the react catalogue cursor (GET /reacts?since_rev=). */
  | { k: 'reactsRev'; v: number };

/**
 * v8 (v1/4) keys `messageReacts` by [convId, serverId, userId, reactKey] with no rev per row, and drops `convs.eventCursor`.
 * v7 (v1/3) drops `convs.readSeq`: my read id is my own `convReceipts` row. v6 is the v1 ERD with one `messages` store for sent and unsent rows (no `outbox`, no client ids in `meta`). Any
 * older database is wiped (every store deleted, none migrated): the server is the source of truth and the client
 * reloads through getDifference. The legacy stores (`convs`, `meta`, `reacts`) stay until the engine moves to the new
 * ones. IDB has no partial index: `unsent` indexes every row by [status, clientMsgId] and is read for the three unsent
 * statuses (Ruling R9).
 */
export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion > 0) for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
  const messages = db.createObjectStore('messages', { keyPath: ['sender', 'senderDeviceId', 'clientMsgId'] });
  messages.createIndex('byServer', ['convId', 'serverId'], { unique: true });
  messages.createIndex('unsent', ['status', 'clientMsgId']);
  // v10: only stale messages carry `reactStale`, so this index lists them per chat.
  messages.createIndex('byReactStale', ['convId', 'reactStale']);
  db.createObjectStore('convs', { keyPath: 'convId' });
  db.createObjectStore('meta', { keyPath: 'k' });
  db.createObjectStore('conversations', { keyPath: 'convId' });
  db.createObjectStore('reacts', { keyPath: 'reactKey' }).createIndex('ownerId', 'ownerId');
  // v9: custom react uploads (ERD react_uploads) and their kept files until ready (Ruling R5: file_path = a blob key).
  db.createObjectStore('reactUploads', { keyPath: 'uploadId' });
  db.createObjectStore('reactUploadBlobs');
  db.createObjectStore('messageReacts', { keyPath: ['convId', 'serverId'] });
  db.createObjectStore('convLastReact', { keyPath: 'convId' });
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
