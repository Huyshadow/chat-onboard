// The browser chat store's IndexedDB layout. Versioned like the settings migrations:
// one step per version, never edited once shipped.

export const CHAT_DB_VERSION = 1;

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

export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore('messages', { keyPath: ['convId', 'seq'] });
    db.createObjectStore('convs', { keyPath: 'convId' });
    db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
    db.createObjectStore('meta', { keyPath: 'k' });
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
