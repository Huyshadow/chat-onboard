import { createWriteQueue } from '@chat/application/engine/write-queue';
import type { OutboxEntry, PersistenceSnapshot } from '@chat/application/engine/persistence';
import { realScheduler } from '@platform/scheduler';
import { IpcError } from '@shared/ipc/errors';
import type { Logger } from '@platform/logger';
import type { BlobSourceRegistry } from '../blob-source-registry';
import { committed, done, type MetaRow } from '../indexeddb-schema';
import type { IndexedDbStoreDeps } from '../indexeddb-store';
import type { Account, IdbOp } from './message-rows';
import { claimWriterEpoch, openDb } from './open';
import { placeOps } from './outbox-writes';
import { readAll } from './reads';
import type { UnreadScope } from './unread';

/**
 * What the store's feature modules share: the open connection, who "I" am, the one write queue and the serialized,
 * fenced transaction helpers. Built once by `createStoreContext`; every module takes it as its first argument.
 */
export interface StoreContext {
  readonly db: IDBDatabase;
  readonly keyRange: typeof IDBKeyRange;
  readonly sources: BlobSourceRegistry;
  readonly log: Logger;
  readonly fenced: boolean;
  readonly account: Account;
  /** The writer epoch this connection claimed (0 when not fenced). */
  readonly epoch: number;
  /**
   * `current` is what `load()` returns. `committedOutbox` is what the last committed save wrote: the next save writes only
   * what changed since (no full-outbox rewrite).
   */
  readonly state: { current: PersistenceSnapshot; committedOutbox: Map<string, OutboxEntry> };
  serialize<T>(work: () => Promise<T>): Promise<T>;
  /** Settles once every serialized write queued so far has. */
  idle(): Promise<unknown>;
  guardEpoch(tx: IDBTransaction): () => boolean;
  scopeOf(tx: IDBTransaction): UnreadScope;
  /** A serialized, fenced write; `work` queues its requests and returns a reader for the result once committed. */
  writeTx<T>(stores: string[], work: (tx: IDBTransaction) => () => T): Promise<T>;
  read<T>(store: string, request: (s: IDBObjectStore) => IDBRequest<T>): Promise<T>;
  reactRange(convId: number, serverId: number): IDBKeyRange;
  writeQueue: ReturnType<typeof createWriteQueue<IdbOp>>;
  close(): void;
  /** Fires once when another connection (a newer tab, `deleteDatabase`) forces this one closed; never for our own `close()`. */
  onClosed(cb: () => void): () => void;
}

/** Opens the database, claims the writer epoch when fenced and reads the persisted snapshot. */
export async function createStoreContext(deps: IndexedDbStoreDeps): Promise<StoreContext> {
  const { idb, keyRange, dbName, sources, log, fenced = false } = deps;
  const account = deps.account ?? { userId: '', deviceId: '' };
  const closedListeners = new Set<() => void>();
  let closedExternally = false;
  const db = await openDb(idb, dbName, () => {
    if (closedExternally) return;
    closedExternally = true;
    log.info('chat.store_closed', {});
    for (const listener of [...closedListeners]) listener();
  });
  let current: PersistenceSnapshot;
  let epoch = 0;
  try {
    if (fenced) epoch = await claimWriterEpoch(db);
    current = await readAll(db, keyRange, sources, account);
  } catch (error) {
    db.close();
    throw error;
  }
  let writes: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = writes.then(work, work);
    writes = result.then(() => undefined, () => undefined);
    return result;
  };

  /** First request of a fenced write: aborts the whole transaction, including puts queued after it, once a newer holder owns the epoch. */
  function guardEpoch(tx: IDBTransaction): () => boolean {
    let tripped = false;
    if (fenced) {
      const request = tx.objectStore('meta').get('writerEpoch') as IDBRequest<MetaRow | undefined>;
      request.onsuccess = () => {
        const row = request.result;
        if (row?.k === 'writerEpoch' && row.v === epoch) return;
        tripped = true;
        tx.abort();
      };
    }
    return () => tripped;
  }

  function writeTx<T>(stores: string[], work: (tx: IDBTransaction) => () => T): Promise<T> {
    return serialize(async () => {
      const tx = db.transaction(fenced ? [...stores, 'meta'] : stores, 'readwrite', { durability: 'strict' });
      const finished = committed(tx);
      const wasFenced = guardEpoch(tx);
      let result: () => T;
      try {
        result = work(tx);
      } catch (error) {
        // A put that throws (an uncloneable value) must not leave the requests queued before it to commit.
        try { tx.abort(); } catch { /* already finished */ }
        finished.catch(() => undefined);
        throw error;
      }
      try {
        await finished;
      } catch (error) {
        if (wasFenced()) {
          log.warn('chat.writer_fenced', { epoch });
          throw new IpcError('E_FENCED', 'This engine no longer owns database writes');
        }
        throw error;
      }
      return result();
    });
  }

  const ctx: StoreContext = {
    db, keyRange, sources, log, fenced, account, epoch,
    state: { current, committedOutbox: new Map(current.outbox) },
    serialize,
    idle: () => writes,
    guardEpoch,
    scopeOf: (tx) => ({ messages: tx.objectStore('messages'), keyRange, me: account.userId, receipts: tx.objectStore('convReceipts') }),
    writeTx,
    read: (store, request) => done(request(db.transaction(store, 'readonly').objectStore(store))),
    reactRange: (convId, serverId) => keyRange.bound([convId, serverId], [convId, serverId, []]),
    // Assigned right below: the queue's commit needs the context it is part of.
    writeQueue: undefined as never,
    close() { db.close(); },
    onClosed(cb) {
      closedListeners.add(cb);
      return () => { closedListeners.delete(cb); };
    },
  };
  ctx.writeQueue = createWriteQueue<IdbOp>({
    schedule: realScheduler,
    async commit(ops) {
      let thrown: () => unknown = () => undefined;
      try {
        await writeTx(['messages', 'messageReacts', 'convState', 'convs', 'convReceipts'], (tx) => {
          thrown = placeOps(ctx, tx, ops);
          return () => undefined;
        });
      } catch (err) {
        // QuotaExceededError from a failed put carries the storage-full signal.
        throw thrown() ?? err;
      }
    },
  });
  return ctx;
}
