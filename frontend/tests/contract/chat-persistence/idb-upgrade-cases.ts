// Framework-free IndexedDB v1 -> v2 upgrade cases: they run under Vitest (fake-indexeddb) and in a real browser page.
// seedV1 writes the shipped v1 layout itself, so the cases do not depend on the upgrade code they test.
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createLogger } from '../../../src/platform/logger';
import { plain, snapshot, type Check } from './cases';

export interface IdbUpgradeCase {
  name: string;
  run(idb: IDBFactory, keyRange: typeof IDBKeyRange, check: Check): Promise<void>;
}

type Row = Record<string, unknown>;

export interface V1Rows {
  messages?: Row[];
  convs?: Row[];
  outbox?: Row[];
  meta?: Row[];
}

const V1_STORES = ['convs', 'messages', 'meta', 'outbox'];
const V2_STORES = ['clientOutbox', 'conversationMembers', 'conversations', 'convs', 'messageReactions', 'messages', 'meta', 'readState', 'syncCursors', 'userSyncCursor'];

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openRaw(idb: IDBFactory, name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? idb.open(name) : idb.open(name, version);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}

/** Creates a v1 database with the given rows. The store layout is a literal copy of the shipped `oldVersion < 1` block. */
export function seedV1(idb: IDBFactory, name: string, rows: V1Rows): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = idb.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('messages', { keyPath: ['convId', 'seq'] });
      db.createObjectStore('convs', { keyPath: 'convId' });
      db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
      db.createObjectStore('meta', { keyPath: 'k' });
      const tx = req.transaction!;
      for (const [store, values] of Object.entries(rows) as [string, Row[]][]) {
        for (const value of values) tx.objectStore(store).add(value);
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
  });
}

const attachmentBlob = () => new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' });

function defaultRows(): Required<V1Rows> {
  return {
    messages: [{ convId: 1, seq: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100 }],
    convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }],
    outbox: [{ clientMsgId: 'c2', convId: 1, body: 'pending', ts: 101, state: 'pending', position: 0, attachment: { blob: attachmentBlob(), name: 'a.bin', size: 3, mime: 'application/octet-stream' } }],
    meta: [{ k: 'recentRequests', v: [['rk-1', 'c2']] }, { k: 'lastClientId', v: 42 }],
  };
}

const freshName = () => `chat-upgrade-${crypto.randomUUID()}`;

function openStore(idb: IDBFactory, keyRange: typeof IDBKeyRange, dbName: string, sources = createBlobSourceRegistry()): Promise<IndexedDbStore> {
  return openIndexedDbStore({ idb, keyRange, dbName, sources, log: createLogger([]), user: 'alice' });
}

/** Opens the store once (running any upgrade), closes it, and hands back a raw connection at the current version. */
async function upgradedRaw(idb: IDBFactory, keyRange: typeof IDBKeyRange, dbName: string): Promise<IDBDatabase> {
  (await openStore(idb, keyRange, dbName)).close();
  return openRaw(idb, dbName);
}

async function all(db: IDBDatabase, store: string): Promise<Row[]> {
  return request(db.transaction(store).objectStore(store).getAll() as IDBRequest<Row[]>);
}

async function get(db: IDBDatabase, store: string, key: IDBValidKey): Promise<Row | undefined> {
  return request(db.transaction(store).objectStore(store).get(key) as IDBRequest<Row | undefined>);
}

/** Only the named keys, in the given order: the browser Check compares JSON strings, so key order matters. */
function pick(row: Row | undefined, keys: string[]): Row {
  return Object.fromEntries(keys.map((k) => [k, row?.[k]]));
}

const lacks = (row: Row | undefined, keys: string[]) => keys.filter((k) => row !== undefined && k in row);

/** Blobs compare as their size and type; everything else as is. */
function comparable(value: unknown): unknown {
  if (value instanceof Blob) return { blobSize: value.size, blobType: value.type };
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, comparable(v)]));
  return value;
}

async function dump(db: IDBDatabase): Promise<Record<string, unknown>> {
  const names = [...db.objectStoreNames].sort();
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const store = db.transaction(name).objectStore(name);
    const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
    out[name] = comparable({ keys, values });
  }
  return out;
}

/** 'ok' when the add commits, otherwise the failing request's error name. */
function tryAdd(db: IDBDatabase, row: Row): Promise<string> {
  return new Promise((resolve) => {
    const tx = db.transaction('messages', 'readwrite');
    const req = tx.objectStore('messages').add(row);
    tx.oncomplete = () => resolve('ok');
    tx.onabort = () => resolve(req.error?.name ?? tx.error?.name ?? 'aborted');
  });
}

const messageRow = (localId: string, extra: Row = {}): Row => ({ localId, convId: 1, senderUserId: 'alice', body: 'x', state: 'acked', createdAt: 1, ...extra });

