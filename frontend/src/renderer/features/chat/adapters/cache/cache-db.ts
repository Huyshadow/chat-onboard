import type { ChatMessage } from '../../../../../shared/ipc/channels/chat';
import { foldTerm } from '../../../../../shared/text/fold';
import { CachedMessage, DraftRow } from './cache-schema';

export { CachedMessage };

// A renderer-side CACHE, never the source of truth: the chat process owns the messages. This only
// makes a reopened conversation paint before the chat process answers, keeps unsent drafts, and gives
// the search worker something to scan. IndexedDB works on app://deskflow because that scheme is
// registered `standard`; note dev (http://localhost:5173) and prod are different origins, so different DBs.

export const DB_NAME = 'deskflow-chat';
export const DB_VERSION = 2;
export const CACHED_PER_CONV = 200;

// The search worker matches against `folded` so it never folds a body per query.
export type StoredMessage = CachedMessage & { folded: string };

const stored = (identity: string, m: ChatMessage & { seq: number }): StoredMessage => ({
  identity,
  convId: m.convId,
  seq: m.seq,
  sender: m.sender,
  body: m.body,
  ts: m.ts,
  mine: m.mine,
  folded: foldTerm(m.body),
});

const sameRow = (a: StoredMessage, b: Partial<StoredMessage> | undefined): boolean =>
  b !== undefined && b.sender === a.sender && b.body === a.body && b.ts === a.ts && b.mine === a.mine && b.folded === a.folded;

export interface IdbEnv {
  indexedDB: IDBFactory;
  IDBKeyRange: typeof IDBKeyRange;
}

const browserEnv = (): IdbEnv => ({ indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange });

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

export function openChatCache(env: IdbEnv = browserEnv()): Promise<ChatCache> {
  return new Promise((resolve, reject) => {
    const request = env.indexedDB.open(DB_NAME, DB_VERSION);
    // The same idea as the settings migrations: one step per version, never edited once shipped.
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (event.oldVersion < 1) {
        db.createObjectStore('messages', { keyPath: ['identity', 'convId', 'seq'] });
        db.createObjectStore('drafts', { keyPath: ['identity', 'convId'] });
      }
      if (event.oldVersion < 2) {
        // v2 stores each body folded. Rows from v1 get it here, once; a row that does not parse is left as is
        // and every reader skips it as before.
        const cursorRequest = request.transaction!.objectStore('messages').openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const parsed = CachedMessage.safeParse(cursor.value);
          if (parsed.success) cursor.update({ ...parsed.data, folded: foldTerm(parsed.data.body) } satisfies StoredMessage);
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another window opening a newer version must not be blocked by us holding the old one.
      db.onversionchange = () => db.close();
      resolve(createCache(db, env));
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('chat cache upgrade blocked by another window'));
  });
}

export interface ChatCache {
  db: IDBDatabase;
  putMessages(identity: string, messages: readonly ChatMessage[]): Promise<void>;
  recent(identity: string, convId: number, limit?: number): Promise<CachedMessage[]>;
  saveDraft(identity: string, convId: number, text: string): Promise<void>;
  loadDraft(identity: string, convId: number): Promise<string>;
  clearIdentity(identity: string): Promise<void>;
  close(): void;
}

function createCache(db: IDBDatabase, env: IdbEnv): ChatCache {
  const convRange = (identity: string, convId: number) =>
    env.IDBKeyRange.bound([identity, convId, 0], [identity, convId, Number.MAX_SAFE_INTEGER]);

  return {
    db,

    async putMessages(identity, messages) {
      const sent = messages.filter((m): m is ChatMessage & { seq: number } => m.seq !== null).map((m) => stored(identity, m));
      if (sent.length === 0) return;
      // Every reload hands back the same newest page; read what is there first (a read-only transaction does
      // not hold up the search worker) and write only the rows that are new or differ.
      const changed: StoredMessage[] = [];
      const read = db.transaction('messages', 'readonly').objectStore('messages');
      for (const convId of new Set(sent.map((m) => m.convId))) {
        const rows = sent.filter((m) => m.convId === convId);
        const seqs = rows.map((m) => m.seq);
        const range = env.IDBKeyRange.bound([identity, convId, Math.min(...seqs)], [identity, convId, Math.max(...seqs)]);
        const existing = new Map<unknown, Partial<StoredMessage>>();
        for (const row of (await done(read.getAll(range))) as Partial<StoredMessage>[]) existing.set(row.seq, row);
        for (const m of rows) if (!sameRow(m, existing.get(m.seq))) changed.push(m);
      }
      if (changed.length === 0) return;
      const tx = db.transaction('messages', 'readwrite');
      const store = tx.objectStore('messages');
      for (const m of changed) store.put(m);
      // Bound the cache per conversation: keys sort by seq, so everything before the last N goes.
      for (const convId of new Set(changed.map((m) => m.convId))) {
        const count = await done(store.count(convRange(identity, convId)));
        if (count <= CACHED_PER_CONV) continue;
        for (const key of await done(store.getAllKeys(convRange(identity, convId), count - CACHED_PER_CONV))) store.delete(key);
      }
      await committed(tx);
    },

    async recent(identity, convId, limit = CACHED_PER_CONV) {
      const tx = db.transaction('messages', 'readonly');
      const newest: CachedMessage[] = [];
      // Newest first, and only as far back as `limit` good rows: a conversation keeps up to CACHED_PER_CONV.
      await new Promise<void>((resolve, reject) => {
        const cursorRequest = tx.objectStore('messages').openCursor(convRange(identity, convId), 'prev');
        cursorRequest.onerror = () => reject(cursorRequest.error);
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor || newest.length >= limit) return resolve();
          // A row is data from an older build or another writer on this origin, not a CachedMessage yet.
          const parsed = CachedMessage.safeParse(cursor.value);
          if (parsed.success) newest.push(parsed.data);
          if (newest.length >= limit) return resolve();
          cursor.continue();
        };
      });
      return newest.reverse();
    },

    async saveDraft(identity, convId, text) {
      const tx = db.transaction('drafts', 'readwrite');
      if (text === '') tx.objectStore('drafts').delete([identity, convId]);
      else tx.objectStore('drafts').put({ identity, convId, text });
      await committed(tx);
    },

    async loadDraft(identity, convId) {
      const tx = db.transaction('drafts', 'readonly');
      const parsed = DraftRow.safeParse(await done(tx.objectStore('drafts').get([identity, convId])));
      return parsed.success ? parsed.data.text : '';
    },

    async clearIdentity(identity) {
      const tx = db.transaction(['messages', 'drafts'], 'readwrite');
      tx.objectStore('messages').delete(env.IDBKeyRange.bound([identity, 0, 0], [identity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]));
      tx.objectStore('drafts').delete(env.IDBKeyRange.bound([identity, 0], [identity, Number.MAX_SAFE_INTEGER]));
      await committed(tx);
    },

    close: () => db.close(),
  };
}
