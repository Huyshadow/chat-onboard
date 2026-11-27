import { createWriteQueue } from '@chat/application/write-queue';
import { realScheduler } from '@platform/scheduler';
import { IpcError } from '@shared/ipc/errors';
import type { Logger } from '@platform/logger';
import type { ChatHistory, HistoryPage } from '@chat/application/history';
import { byClientMsgId, fromUnsentRow, outboxOps, type AppendBatch, type AppendResult, type ChatPersistence, type OutboxEntry, type PersistenceSnapshot, type SaveResult, type UnsentStorage } from '@chat/application/persistence';
import type { ReactionStorage } from '@chat/application/reaction-storage';
import type { SyncStorage } from '@chat/application/sync-storage';
import { rowKey, type MessageReacts as EngineReacts } from '@chat/application/react-rows';
import type { ConvHead, MessageReacts, ReactChange, StoredMessage, UnsentRow, UnsentStatus, WriteOp } from '@shared/domain/chat-domain';
import { CHAT_PAGE, MAX_DAL_CONVS } from '@shared/limits';
import type { BlobSourceRegistry } from './blob-source-registry';
import {
  CHAT_DB_VERSION,
  committed,
  done,
  upgradeChatDb,
  type AccountRow,
  type ConvReceiptRow,
  type ConversationRow,
  type ConvRow,
  type ConvStateRow,
  type MemberRow,
  type MessageReactRow,
  type MessageRow,
  type MetaRow,
  type ReactRow,
  type UnsentFile,
} from './indexeddb-schema';

export interface IndexedDbStoreDeps {
  idb: IDBFactory;
  keyRange: typeof IDBKeyRange;
  dbName: string;
  sources: BlobSourceRegistry;
  log: Logger;
  /** True: bump `meta.writerEpoch` on open and abort any append or save once a newer holder has bumped it again. */
  fenced?: boolean;
  /** The user and device this database belongs to: what `account_store` is keyed and filled with. */
  account?: { userId: string; deviceId: string };
}

type WriteOutcome = 'ok' | 'fenced' | 'failed' | 'quota';

