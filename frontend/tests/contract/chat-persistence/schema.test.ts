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
    req.onupgradeneeded = (e) => upgradeChatDb(req.result, req.transaction!, e.oldVersion, 'alice');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('chat IndexedDB schema', () => {
  it('names the database after the user and device', () => {
    expect(chatDbName('alice', 'web-1')).toBe('chat-alice-web-1');
  });

  it('creates the v2 stores with their key paths', async () => {
    const db = await openDb(new IDBFactory());
    expect([...db.objectStoreNames].sort()).toEqual([
      'clientOutbox', 'conversationMembers', 'conversations', 'convs', 'messageReactions', 'messages', 'meta', 'readState', 'syncCursors', 'userSyncCursor',
    ]);
    const tx = db.transaction(['messages', 'convs', 'clientOutbox', 'meta']);
    expect(tx.objectStore('messages').keyPath).toBe('localId');
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('clientOutbox').keyPath).toBe('opId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
    db.close();
  });

  it('orders messages numerically by seq within a conversation', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    for (const messageSeq of [10, 2, 100]) tx.objectStore('messages').put({ localId: `m:1:${messageSeq}`, convId: 1, messageSeq });
    await committed(tx);
    const rows = await done(db.transaction('messages').objectStore('messages').index('convSeq').getAll());
    expect(rows.map((r: { messageSeq: number }) => r.messageSeq)).toEqual([2, 10, 100]);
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
