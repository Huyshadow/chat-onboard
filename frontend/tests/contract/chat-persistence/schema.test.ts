import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  CHAT_DB_VERSION,
  chatDbName,
  committed,
  done,
  upgradeChatDb,
} from '../../../src/chat/adapters/storage/indexeddb-schema';

function openDb(factory: IDBFactory, name = 'x'): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, CHAT_DB_VERSION);
    req.onupgradeneeded = (e) => upgradeChatDb(req.result, e.oldVersion);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('chat IndexedDB schema', () => {
  it('names the database after the user and device', () => {
    expect(chatDbName('alice', 'web-1')).toBe('chat-alice-web-1');
  });

  it('creates the four stores with their key paths', async () => {
    const db = await openDb(new IDBFactory());
    expect([...db.objectStoreNames].sort()).toEqual(['convs', 'messages', 'meta', 'outbox']);
    const tx = db.transaction(['messages', 'convs', 'outbox', 'meta']);
    expect(tx.objectStore('messages').keyPath).toEqual(['convId', 'seq']);
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('outbox').keyPath).toBe('clientMsgId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
    db.close();
  });

  it('orders messages numerically by seq within a conversation', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    for (const seq of [10, 2, 100]) tx.objectStore('messages').put({ convId: 1, seq });
    await committed(tx);
    const rows = await done(db.transaction('messages').objectStore('messages').getAll());
    expect(rows.map((r: { seq: number }) => r.seq)).toEqual([2, 10, 100]);
    db.close();
  });

  it('rejects committed() when the transaction is aborted', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    const result = committed(tx);
    tx.abort();
    await expect(result).rejects.toBeDefined();
    db.close();
  });
});