/** The browser refuses a write it has no room for either at once (the put throws) or when the transaction aborts. */
const isQuota = (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError';

export type IndexedDbStore = ChatPersistence & ChatHistory & ReactionStorage & SyncStorage & UnsentStorage & {
  /** G6: the stored unread count of every conversation that has a view row. */
  unreadCounts(): Promise<Map<number, number>>;
  close(): void;
  /** Fires once when another connection (a newer tab, `deleteDatabase`) forces this one closed; never for our own `close()`. */
  onClosed(cb: () => void): () => void;
};

function openDb(idb: IDBFactory, dbName: string, onVersionChange: () => void): Promise<IDBDatabase> {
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

const copy = (value: PersistenceSnapshot): PersistenceSnapshot => ({
  convs: new Map([...value.convs].map(([id, state]) => [id, { ...state }])),
  outbox: new Map([...value.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
  ids: { last: value.ids.last, recent: new Map(value.ids.recent) },
});

type Account = { userId: string; deviceId: string };
/** A WriteOp with its file resolved to the Blob it is stored as. */
type IdbOp = Exclude<WriteOp, { op: 'saveUnsent' }> | { op: 'saveUnsent'; row: Omit<UnsentRow, 'attachment'>; file?: UnsentFile };
type Key = [string, string, string];

/**
 * The row's key (v1 ERD). Absent device: my message is this device's, another sender's ''. Absent client_msg_id (a
 * wire message that did not carry it): '~conv:server_id', unique like [convId, serverId] and never a clock id.
 */
function keyOf(m: StoredMessage, me: Account): Key {
  return [m.sender, m.senderDeviceId ?? (m.sender === me.userId ? me.deviceId : ''), m.clientMsgId ?? `~${m.convId}:${m.serverId}`];
}

/** Keeps the transaction alive when a write only hits a unique key (first write wins), and runs `onConflict`. */
function onConstraint(request: IDBRequest, onConflict?: () => void): void {
  request.onerror = (event) => {
    if (request.error?.name !== 'ConstraintError') return;
    event.preventDefault();
    event.stopPropagation();
    onConflict?.();
  };
}

/**
 * Stores sent messages. First write wins: a row already stored under its key or its [convId, serverId] is left as it is.
 * My own unsent row (same key) turns sent in place (never a second row); if another row already holds its
 * [convId, serverId] (a copy whose client_msg_id the wire did not carry), the unsent row goes instead. `stored` runs for
 * every row added or turned sent.
 */
function storeMessages(messages: IDBObjectStore, batch: StoredMessage[], me: Account, stored?: (m: StoredMessage) => void): void {
  for (const m of batch) {
    const key = keyOf(m, me);
    const { reactionRev, senderDeviceId: _device, clientMsgId: _id, ...rest } = m;
    // The wire baseline becomes the played revision; the row's own reactionRev starts at 0, as in SQLite.
    const row: MessageRow = { ...rest, senderDeviceId: key[1], clientMsgId: key[2], status: 'sent', reactionPlayedRev: reactionRev ?? 0 };
    if (key[0] !== me.userId || key[1] !== me.deviceId) {
      const add = messages.add(row);
      onConstraint(add);
      add.onsuccess = () => stored?.(m);
      continue;
    }
    const existing = messages.get(key) as IDBRequest<MessageRow | undefined>;
    existing.onsuccess = () => {
      const old = existing.result;
      if (old?.status === 'sent') return;
      const write = old ? messages.put(row) : messages.add(row);
      onConstraint(write, () => { if (old) messages.delete(key); });
      write.onsuccess = () => stored?.(m);
    };
  }
}

/** A sent row as `readHistory` has always returned it: the StoredMessage fields only. */
function storedOf(row: MessageRow): StoredMessage {
  const { convId, serverId, serverMsgId, sender, clientMsgId, body, ts, attachment } = row;
  return { convId, serverId: serverId!, serverMsgId: serverMsgId ?? '', sender, body, ts, ...(attachment && { attachment }), ...(!clientMsgId.startsWith('~') && { clientMsgId }) };
}

const UNSENT: UnsentStatus[] = ['failed', 'pending', 'uploading'];

/** Where the unread count is kept and who "I" am: the others' messages are counted (G6). */
interface UnreadScope {
  messages: IDBObjectStore;
  keyRange: typeof IDBKeyRange;
  me: string;
  /** `convReceipts`: my row there is my read id (v7). */
  receipts: IDBObjectStore;
}

/**
 * G6: counts the others' messages above `readSeq` inside the caller's transaction (recalled ones not, G5). Requests run
 * in the order they are placed, so the count sees every add, delete and put placed before it.
 */
function countUnread(scope: UnreadScope, convId: number, readSeq: number, done: (n: number) => void): void {
  let n = 0;
  const request = scope.messages.index('byServer').openCursor(scope.keyRange.bound([convId, readSeq + 1], [convId, []]));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) { done(n); return; }
    const row = cursor.value as MessageRow;
    if (row.sender !== scope.me && !row.recalled) n += 1;
    cursor.continue();
  };
}

/** What a receipts row becomes: delivered, read and read_at only go up, a read implies delivered, a null read_at never replaces a real one. */
function mergeReceiptRow(old: ConvReceiptRow | undefined, r: ConvReceiptRow): ConvReceiptRow {
  const readId = Math.max(old?.readId ?? 0, r.readId);
  return {
    convId: r.convId,
    userId: r.userId,
    deliveredId: Math.max(old?.deliveredId ?? 0, r.deliveredId, readId),
    readId,
    readAt: old && r.readId <= old.readId ? old.readAt : (r.readAt ?? old?.readAt ?? null),
  };
}

/** Raises one receipts row in the caller's transaction; `done` runs once the put is placed. */
function putReceipt(scope: UnreadScope, r: ConvReceiptRow, done: (merged: ConvReceiptRow, rose: boolean) => void): void {
  const request = scope.receipts.get([r.convId, r.userId]) as IDBRequest<ConvReceiptRow | undefined>;
  request.onsuccess = () => {
    const old = request.result;
    const merged = mergeReceiptRow(old, r);
    scope.receipts.put(merged satisfies ConvReceiptRow);
    done(merged, !old || merged.readId > old.readId);
  };
}

/** Writes a conv row with its unread count (above my read id), keeping the event cursor. */
function putCounted(convs: IDBObjectStore, scope: UnreadScope, next: ConvRow, old: ConvRow | undefined, recount: boolean): void {
  const eventCursor = old?.eventCursor;
  const put = (unread: number) => convs.put({ ...next, ...(eventCursor && { eventCursor }), unread } satisfies ConvRow);
  if (!recount && old) { put(old.unread ?? 0); return; }
  const mine = scope.receipts.get([next.convId, scope.me]) as IDBRequest<ConvReceiptRow | undefined>;
  mine.onsuccess = () => countUnread(scope, next.convId, mine.result?.readId ?? 0, put);
}

/** Recounts unread of a conversation that has a row (SQLite: an UPDATE that touches nothing otherwise); `done` runs after the put. */
function recountConv(convs: IDBObjectStore, scope: UnreadScope, convId: number, done: () => void): void {
  const existing = convs.get(convId) as IDBRequest<ConvRow | undefined>;
  existing.onsuccess = () => {
    const old = existing.result;
    if (!old) { done(); return; }
    const eventCursor = old.eventCursor;
    const mine = scope.receipts.get([convId, scope.me]) as IDBRequest<ConvReceiptRow | undefined>;
    mine.onsuccess = () => countUnread(scope, convId, mine.result?.readId ?? 0, (unread) => {
      const put = convs.put({ ...old, ...(eventCursor && { eventCursor }), unread } satisfies ConvRow);
      put.onsuccess = done;
    });
  };
}

/**
 * Raises a conv row's view columns (cursor, lastSeq) without losing its event cursor, and my read id (my own
 * `convReceipts` row) to `readSeq`. They only go up, so a snapshot captured before an applyUpdates landed cannot undo it.
 * Unread is recounted when my read id rises or `recount` says rows changed.
 */
function putConvRow(convs: IDBObjectStore, scope: UnreadScope, row: { convId: number; cursor: number; lastSeq: number; readSeq: number }, recount = false): void {
  const existing = convs.get(row.convId) as IDBRequest<ConvRow | undefined>;
  existing.onsuccess = () => {
    const old = existing.result;
    const next: ConvRow = {
      convId: row.convId,
      cursor: Math.max(old?.cursor ?? 0, row.cursor),
      lastSeq: Math.max(old?.lastSeq ?? 0, row.lastSeq),
    };
    if (row.readSeq > 0) {
      putReceipt(scope, { convId: row.convId, userId: scope.me, deliveredId: row.readSeq, readId: row.readSeq, readAt: null }, (_merged, rose) => putCounted(convs, scope, next, old, recount || rose));
    } else {
      putCounted(convs, scope, next, old, recount);
    }
  };
}

function requireRevision(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid revision');
}

function requireCount(count: number, reactKey: string): void {
  if (!Number.isSafeInteger(count) || count < 1 || reactKey === '') throw new Error('invalid react count');
}

/** The reactKey of a member's "cleared at rev" marker row. */
const CLEARED = '';

/** A stored message and its reaction rows (markers included), keyed by [userId, reactKey]. */
interface ReactState {
  row: MessageRow | undefined;
  reacts: Map<string, MessageReactRow>;
}

const reactKeyOf = (userId: string, reactKey: string): string => JSON.stringify([userId, reactKey]);

/** Same rule as the SQLite store: newer than the row, the member's last clear and the last full set. */
function applyChangeTo(state: ReactState, convId: number, c: ReactChange): void {
  const row = state.row;
  if (!row) return;
  const marker = state.reacts.get(reactKeyOf(c.userId, CLEARED))?.rev ?? 0;
  if (c.rev <= (row.reactsBaseRev ?? 0) || c.rev <= marker) return;
  if (c.kind === 'set') {
    const k = reactKeyOf(c.userId, c.reactKey);
    if (c.rev <= (state.reacts.get(k)?.rev ?? 0)) return;
    state.reacts.set(k, { convId, seq: c.seq, userId: c.userId, reactKey: c.reactKey, count: c.count, rev: c.rev });
  } else {
    for (const [k, r] of state.reacts) if (r.userId === c.userId && r.reactKey !== CLEARED && r.rev < c.rev) state.reacts.delete(k);
    state.reacts.set(reactKeyOf(c.userId, CLEARED), { convId, seq: c.seq, userId: c.userId, reactKey: CLEARED, count: 0, rev: c.rev });
  }
  state.row = { ...row, reactionRev: Math.max(row.reactionRev ?? 0, c.rev) };
}

/** My unsent rows, by client_msg_id (shorter first, then by text). */
async function readUnsent(db: IDBDatabase, keyRange: typeof IDBKeyRange, sources: BlobSourceRegistry, me: Account): Promise<UnsentRow[]> {
  const tx = db.transaction('messages', 'readonly');
  const index = tx.objectStore('messages').index('unsent');
  const found = (await Promise.all(UNSENT.map((status) => done(index.getAll(keyRange.bound([status], [status, []])) as IDBRequest<MessageRow[]>)))).flat();
  return found
    .filter((r) => r.sender === me.userId && r.senderDeviceId === me.deviceId)
    .sort((a, b) => byClientMsgId(a.clientMsgId, b.clientMsgId))
    .map((r) => ({
      clientMsgId: r.clientMsgId, convId: r.convId, body: r.body, ts: r.ts, status: r.status as UnsentStatus, attempts: r.attempts ?? 0,
      ...(r.file && { attachment: { source: sources.register(r.file.blob), name: r.file.name, size: r.file.size, mime: r.file.mime, ...(r.file.sha256 && { sha256: r.file.sha256 }), ...(r.file.mediaId && { mediaId: r.file.mediaId }) } }),
    }));
}

/** The highest client_msg_id of my rows from `device`, sent or not; '' when none. */
async function readMaxClientMsgId(db: IDBDatabase, keyRange: typeof IDBKeyRange, me: Account, device: string): Promise<string> {
  const keys = await done(db.transaction('messages', 'readonly').objectStore('messages').getAllKeys(keyRange.bound([me.userId, device], [me.userId, device, []])));
  let max = '';
  for (const k of keys as Key[]) if (!k[2].startsWith('~') && byClientMsgId(k[2], max) > 0) max = k[2];
  return max;
}

async function readAll(db: IDBDatabase, keyRange: typeof IDBKeyRange, sources: BlobSourceRegistry, me: Account): Promise<PersistenceSnapshot> {
  const readTx = db.transaction(['convs', 'convReceipts'], 'readonly');
  const convs = await done(readTx.objectStore('convs').getAll() as IDBRequest<ConvRow[]>);
  const mine = await done(readTx.objectStore('convReceipts').getAll() as IDBRequest<ConvReceiptRow[]>);
  const readOf = new Map(mine.filter((r) => r.userId === me.userId).map((r) => [r.convId, r.readId]));
  const unsent = await readUnsent(db, keyRange, sources, me);
  const last = Number(await readMaxClientMsgId(db, keyRange, me, me.deviceId));
  return {
    convs: new Map(convs.map(({ convId, cursor, lastSeq }) => [convId, { cursor, lastSeq, readSeq: readOf.get(convId) ?? 0 }])),
    outbox: new Map(unsent.map((row) => [row.clientMsgId, fromUnsentRow(row)])),
    // Schema v6: the last id is the highest one this device used (its rows); request keys are not kept across a restart.
    ids: { last: Number.isSafeInteger(last) ? last : 0, recent: new Map() },
  };
}

async function claimWriterEpoch(db: IDBDatabase): Promise<number> {
  const tx = db.transaction(['meta'], 'readwrite', { durability: 'strict' });
  const finished = committed(tx);
  const meta = tx.objectStore('meta');
  const row = await done(meta.get('writerEpoch') as IDBRequest<MetaRow | undefined>);
  const epoch = (row?.k === 'writerEpoch' ? row.v : 0) + 1;
  meta.put({ k: 'writerEpoch', v: epoch } satisfies MetaRow);
  await finished;
  return epoch;
}

/** Browser chat store. Accepted writes share one queue so a later save cannot rewind an append. */
export async function openIndexedDbStore(deps: IndexedDbStoreDeps): Promise<IndexedDbStore> {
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
  /** What the last committed save wrote: the next save writes only what changed since (no full-outbox rewrite). */
  let committedOutbox: Map<string, OutboxEntry> = new Map(current.outbox);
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

  const scopeOf = (tx: IDBTransaction): UnreadScope => ({ messages: tx.objectStore('messages'), keyRange, me: account.userId, receipts: tx.objectStore('convReceipts') });

  async function appendPage(captured: AppendBatch): Promise<WriteOutcome> {
    let tx: IDBTransaction | undefined;
    let finished: Promise<void> | undefined;
    let wasFenced = () => false;
    try {
      tx = db.transaction(fenced ? ['messages', 'convs', 'convReceipts', 'meta'] : ['messages', 'convs', 'convReceipts'], 'readwrite', { durability: 'strict' });
      finished = committed(tx);
      wasFenced = guardEpoch(tx);
      storeMessages(tx.objectStore('messages'), captured.messages, account);
      putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId: captured.convId, ...captured.proposed }, true);
      await finished;
      return 'ok';
    } catch {
      try { tx?.abort(); } catch { /* already finished */ }
      finished?.catch(() => undefined);
      return wasFenced() ? 'fenced' : 'failed';
    }
  }

  /** Resolves every file before any transaction opens: nothing but IDB requests may be awaited inside one. */
  function resolveOps(ops: WriteOp[]): IdbOp[] | undefined {
    const out: IdbOp[] = [];
    for (const o of ops) {
      if (o.op !== 'saveUnsent') { out.push(o); continue; }
      const { attachment, ...row } = o.row;
      if (!attachment) { out.push({ op: 'saveUnsent', row }); continue; }
      const blob = sources.resolve(attachment.source);
      if (!blob) {
        log.error('chat.source_missing', { clientMsgId: o.row.clientMsgId });
        return undefined;
      }
      out.push({ op: 'saveUnsent', row, file: { blob, name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) } });
    }
    return out;
  }

  /**
   * Places the ops in `tx`, one after the other (each reads the row the previous one wrote). Only my unsent rows change;
   * a sent row is never written back to another status. `markSent` raises the view head like applyUpdates. A write
   * that throws (a browser out of room for a file) aborts the transaction; the returned reader gives that error.
   */
  function placeOps(tx: IDBTransaction, ops: IdbOp[]): () => unknown {
    let thrown: unknown;
    const messages = tx.objectStore('messages');
    const myKey = (clientMsgId: string): Key => [account.userId, account.deviceId, clientMsgId];
    const step = (i: number): void => {
      const o = ops[i];
      if (!o) return;
      const next = () => step(i + 1);
      if (o.op === 'markSent') {
        const m = { ...o.message, sender: account.userId, senderDeviceId: o.message.senderDeviceId ?? account.deviceId };
        storeMessages(messages, [m], account, () => putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId: m.convId, cursor: m.serverId, lastSeq: m.serverId, readSeq: 0 }, true));
        // The store's own requests are placed first; the next op reads after them.
        const fence = messages.get(myKey(m.clientMsgId ?? ''));
        fence.onsuccess = next;
        return;
      }
      if (o.op === 'receipts') {
        // Rows one after another, each with the recount of my chat (G6), so the next op sees the finished work.
        const scope = scopeOf(tx);
        const convs = tx.objectStore('convs');
        const row = (n: number): void => {
          const r = o.rows[n];
          if (!r) { next(); return; }
          putReceipt(scope, r, () => { if (r.userId === account.userId) recountConv(convs, scope, r.convId, () => row(n + 1)); else row(n + 1); });
        };
        row(0);
        return;
      }
      const id = o.op === 'saveUnsent' ? o.row.clientMsgId : o.clientMsgId;
      const request = messages.get(myKey(id)) as IDBRequest<MessageRow | undefined>;
      request.onsuccess = () => {
        const old = request.result;
        if (old?.status === 'sent' || (!old && o.op !== 'saveUnsent')) { next(); return; }
        const place = (): IDBRequest => {
          if (o.op === 'saveUnsent') {
            return messages.put({
              convId: o.row.convId, sender: account.userId, senderDeviceId: account.deviceId, clientMsgId: id, status: o.row.status,
              attempts: old ? (old.attempts ?? 0) : o.row.attempts, body: o.row.body, ts: o.row.ts, ...(o.file && { file: o.file }),
            } satisfies MessageRow);
          }
          if (o.op === 'setStatus') return messages.put({ ...old!, status: o.status } satisfies MessageRow);
          if (o.op === 'setAttempts') return messages.put({ ...old!, attempts: o.attempts } satisfies MessageRow);
          return messages.delete(myKey(id));
        };
        let write: IDBRequest;
        try {
          write = place();
        } catch (err) {
          thrown = err;
          tx.abort();
          return;
        }
        write.onsuccess = next;
      };
    };
    step(0);
    return () => thrown;
  }

  async function savePage(convRows: (ConvRow & { readSeq: number })[], ops: IdbOp[]): Promise<WriteOutcome> {
    let thrown: () => unknown = () => undefined;
    let tx: IDBTransaction | undefined;
    let finished: Promise<void> | undefined;
    let wasFenced = () => false;
    try {
      tx = db.transaction(['convs', 'convReceipts', 'meta', 'messages'], 'readwrite', { durability: 'strict' });
      finished = committed(tx);
      wasFenced = guardEpoch(tx);
      const convs = tx.objectStore('convs');
      const scope = scopeOf(tx);
      for (const row of convRows) putConvRow(convs, scope, row);
      thrown = placeOps(tx, ops);
      await finished;
      return 'ok';
    } catch (err) {
      try { tx?.abort(); } catch { /* already finished */ }
      finished?.catch(() => undefined);
      return wasFenced() ? 'fenced' : isQuota(err) || isQuota(tx?.error) || isQuota(thrown()) ? 'quota' : 'failed';
    }
  }

  /** A serialized, fenced write; `work` queues its requests and returns a reader for the result once committed. */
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

  const writeQueue = createWriteQueue<IdbOp>({
    schedule: realScheduler,
    async commit(ops) {
      let thrown: () => unknown = () => undefined;
      try {
        await writeTx(['messages', 'convs', 'convReceipts'], (tx) => {
          thrown = placeOps(tx, ops);
          return () => undefined;
        });
      } catch (err) {
        // QuotaExceededError from a failed put carries the storage-full signal.
        throw thrown() ?? err;
      }
    },
  });

  const reactRange = (convId: number, seq: number): IDBKeyRange => keyRange.bound([convId, seq], [convId, seq, []]);

  /**
   * Reads each message and its reaction rows inside `tx`, lets `change` edit them in memory once all have arrived,
   * then writes back what changed. Every request stays inside the one transaction.
   */
  function withReactState(tx: IDBTransaction, convId: number, seqs: number[], change: (states: Map<number, ReactState>) => void): void {
    const messages = tx.objectStore('messages');
    const reacts = tx.objectStore('messageReacts');
    const states = new Map<number, ReactState>();
    const before = new Map<number, { row: MessageRow | undefined; reacts: Map<string, MessageReactRow> }>();
    let pending = seqs.length * 2;
    const arrived = () => {
      pending -= 1;
      if (pending > 0) return;
      for (const [seq, s] of states) before.set(seq, { row: s.row, reacts: new Map(s.reacts) });
      change(states);
      for (const [seq, s] of states) {
        const old = before.get(seq)!;
        if (!s.row) continue;
        if (s.row !== old.row) messages.put(s.row);
        for (const [k, r] of old.reacts) if (!s.reacts.has(k)) reacts.delete([convId, seq, r.userId, r.reactKey]);
        for (const [k, r] of s.reacts) if (old.reacts.get(k) !== r) reacts.put(r);
      }
    };
    for (const seq of seqs) {
      const state: ReactState = { row: undefined, reacts: new Map() };
      states.set(seq, state);
      const m = messages.index('byServer').get([convId, seq]) as IDBRequest<MessageRow | undefined>;
      m.onsuccess = () => { state.row = m.result; arrived(); };
      const r = reacts.getAll(reactRange(convId, seq)) as IDBRequest<MessageReactRow[]>;
      r.onsuccess = () => {
        for (const row of r.result) state.reacts.set(reactKeyOf(row.userId, row.reactKey), row);
        arrived();
      };
    }
  }

  function read<T>(store: string, request: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return done(request(db.transaction(store, 'readonly').objectStore(store)));
  }

  function pageReacts(messages: MessageRow[], rows: MessageReactRow[]): Map<number, EngineReacts> {
    const out = new Map<number, EngineReacts>();
    const of = (seq: number) => {
      let m = out.get(seq);
      if (!m) {
        const row = messages.find((x) => x.serverId === seq);
        m = { rows: new Map(), cleared: new Map(), baseRev: row?.reactsBaseRev ?? 0, reactionRev: row?.reactionRev ?? 0, playedRev: row?.reactionPlayedRev ?? 0, bigRev: 0 };
        out.set(seq, m);
      }
      return m;
    };
    for (const r of rows) {
      if (r.reactKey === CLEARED) of(r.seq).cleared.set(r.userId, r.rev);
      else of(r.seq).rows.set(rowKey(r.userId, r.reactKey), { userId: r.userId, reactKey: r.reactKey, count: r.count, rev: r.rev });
    }
    return out;
  }

  function readPage(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage> {
    const empty: HistoryPage = { messages: [], hasMore: false };
    const limit = Math.min(req.limit, CHAT_PAGE);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['convs', 'messages', 'messageReacts'], 'readonly');
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
      const convRequest = tx.objectStore('convs').get(convId) as IDBRequest<ConvRow | undefined>;
      convRequest.onsuccess = () => {
        const conv = convRequest.result;
        if (!conv) { resolve(empty); return; }
        const top = Math.min(conv.cursor, (req.beforeSeq ?? Number.POSITIVE_INFINITY) - 1);
        if (top < 1 || limit < 1) { resolve(empty); return; }
        const rows: MessageRow[] = [];
        const cursorRequest = tx.objectStore('messages').index('byServer').openCursor(keyRange.bound([convId, 1], [convId, top]), 'prev');
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor && rows.length < limit + 1) {
            rows.push(cursor.value as MessageRow);
            cursor.continue();
            return;
          }
          const messages = rows.slice(0, limit).reverse();
          const hasMore = rows.length > limit;
          if (messages.length === 0) { resolve({ messages: [], hasMore }); return; }
          // The page's stored reactions in one range, like the desktop's history query (multi-react).
          const range = keyRange.bound([convId, messages[0]!.serverId], [convId, messages.at(-1)!.serverId, []]);
          const reactRequest = tx.objectStore('messageReacts').getAll(range) as IDBRequest<MessageReactRow[]>;
          reactRequest.onsuccess = () => resolve({ messages: messages.map(storedOf), hasMore, reacts: pageReacts(messages, reactRequest.result) });
        };
      };
    });
  }

  return {
    async load() { return copy(current); },
    append(batch: AppendBatch): Promise<AppendResult> {
      const captured: AppendBatch = { ...batch, messages: batch.messages.map((message) => ({ ...message, ...(message.attachment && { attachment: { ...message.attachment } }) })), proposed: { ...batch.proposed } };
      const identity = { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision };
      return serialize(async () => {
        const outcome = await appendPage(captured);
        if (outcome === 'ok') return { ...identity, ok: true, committed: { ...captured.proposed } };
        if (outcome === 'fenced') log.warn('chat.writer_fenced', { epoch });
        else log.error('chat.append_failed', { convId: captured.convId, count: captured.messages.length, code: 'E_IDB' });
        return { ...identity, ok: false };
      });
    },
    save(snapshot: PersistenceSnapshot): Promise<SaveResult> {
      const captured = copy(snapshot);
      return serialize(async (): Promise<SaveResult> => {
        if (captured.convs.size > MAX_DAL_CONVS) log.warn('chat.convs_capped', { dropped: captured.convs.size - MAX_DAL_CONVS, cap: MAX_DAL_CONVS });
        const ops = resolveOps(outboxOps(committedOutbox, captured.outbox));
        if (!ops) return { ok: false };
        const convRows = [...captured.convs].slice(0, MAX_DAL_CONVS).map(([convId, c]) => ({ convId, cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq }));
        const outcome = await savePage(convRows, ops);
        if (outcome !== 'ok') {
          if (outcome === 'fenced') log.warn('chat.writer_fenced', { epoch });
          else log.error('chat.state_save_failed', { code: outcome === 'quota' ? 'E_QUOTA' : 'E_IDB' });
          return outcome === 'quota' ? { ok: false, quota: true } : { ok: false };
        }
        // Only a committed save changes what load() returns.
        committedOutbox = captured.outbox;
        current = {
          convs: new Map([...captured.convs].slice(0, MAX_DAL_CONVS)),
          outbox: captured.outbox,
          ids: { last: captured.ids.last, recent: new Map(captured.ids.recent) },
        };
        return { ok: true };
      });
    },
    async flush() { await writeQueue.flush(); await writes; },
    readHistory: readPage,
    async messageReacts(convId, seq): Promise<MessageReacts | null> {
      const [row, rows] = await new Promise<[MessageRow | undefined, MessageReactRow[]]>((resolve, reject) => {
        const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
        tx.onerror = () => reject(tx.error);
        const m = tx.objectStore('messages').index('byServer').get([convId, seq]) as IDBRequest<MessageRow | undefined>;
        const r = tx.objectStore('messageReacts').getAll(reactRange(convId, seq)) as IDBRequest<MessageReactRow[]>;
        tx.oncomplete = () => resolve([m.result, r.result]);
      });
      if (!row) return null;
      return {
        rows: rows.filter((r) => r.reactKey !== CLEARED).map(({ userId, reactKey, count, rev }) => ({ userId, reactKey, count, rev })),
        reactionRev: row.reactionRev ?? 0,
        baseRev: row.reactsBaseRev ?? 0,
        playedRev: row.reactionPlayedRev ?? 0,
      };
    },
    async markReactionPlayed(convId, seq, rev) {
      requireRevision(rev);
      await writeTx(['messages'], (tx) => {
        const messages = tx.objectStore('messages');
        const request = messages.index('byServer').get([convId, seq]) as IDBRequest<MessageRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          if (row && rev > (row.reactionPlayedRev ?? 0)) messages.put({ ...row, reactionPlayedRev: rev } satisfies MessageRow);
        };
        return () => undefined;
      });
    },
    async applyReactChanges(convId, changes, eventSeq) {
      requireRevision(eventSeq);
      for (const c of changes) {
        requireRevision(c.rev);
        if (c.kind === 'set') requireCount(c.count, c.reactKey);
      }
      return writeTx(['messages', 'messageReacts', 'convs'], (tx) => {
        withReactState(tx, convId, [...new Set(changes.map((c) => c.seq))], (states) => {
          for (const c of changes) applyChangeTo(states.get(c.seq)!, convId, c);
        });
        let cursor = 0;
        const convs = tx.objectStore('convs');
        const request = convs.get(convId) as IDBRequest<ConvRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          if (!row) return;
          cursor = Math.max(row.eventCursor ?? 0, eventSeq);
          if (cursor !== row.eventCursor) convs.put({ ...row, eventCursor: cursor } satisfies ConvRow);
        };
        return () => cursor;
      });
    },
    async applyReactSnapshots(convId, snapshots) {
      for (const snap of snapshots) {
        requireRevision(snap.rev);
        for (const r of snap.rows) requireCount(r.count, r.reactKey);
      }
      await writeTx(['messages', 'messageReacts'], (tx) => {
        withReactState(tx, convId, snapshots.map((snap) => snap.seq), (states) => {
          for (const snap of snapshots) {
            const state = states.get(snap.seq)!;
            const row = state.row;
            if (!row || snap.rev <= (row.reactsBaseRev ?? 0)) continue;
            // Rows and markers newer than the set stay: they are changes the set does not include yet.
            for (const [k, r] of state.reacts) if (r.rev <= snap.rev) state.reacts.delete(k);
            for (const r of snap.rows) {
              const k = reactKeyOf(r.userId, r.reactKey);
              if ((state.reacts.get(reactKeyOf(r.userId, CLEARED))?.rev ?? 0) > snap.rev || state.reacts.has(k)) continue;
              state.reacts.set(k, { convId, seq: snap.seq, userId: r.userId, reactKey: r.reactKey, count: r.count, rev: snap.rev });
            }
            state.row = { ...row, reactsBaseRev: snap.rev, reactionRev: Math.max(row.reactionRev ?? 0, snap.rev) };
          }
        });
        return () => undefined;
      });
    },
    async upsertMembers(convId, rows) {
      await writeTx(['members'], (tx) => {
        const store = tx.objectStore('members');
        for (const r of rows) store.put({ convId, userId: r.userId, name: r.name } satisfies MemberRow);
        return () => undefined;
      });
    },
    async members(convId) {
      const rows = await read('members', (s) => s.getAll(keyRange.bound([convId], [convId, []])) as IDBRequest<MemberRow[]>);
      return rows.map(({ userId, name }) => ({ userId, name }));
    },
    async eventCursor(convId) {
      return (await read('convs', (s) => s.get(convId) as IDBRequest<ConvRow | undefined>))?.eventCursor ?? 0;
    },
    async advanceEventCursor(convId, eventSeq) {
      requireRevision(eventSeq);
      return writeTx(['convs'], (tx) => {
        let cursor = 0;
        const convs = tx.objectStore('convs');
        const request = convs.get(convId) as IDBRequest<ConvRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          if (!row) return;
          cursor = Math.max(row.eventCursor ?? 0, eventSeq);
          if (cursor !== row.eventCursor) convs.put({ ...row, eventCursor: cursor } satisfies ConvRow);
        };
        return () => cursor;
      });
    },
    async upsertConversations(rows) {
      await writeTx(['conversations'], (tx) => {
        const store = tx.objectStore('conversations');
        for (const row of rows) store.put({ ...row } satisfies ConversationRow);
        return () => undefined;
      });
    },
    conversations() {
      return read('conversations', (s) => s.getAll() as IDBRequest<ConversationRow[]>);
    },
    async upsertReacts(rows) {
      await writeTx(['reacts'], (tx) => {
        const store = tx.objectStore('reacts');
        for (const row of rows) store.put({ ...row } satisfies ReactRow);
        return () => undefined;
      });
    },
    reacts() {
      return read('reacts', (s) => s.getAll() as IDBRequest<ReactRow[]>);
    },
    async applyUpdates(page) {
      await writeQueue.flush().catch(() => undefined);
      await writeTx(['messages', 'messageReacts', 'accountStore', 'convState', 'convs', 'convReceipts'], (tx) => {
        // Messages, synced_id, pts, the view and unread are one transaction: if any request throws or fails, none is kept.
        // Requests run in the order they are placed; the view rows (and their unread counts) are placed last.
        const messages = tx.objectStore('messages');
        const states = tx.objectStore('convState');
        const touched = new Set<number>();
        // too_far (D2): a conversation whose head moved past my synced_id loses its sent rows and their reactions. A
        // snapshot page carries no messages, so nothing added below can be deleted here.
        const heads = new Map<number, ConvHead>();
        const cleared = new Set<number>();
        if (page.snapshot) {
          for (const h of page.heads ?? []) {
            heads.set(h.convId, h);
            touched.add(h.convId);
            const request = states.get(h.convId) as IDBRequest<ConvStateRow | undefined>;
            request.onsuccess = () => {
              const row = request.result;
              const synced = row?.syncedId ?? 0;
              if (h.lastServerId <= synced) return;
              cleared.add(h.convId);
              // Only sent rows are in byServer: my unsent rows of this chat stay (D2).
              const sent = messages.index('byServer').openCursor(keyRange.bound([h.convId], [h.convId, []]));
              sent.onsuccess = () => {
                const cursor = sent.result;
                if (!cursor) return;
                cursor.delete();
                cursor.continue();
              };
              tx.objectStore('messageReacts').delete(keyRange.bound([h.convId], [h.convId, []]));
              states.put({ convId: h.convId, syncedId: h.lastServerId, historyFrom: null } satisfies ConvStateRow);
            };
            putReceipt(scopeOf(tx), { convId: h.convId, userId: account.userId, deliveredId: h.readId, readId: h.readId, readAt: null }, () => undefined);
          }
        }
        storeMessages(messages, page.messages, account);
        const tops = new Map<number, number>();
        for (const m of page.messages) {
          tops.set(m.convId, Math.max(tops.get(m.convId) ?? 0, m.serverId));
          touched.add(m.convId);
        }
        // A READ of mine from my other device: my own receipts row (the unread recount below sees it).
        const scope = scopeOf(tx);
        for (const [convId, readId] of page.readIds ?? []) {
          touched.add(convId);
          if (readId > 0) putReceipt(scope, { convId, userId: account.userId, deliveredId: readId, readId, readAt: null }, () => undefined);
        }
        // G5: a recalled message keeps its row, without its body and attachment, and is no longer unread.
        for (const { convId, serverId } of page.recalls ?? []) {
          touched.add(convId);
          const request = messages.index('byServer').get([convId, serverId]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (!row) return;
            const { attachment: _attachment, ...rest } = row;
            messages.put({ ...rest, body: '', recalled: true } satisfies MessageRow);
          };
        }
        for (const [convId, syncedId] of page.syncedIds) {
          const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            states.put({ convId, syncedId: Math.max(row?.syncedId ?? 0, syncedId), historyFrom: row?.historyFrom ?? null } satisfies ConvStateRow);
          };
        }
        const accounts = tx.objectStore('accountStore');
        const request = accounts.get(account.userId) as IDBRequest<AccountRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          accounts.put({ userId: account.userId, deviceId: row?.deviceId ?? account.deviceId, pts: page.snapshot ? page.pts : Math.max(row?.pts ?? 0, page.pts), serverOffset: row?.serverOffset ?? 0 } satisfies AccountRow);
        };
        // The view head, my read id and unread (G6: recounted with every apply), after everything above.
        const convs = tx.objectStore('convs');
        for (const convId of touched) {
          const existing = convs.get(convId) as IDBRequest<ConvRow | undefined>;
          existing.onsuccess = () => {
            const old = existing.result;
            const h = heads.get(convId);
            const top = tops.get(convId) ?? 0;
            const head = cleared.has(convId) ? h!.lastServerId : Math.max(old?.cursor ?? 0, top);
            const next: ConvRow = {
              convId,
              cursor: head,
              lastSeq: cleared.has(convId) ? head : Math.max(old?.lastSeq ?? 0, top),
            };
            putCounted(convs, scope, next, old, true);
          };
        }
        return () => undefined;
      });
    },
    async loadHistoryFrom(convId) {
      return (await read('convState', (st) => st.get(convId) as IDBRequest<ConvStateRow | undefined>))?.historyFrom ?? null;
    },
    async saveHistory(convId, page, historyFrom) {
      const rows = page.filter((m) => m.convId === convId);
      await writeTx(['messages', 'convState', 'convs', 'convReceipts'], (tx) => {
        // G7: rows, history_from, the view head and unread; never synced_id or pts.
        const messages = tx.objectStore('messages');
        storeMessages(messages, rows, account);
        // G5: a row the server already recalled. A new one was added marked; a stored one loses its body now. Placed
        // before the conv row, so the unread count below sees it.
        for (const m of rows) {
          if (!m.recalled) continue;
          const request = messages.index('byServer').get([convId, m.serverId]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (!row || row.recalled) return;
            const { attachment: _attachment, ...rest } = row;
            messages.put({ ...rest, body: '', recalled: true } satisfies MessageRow);
          };
        }
        const states = tx.objectStore('convState');
        const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          const from = row?.historyFrom ?? null;
          states.put({ convId, syncedId: row?.syncedId ?? 0, historyFrom: from === null ? historyFrom : Math.min(from, historyFrom) } satisfies ConvStateRow);
        };
        const top = rows.reduce((n, m) => Math.max(n, m.serverId), 0);
        putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId, cursor: top, lastSeq: top, readSeq: 0 }, true);
        return () => undefined;
      });
    },
    async unreadCounts() {
      const rows = await read('convs', (st) => st.getAll() as IDBRequest<ConvRow[]>);
      return new Map(rows.map((r) => [r.convId, r.unread ?? 0]));
    },
    async loadPts() {
      return (await read('accountStore', (s) => s.get(account.userId) as IDBRequest<AccountRow | undefined>))?.pts ?? 0;
    },
    async loadServerOffset() {
      return (await read('accountStore', (s) => s.get(account.userId) as IDBRequest<AccountRow | undefined>))?.serverOffset ?? 0;
    },
    async saveServerOffset(offsetMs) {
      await writeTx(['accountStore'], (tx) => {
        const accounts = tx.objectStore('accountStore');
        const request = accounts.get(account.userId) as IDBRequest<AccountRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          accounts.put({ userId: account.userId, deviceId: row?.deviceId ?? account.deviceId, pts: row?.pts ?? 0, serverOffset: offsetMs } satisfies AccountRow);
        };
        return () => undefined;
      });
    },
    async loadSyncedIds() {
      const rows = await read('convState', (s) => s.getAll() as IDBRequest<ConvStateRow[]>);
      return new Map(rows.filter((r) => r.syncedId > 0).sort((a, b) => a.convId - b.convId).slice(0, MAX_DAL_CONVS).map((r) => [r.convId, r.syncedId]));
    },
    async saveReceipts(rows) {
      await writeTx(['convReceipts', 'convs', 'messages'], (tx) => {
        const scope = scopeOf(tx);
        const convs = tx.objectStore('convs');
        for (const r of rows) putReceipt(scope, r, () => { if (r.userId === account.userId) recountConv(convs, scope, r.convId, () => undefined); });
        return () => undefined;
      });
    },
    loadReceipts() {
      return read('convReceipts', (s) => s.getAll() as IDBRequest<ConvReceiptRow[]>);
    },
    async clearCacheKeepUnsent() {
      await writeTx(['messages', 'messageReacts', 'convs', 'convState', 'convReceipts'], (tx) => {
        for (const name of ['messageReacts', 'convs', 'convState', 'convReceipts']) tx.objectStore(name).clear();
        // F9: every sent row goes (they are the ones in byServer); my unsent rows, meta, members, conversations and the
        // account row stay.
        const sent = tx.objectStore('messages').index('byServer').openCursor();
        sent.onsuccess = () => {
          const cursor = sent.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
        return () => { current = { ...current, convs: new Map() }; };
      });
    },
    async writeBatch(ops) {
      const resolved = resolveOps(ops);
      if (!resolved) throw new Error('An attachment source is not known');
      await Promise.all(resolved.map((op) => writeQueue.push(op)));
    },
    async loadUnsent() {
      await writeQueue.flush().catch(() => undefined);
      return serialize(() => readUnsent(db, keyRange, sources, account));
    },
    maxClientMsgId(device) {
      return serialize(() => readMaxClientMsgId(db, keyRange, account, device));
    },
    close() { db.close(); },
    onClosed(cb) {
      closedListeners.add(cb);
      return () => { closedListeners.delete(cb); };
    },
  };
}
