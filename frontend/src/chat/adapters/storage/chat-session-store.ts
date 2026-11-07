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
  forget(user: string, server: string): Promise<void>;
  close(): void;
}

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

// A blocked delete means another connection to that database is still open; the browser
// finishes the delete as soon as it closes, so we keep waiting for success or error.
function deleteDb(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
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

    async forget(user, server) {
      const identity = identityOf(user, server);
      const tx = db.transaction(SESSIONS, 'readwrite');
      const sessions = tx.objectStore(SESSIONS);
      const existing = (await done(sessions.get(identity))) as ChatSessionRecord | undefined;
      sessions.delete(identity);
      await committed(tx);
      if (existing) await deleteDb(idb, existing.dbName);
    },

    close() {
      db.close();
    },
  };
}