export const IDB_UPGRADE_CASES: IdbUpgradeCase[] = [
  {
    name: 'maps every v1 row to v2',
    async run(idb, keyRange, check) {
      const name = freshName();
      const seeded = defaultRows();
      await seedV1(idb, name, seeded);
      const db = await upgradedRaw(idb, keyRange, name);
      try {
        check.equal(db.version, 2, 'version');
        check.equal([...db.objectStoreNames].sort(), V2_STORES, 'store names');

        const acked = await get(db, 'messages', 'm:1:1');
        check.equal(pick(acked, ['localId', 'convId', 'messageSeq', 'serverMsgId', 'senderUserId', 'body', 'createdAt', 'state']),
          { localId: 'm:1:1', convId: 1, messageSeq: 1, serverMsgId: 's1', senderUserId: 'alice', body: 'history', createdAt: 100, state: 'acked' }, 'acked row');
        check.equal(lacks(acked, ['seq', 'sender', 'ts', 'requestKey']), [], 'acked row has no legacy keys');

        const bubble = await get(db, 'messages', 'c2');
        check.equal(pick(bubble, ['localId', 'convId', 'senderUserId', 'clientMsgId', 'requestKey', 'body', 'state', 'createdAt']),
          { localId: 'c2', convId: 1, senderUserId: 'alice', clientMsgId: 'c2', requestKey: 'rk-1', body: 'pending', state: 'pending', createdAt: 101 }, 'pending bubble');
        check.equal(lacks(bubble, ['messageSeq', 'serverMsgId']), [], 'pending bubble has no seq');
        check.equal(bubble?.attachment, { name: 'a.bin', size: 3, mime: 'application/octet-stream' }, 'bubble attachment has no blob');
        check.equal((await all(db, 'messages')).length, 2, 'message count');

        const outbox = await all(db, 'clientOutbox');
        check.equal(outbox.length, 1, 'clientOutbox count');
        check.equal(pick(outbox[0], ['opId', 'kind', 'attempts', 'convId', 'body', 'ts', 'state', 'position']),
          { opId: 'c2', kind: 'send', attempts: 0, convId: 1, body: 'pending', ts: 101, state: 'pending', position: 0 }, 'clientOutbox row');
        check.equal(lacks(outbox[0], ['clientMsgId', 'nextRetryAt']), [], 'clientOutbox row has no clientMsgId');
        const blob = (outbox[0]?.attachment as { blob?: unknown } | undefined)?.blob;
        check.ok(blob instanceof Blob && blob.size === 3, 'clientOutbox keeps the Blob');

        check.equal(await all(db, 'conversations'), [{ convId: 1, lastMsgSeq: 1, updatedAt: 100 }], 'conversations');
        check.equal(await all(db, 'readState'), [{ convId: 1, userId: 'alice', lastReadSeq: 0 }], 'readState');

        check.equal(await all(db, 'convs'), seeded.convs, 'convs unchanged');
        check.equal(await all(db, 'meta'), [seeded.meta[1], seeded.meta[0]], 'meta unchanged');
        for (const empty of ['conversationMembers', 'messageReactions', 'syncCursors', 'userSyncCursor']) {
          check.equal((await all(db, empty)).length, 0, `${empty} is empty`);
        }
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'serves the same port data after the upgrade',
    async run(idb, keyRange, check) {
      const name = freshName();
      await seedV1(idb, name, defaultRows());
      const sources = createBlobSourceRegistry();
      const store = await openStore(idb, keyRange, name, sources);
      try {
        const loaded = plain(await store.load());
        check.equal(loaded.convs, [[1, { cursor: 1, lastSeq: 1, readSeq: 0, above: [] }]], 'convs');
        check.equal(loaded.outbox.map((e) => pick(e as unknown as Row, ['clientMsgId', 'convId', 'body', 'ts', 'state'])),
          [{ clientMsgId: 'c2', convId: 1, body: 'pending', ts: 101, state: 'pending' }], 'outbox');
        const attachment = loaded.outbox[0]?.attachment;
        check.equal(pick(attachment as unknown as Row, ['name', 'size', 'mime']), { name: 'a.bin', size: 3, mime: 'application/octet-stream' }, 'outbox attachment');
        check.equal(attachment ? sources.resolve(attachment.source)?.size : undefined, 3, 'outbox attachment blob');
        check.equal(loaded.last, 42, 'ids.last');
        check.equal(loaded.recent, [['rk-1', 'c2']], 'ids.recent');

        const history = await store.readHistory(1, { limit: 10 });
        check.equal(history.messages.map((m) => pick(m as unknown as Row, ['seq', 'body'])), [{ seq: 1, body: 'history' }], 'history');

        const appended = await store.append({
          batchId: 1, generation: 1, observedConversationRevision: 1, convId: 1,
          messages: [{ convId: 1, seq: 2, serverMsgId: 's2', sender: 'bob', body: 'new', ts: 200 }],
          proposed: { cursor: 2, lastSeq: 2, readSeq: 1 },
        });
        check.ok(appended.ok, 'append ok');
        check.equal((await store.readHistory(1, { limit: 10 })).messages.map((m) => m.seq), [1, 2], 'history after append');
        check.equal(await store.save(snapshot({ 1: { cursor: 2, lastSeq: 2, readSeq: 1 } }, [], { last: 42, recent: new Map([['rk-1', 'c2']]) })), { ok: true }, 'save ok');
      } finally {
        store.close();
      }
      const db = await openRaw(idb, name);
      try {
        check.equal((await all(db, 'messages')).map((r) => r.localId), ['m:1:1', 'm:1:2'], 'messages after append and save');
        check.equal(await all(db, 'clientOutbox'), [], 'clientOutbox after save');
        check.equal(pick(await get(db, 'conversations', 1), ['convId', 'lastMsgSeq', 'updatedAt']), { convId: 1, lastMsgSeq: 2, updatedAt: 200 }, 'conversations after append');
        check.equal(await all(db, 'readState'), [{ convId: 1, userId: 'alice', lastReadSeq: 1 }], 'readState after append');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'mirrors a save-only read advance after append',
    async run(idb, keyRange, check) {
      const name = freshName();
      const store = await openStore(idb, keyRange, name);
      try {
        check.ok((await store.append({
          batchId: 1, generation: 1, observedConversationRevision: 0, convId: 1,
          messages: [{ convId: 1, seq: 1, serverMsgId: 's1', sender: 'bob', body: 'new', ts: 100 }],
          proposed: { cursor: 1, lastSeq: 1, readSeq: 0 },
        })).ok, 'append ok');
        check.equal(await store.save(snapshot({ 1: { cursor: 1, lastSeq: 1, readSeq: 1 } }, [])), { ok: true }, 'save ok');
      } finally {
        store.close();
      }
      const db = await openRaw(idb, name);
      try {
        check.equal(await all(db, 'readState'), [{ convId: 1, userId: 'alice', lastReadSeq: 1 }], 'readState after save without another append');
        check.equal(await all(db, 'conversations'), [{ convId: 1, lastMsgSeq: 1, updatedAt: 100 }], 'save retains message timestamp');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'mirrors a save-only conversation without inventing a timestamp',
    async run(idb, keyRange, check) {
      const name = freshName();
      const store = await openStore(idb, keyRange, name);
      try {
        check.equal(await store.save(snapshot({ 9: { cursor: 0, lastSeq: 5, readSeq: 2 } }, [])), { ok: true }, 'save ok');
      } finally {
        store.close();
      }
      const db = await openRaw(idb, name);
      try {
        check.equal(await all(db, 'conversations'), [{ convId: 9, lastMsgSeq: 5 }], 'save-only conversation');
        check.equal(await all(db, 'readState'), [{ convId: 9, userId: 'alice', lastReadSeq: 2 }], 'save-only readState');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'save preserves conversation metadata and never rewinds lastMsgSeq',
    async run(idb, keyRange, check) {
      const name = freshName();
      const db = await upgradedRaw(idb, keyRange, name);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('conversations', 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          tx.objectStore('conversations').put({ convId: 1, kind: 'group', title: 'Study', lastMsgSeq: 8, updatedAt: 200 });
        });
      } finally {
        db.close();
      }
      const store = await openStore(idb, keyRange, name);
      try {
        check.equal(await store.save(snapshot({ 1: { cursor: 1, lastSeq: 3, readSeq: 1 } }, [])), { ok: true }, 'save older seq');
        const raw = await openRaw(idb, name);
        try {
          check.equal(pick(await get(raw, 'conversations', 1), ['convId', 'kind', 'title', 'lastMsgSeq', 'updatedAt']),
            { convId: 1, kind: 'group', title: 'Study', lastMsgSeq: 8, updatedAt: 200 }, 'older seq preserves aggregate');
        } finally {
          raw.close();
        }
        check.equal(await store.save(snapshot({ 1: { cursor: 1, lastSeq: 10, readSeq: 1 } }, [])), { ok: true }, 'save newer seq');
      } finally {
        store.close();
      }
      const after = await openRaw(idb, name);
      try {
        check.equal(pick(await get(after, 'conversations', 1), ['convId', 'kind', 'title', 'lastMsgSeq', 'updatedAt']),
          { convId: 1, kind: 'group', title: 'Study', lastMsgSeq: 10, updatedAt: 200 }, 'newer seq advances aggregate and retains metadata');
      } finally {
        after.close();
      }
    },
  },
  {
    name: 'changes nothing when opened again',
    async run(idb, keyRange, check) {
      const name = freshName();
      await seedV1(idb, name, defaultRows());
      const first = await upgradedRaw(idb, keyRange, name);
      const before = await dump(first);
      first.close();
      const second = await upgradedRaw(idb, keyRange, name);
      const after = await dump(second);
      second.close();
      check.equal(after, before, 'dump after a second open');
    },
  },
  {
    name: 'rolls back everything when the upgrade fails halfway',
    async run(idb, keyRange, check) {
      const name = freshName();
      const seeded = defaultRows();
      seeded.messages.push({ convId: 1, seq: 2, serverMsgId: 's1', sender: 'bob', body: 'clash', ts: 102 });
      await seedV1(idb, name, seeded);
      let rejected = false;
      try {
        (await openStore(idb, keyRange, name)).close();
      } catch {
        rejected = true;
      }
      check.ok(rejected, 'open rejects');
      const db = await openRaw(idb, name, 1);
      try {
        check.equal(db.version, 1, 'still version 1');
        check.equal([...db.objectStoreNames].sort(), V1_STORES, 'v1 stores');
        check.equal(comparable(await all(db, 'messages')), comparable(seeded.messages), 'messages unchanged');
        check.equal(await all(db, 'convs'), seeded.convs, 'convs unchanged');
        check.equal(comparable(await all(db, 'outbox')), comparable(seeded.outbox), 'outbox unchanged');
        check.equal(await all(db, 'meta'), [seeded.meta[1], seeded.meta[0]], 'meta unchanged');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'puts requestKey on the acked row when it shares a clientMsgId with a pending bubble',
    async run(idb, keyRange, check) {
      const name = freshName();
      const seeded = defaultRows();
      seeded.messages[0] = { ...seeded.messages[0], clientMsgId: 'c2' };
      await seedV1(idb, name, seeded);
      const db = await upgradedRaw(idb, keyRange, name);
      try {
        check.equal((await get(db, 'messages', 'm:1:1'))?.requestKey, 'rk-1', 'acked row has the requestKey');
        check.equal(lacks(await get(db, 'messages', 'c2'), ['requestKey']), [], 'pending bubble has no requestKey');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'creates a conversations row for an outbox-only conversation',
    async run(idb, keyRange, check) {
      const name = freshName();
      await seedV1(idb, name, { outbox: [{ clientMsgId: 'c9', convId: 9, body: 'only', ts: 5, state: 'pending', position: 0 }] });
      const db = await upgradedRaw(idb, keyRange, name);
      try {
        check.equal(await all(db, 'conversations'), [{ convId: 9, lastMsgSeq: 0 }], 'conversations');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'partial unique indexes',
    async run(idb, keyRange, check) {
      const db = await upgradedRaw(idb, keyRange, freshName());
      try {
        check.equal(await tryAdd(db, messageRow('a')), 'ok', 'no serverMsgId (1)');
        check.equal(await tryAdd(db, messageRow('b')), 'ok', 'no serverMsgId (2)');
        check.equal(await tryAdd(db, messageRow('c', { serverMsgId: 'dup' })), 'ok', 'serverMsgId (1)');
        check.equal(await tryAdd(db, messageRow('d', { serverMsgId: 'dup' })), 'ConstraintError', 'serverMsgId (2)');
        check.equal(await tryAdd(db, messageRow('e', { requestKey: 'rk' })), 'ok', 'requestKey (1)');
        check.equal(await tryAdd(db, messageRow('f', { requestKey: 'rk' })), 'ConstraintError', 'requestKey (2)');
        check.equal(await tryAdd(db, messageRow('g', { clientMsgId: 'cm' })), 'ok', 'no device (1)');
        check.equal(await tryAdd(db, messageRow('h', { clientMsgId: 'cm' })), 'ok', 'no device (2)');
        check.equal(await tryAdd(db, messageRow('i', { clientMsgId: 'cm', senderDeviceId: 'd1' })), 'ok', 'device (1)');
        check.equal(await tryAdd(db, messageRow('j', { clientMsgId: 'cm', senderDeviceId: 'd1' })), 'ConstraintError', 'device (2)');
      } finally {
        db.close();
      }
    },
  },
  {
    name: 'an old tab closes and the upgrade proceeds',
    async run(idb, keyRange, check) {
      const name = freshName();
      await seedV1(idb, name, defaultRows());
      const old = await openRaw(idb, name, 1);
      let oldClosed = false;
      old.onversionchange = () => {
        old.close();
        oldClosed = true;
      };
      (await openStore(idb, keyRange, name)).close();
      check.ok(oldClosed, 'old tab closed on versionchange');
      const db = await openRaw(idb, name);
      check.equal(db.version, 2, 'version');
      db.close();
    },
  },
];
