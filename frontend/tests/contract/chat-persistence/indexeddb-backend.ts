// The IndexedDB Backend. Free of Node-only imports: the same file is bundled into a real-browser page.
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import type { Logger } from '../../../src/platform/logger';
import { unpackReactRows, type PackedReacts } from '../../../src/shared/domain/react-state';
import type { Backend, Store } from './cases';

const quiet: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => quiet,
};

function faultyFactory(real: IDBFactory, armed: { on: boolean }): IDBFactory {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'open') {
        return (name: string, version?: number) => {
          const req = target.open(name, version);
          req.addEventListener('success', () => {
            // Runs before the adapter's own onsuccess, so the adapter only ever sees the patched connection.
            const db = req.result;
            const tx = db.transaction.bind(db);
            db.transaction = ((stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions) => {
              if (armed.on && mode === 'readwrite') {
                armed.on = false;
                throw new DOMException('broken by test', 'InvalidStateError');
              }
              return tx(stores, mode, options);
            }) as typeof db.transaction;
          });
          return req;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function createIndexedDbBackend(env: { idb: IDBFactory; keyRange: typeof IDBKeyRange; dbName?: () => string }): Backend {
  const dbName = env.dbName ? env.dbName() : `chat-conf-${crypto.randomUUID()}`;
  const sources = createBlobSourceRegistry();
  const armed = { on: false };
  const idb = faultyFactory(env.idb, armed);
  let store: IndexedDbStore | undefined;

  async function connect(): Promise<Store> {
    store = await openIndexedDbStore({ idb, keyRange: env.keyRange, dbName, sources, log: quiet, account: { userId: 'bob', deviceId: 'd1' } });
    return store;
  }

  return {
    name: 'indexeddb',
    device: 'd1',
    open: connect,
    async reopen() {
      store?.close();
      return connect();
    },
    async stored(convId) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = env.idb.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const rows = await new Promise<{ serverId: number; body: string }[]>((resolve, reject) => {
          const req = db.transaction('messages', 'readonly').objectStore('messages').index('byServer').getAll(env.keyRange.bound([convId, 0], [convId, Number.MAX_SAFE_INTEGER]));
          req.onsuccess = () => resolve(req.result as { serverId: number; body: string }[]);
          req.onerror = () => reject(req.error);
        });
        return rows.map((r) => ({ serverId: r.serverId, body: r.body }));
      } finally { db.close(); }
    },
    async rows(convId) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = env.idb.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const rows = await new Promise<{ convId: number; serverId?: number; clientMsgId: string; status: string }[]>((resolve, reject) => {
          const req = db.transaction('messages', 'readonly').objectStore('messages').getAll();
          req.onsuccess = () => resolve(req.result as { convId: number; serverId?: number; clientMsgId: string; status: string }[]);
          req.onerror = () => reject(req.error);
        });
        // G11: (server_id NULLS LAST, client_msg_id), ids compared as numbers (shorter first).
        const order = (a: { serverId?: number; clientMsgId: string }, b: { serverId?: number; clientMsgId: string }) =>
          (a.serverId ?? Infinity) - (b.serverId ?? Infinity) || a.clientMsgId.length - b.clientMsgId.length || (a.clientMsgId < b.clientMsgId ? -1 : a.clientMsgId > b.clientMsgId ? 1 : 0);
        return rows.filter((r) => r.convId === convId).sort(order).map((r) => ({ serverId: r.serverId ?? null, clientMsgId: r.clientMsgId, status: r.status }));
      } finally { db.close(); }
    },
    async unread(convId) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = env.idb.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const row = await new Promise<{ unread?: number } | undefined>((resolve, reject) => {
          const req = db.transaction('convs', 'readonly').objectStore('convs').get(convId);
          req.onsuccess = () => resolve(req.result as { unread?: number } | undefined);
          req.onerror = () => reject(req.error);
        });
        return row?.unread ?? 0;
      } finally { db.close(); }
    },
    async reacts(convId, serverId) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = env.idb.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
        const message = await new Promise<{ reactionRev?: number } | undefined>((resolve, reject) => {
          const req = tx.objectStore('messages').index('byServer').get([convId, serverId]);
          req.onsuccess = () => resolve(req.result as { reactionRev?: number } | undefined);
          req.onerror = () => reject(req.error);
        });
        if (!message) return null;
        const record = await new Promise<PackedReacts | undefined>((resolve, reject) => {
          const req = tx.objectStore('messageReacts').get([convId, serverId]);
          req.onsuccess = () => resolve(req.result as PackedReacts | undefined);
          req.onerror = () => reject(req.error);
        });
        const rows = record ? unpackReactRows(record) : [];
        const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        return {
          rev: message.reactionRev ?? 0,
          rows: rows.map(({ userId, reactKey, count }) => ({ userId, reactKey, count })).sort((a, b) => order(a.userId, b.userId) || order(a.reactKey, b.reactKey)),
        };
      } finally { db.close(); }
    },
    breakNextWrite() {
      armed.on = true;
    },
    attachment() {
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/octet-stream' });
      return { source: sources.register(blob), name: 'a.bin', size: 4, mime: 'application/octet-stream' };
    },
    async sameAttachment(a, b) {
      const ba = sources.resolve(a);
      const bb = sources.resolve(b);
      if (!ba || !bb) return false;
      const [xa, xb] = await Promise.all([ba.arrayBuffer(), bb.arrayBuffer()]);
      return xa.byteLength === xb.byteLength && new Uint8Array(xa).every((v, i) => v === new Uint8Array(xb)[i]);
    },
    async dispose() {
      store?.close();
      await new Promise<void>((resolve) => {
        const req = env.idb.deleteDatabase(dbName);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    },
  };
}
