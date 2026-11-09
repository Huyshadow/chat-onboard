// Maps a (user, server) identity to a stable per-browser device id and the name of that
// identity's chat database. Lives in its own small database so "forget" can drop the
// identity database without touching anything else.

import { chatDbName, committed, done } from './indexeddb-schema';

export interface ChatSessionRecord {
  identity: string;
  deviceId: string;
  dbName: string;
  lastActive: number;
}

export interface ChatSessionStore {
  resolve(user: string, server: string): Promise<ChatSessionRecord>;
  /** Rejects with 'chat store delete blocked by another tab' if a connection stays open for `blockedMs` (default 5 s). */
  forget(user: string, server: string, opts?: { blockedMs?: number }): Promise<void>;
  /** Read-only: unlike `resolve`, never creates a record or bumps `lastActive`. */
  peek(user: string, server: string): Promise<ChatSessionRecord | null>;
  close(): void;
}

const DEFAULT_BLOCKED_MS = 5_000;

export const CHAT_SESSION_DB = 'chat-session';

const SESSIONS = 'sessions';

export interface ChatSessionStoreDeps {
  idb: IDBFactory;
  now(): number;
  newId(): string;
}

const identityOf = (user: string, server: string): string => `${user}@${server}`;

function openDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(CHAT_SESSION_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(SESSIONS, { keyPath: 'identity' });
    };
    let abandoned = false;
    request.onblocked = () => {
      abandoned = true;
      reject(new Error('chat store upgrade blocked by another tab'));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      // The caller already got the blocked error, so nothing owns this connection: close it.
      if (abandoned) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// A blocked delete means another connection to that database is still open. The browser still finishes
// the delete as soon as it closes, but we stop waiting after `blockedMs` so the caller can say so.
function deleteDb(idb: IDBFactory, name: string, blockedMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    request.onblocked = () => {
      timer ??= setTimeout(() => reject(new Error('chat store delete blocked by another tab')), blockedMs);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve();
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

export async function openChatSessionStore(deps: ChatSessionStoreDeps): Promise<ChatSessionStore> {
  const { idb, now, newId } = deps;
  const db = await openDb(idb);

  return {
    async resolve(user, server) {
      const identity = identityOf(user, server);
      const tx = db.transaction(SESSIONS, 'readwrite');
      const sessions = tx.objectStore(SESSIONS);
      const existing = (await done(sessions.get(identity))) as ChatSessionRecord | undefined;
      const deviceId = existing?.deviceId ?? `web-${newId()}`;
      const record: ChatSessionRecord = {
        identity,
        deviceId,
        dbName: existing?.dbName ?? chatDbName(user, deviceId),
        lastActive: now(),
      };
      sessions.put(record);
      await committed(tx);
      return record;
    },

    async peek(user, server) {
      const tx = db.transaction(SESSIONS, 'readonly');
      const existing = (await done(tx.objectStore(SESSIONS).get(identityOf(user, server)))) as ChatSessionRecord | undefined;
      return existing ?? null;
    },

    async forget(user, server, opts) {
      const identity = identityOf(user, server);
      const tx = db.transaction(SESSIONS, 'readwrite');
      const sessions = tx.objectStore(SESSIONS);
      const existing = (await done(sessions.get(identity))) as ChatSessionRecord | undefined;
      sessions.delete(identity);
      await committed(tx);
      if (existing) await deleteDb(idb, existing.dbName, opts?.blockedMs ?? DEFAULT_BLOCKED_MS);
    },

    close() {
      db.close();
    },
  };
}
