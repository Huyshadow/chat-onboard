import { CHAT_DB_VERSION, committed, done, upgradeChatDb, type MetaRow } from '../indexeddb-schema';

export type WriteOutcome = 'ok' | 'fenced' | 'failed' | 'quota';

/** The browser refuses a write it has no room for either at once (the put throws) or when the transaction aborts. */
export const isQuota = (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError';

export function openDb(idb: IDBFactory, dbName: string, onVersionChange: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(dbName, CHAT_DB_VERSION);
    request.onupgradeneeded = (event) => upgradeChatDb(request.result, event.oldVersion);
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
      db.onversionchange = () => {
        db.close();
        onVersionChange();
      };
      resolve(db);
    };
  });
}

export async function claimWriterEpoch(db: IDBDatabase): Promise<number> {
  const tx = db.transaction(['meta'], 'readwrite', { durability: 'strict' });
  const finished = committed(tx);
  const meta = tx.objectStore('meta');
  const row = await done(meta.get('writerEpoch') as IDBRequest<MetaRow | undefined>);
  const epoch = (row?.k === 'writerEpoch' ? row.v : 0) + 1;
  meta.put({ k: 'writerEpoch', v: epoch } satisfies MetaRow);
  await finished;
  return epoch;
}
