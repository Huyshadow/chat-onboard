import type { Logger } from '@platform/logger';
import type { ChatHistory, HistoryPage } from '@chat/application/history';
import type { AppendBatch, AppendResult, ChatPersistence, PersistenceSnapshot, SaveResult } from '@chat/application/persistence';
import type { ReactionStorage } from '@chat/application/reaction-storage';
import type { MessageFrame, StoredMessage } from '@shared/domain/chat-domain';
import { CHAT_PAGE, MAX_DAL_CONVS, RECENT_REQUESTS } from '@shared/limits';
import type { BlobSourceRegistry } from './blob-source-registry';
import {
  CHAT_DB_VERSION,
  committed,
  done,
  upgradeChatDb,
  type ConversationRow,
  type ConvRow,
  type MessageRow,
  type MetaRow,
  type OutboxRow,
  type ReactRow,
} from './indexeddb-schema';

export interface IndexedDbStoreDeps {
  idb: IDBFactory;
  keyRange: typeof IDBKeyRange;
  dbName: string;
  sources: BlobSourceRegistry;
  log: Logger;
  /** True: bump `meta.writerEpoch` on open and abort any append or save once a newer holder has bumped it again. */
  fenced?: boolean;
}

type WriteOutcome = 'ok' | 'fenced' | 'failed' | 'quota';

/** The browser refuses a write it has no room for either at once (the put throws) or when the transaction aborts. */
const isQuota = (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError';

export type IndexedDbStore = ChatPersistence & ChatHistory & ReactionStorage & {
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
  convs: new Map([...value.convs].map(([id, state]) => [id, { ...state, above: new Set(state.above) }])),
  outbox: new Map([...value.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
  ids: { last: value.ids.last, recent: new Map(value.ids.recent) },
});

/** Puts a conv row without losing the event cursor of the row it replaces. */
function putConvRow(convs: IDBObjectStore, row: ConvRow): void {
  const existing = convs.get(row.convId) as IDBRequest<ConvRow | undefined>;
  existing.onsuccess = () => {
    const eventCursor = existing.result?.eventCursor;
    convs.put(eventCursor ? { ...row, eventCursor } : row);
  };
}

function requireRevision(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid revision');
}

async function readAll(db: IDBDatabase, sources: BlobSourceRegistry): Promise<PersistenceSnapshot> {
  const tx = db.transaction(['convs', 'outbox', 'meta'], 'readonly');
  const [convs, outbox, meta] = await Promise.all([
    done(tx.objectStore('convs').getAll() as IDBRequest<ConvRow[]>),
    done(tx.objectStore('outbox').getAll() as IDBRequest<OutboxRow[]>),
    done(tx.objectStore('meta').getAll() as IDBRequest<MetaRow[]>),
  ]);
  const lastClientId = meta.find((row) => row.k === 'lastClientId');
  const recentRequests = meta.find((row) => row.k === 'recentRequests');
  return {
    convs: new Map(convs.map(({ convId, cursor, lastSeq, readSeq }) => [convId, { cursor, lastSeq, readSeq, above: new Set<number>() }])),
    outbox: new Map(
      outbox
        .sort((a, b) => a.position - b.position)
        .map((row) => [row.clientMsgId, {
          clientMsgId: row.clientMsgId,
          convId: row.convId,
          body: row.body,
          ts: row.ts,
          state: row.state,
          ...(row.attachment && { attachment: { source: sources.register(row.attachment.blob), name: row.attachment.name, size: row.attachment.size, mime: row.attachment.mime, ...(row.attachment.sha256 && { sha256: row.attachment.sha256 }), ...(row.attachment.mediaId && { mediaId: row.attachment.mediaId }) } }),
        }]),
    ),
    ids: { last: lastClientId?.k === 'lastClientId' ? lastClientId.v : 0, recent: new Map(recentRequests?.k === 'recentRequests' ? recentRequests.v : []) },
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
    current = await readAll(db, sources);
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

  async function appendPage(captured: AppendBatch): Promise<WriteOutcome> {
    let tx: IDBTransaction | undefined;
    let finished: Promise<void> | undefined;
    let wasFenced = () => false;
    try {
      tx = db.transaction(fenced ? ['messages', 'convs', 'meta'] : ['messages', 'convs'], 'readwrite', { durability: 'strict' });
      finished = committed(tx);
      wasFenced = guardEpoch(tx);
      const messages = tx.objectStore('messages');
      for (const message of captured.messages) {
        const request = messages.add(message);
        // A duplicate [convId, seq] is the first-write-wins case, not a failure: keep the transaction alive.
        request.onerror = (event) => {
          if (request.error?.name !== 'ConstraintError') return;
          event.preventDefault();
          event.stopPropagation();
        };
      }
      putConvRow(tx.objectStore('convs'), { convId: captured.convId, ...captured.proposed });
      await finished;
      return 'ok';
    } catch {
      try { tx?.abort(); } catch { /* already finished */ }
      finished?.catch(() => undefined);
      return wasFenced() ? 'fenced' : 'failed';
    }
  }

  /** Resolves every attachment before any transaction opens: nothing but IDB requests may be awaited inside one. */
  function toRows(captured: PersistenceSnapshot): { convs: ConvRow[]; outbox: OutboxRow[]; recent: [string, string][] } | undefined {
    const outbox: OutboxRow[] = [];
    for (const entry of captured.outbox.values()) {
      const { attachment, ...rest } = entry;
      const row: OutboxRow = { ...rest, position: outbox.length };
      if (attachment) {
        const blob = sources.resolve(attachment.source);
        if (!blob) {
          log.error('chat.source_missing', { clientMsgId: entry.clientMsgId });
          return undefined;
        }
        row.attachment = { blob, name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) };
      }
      outbox.push(row);
    }
    return {
      convs: [...captured.convs].slice(0, MAX_DAL_CONVS).map(([convId, c]) => ({ convId, cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq })),
      outbox,
      recent: [...captured.ids.recent].slice(-RECENT_REQUESTS),
    };
  }

  async function savePage(rows: { convs: ConvRow[]; outbox: OutboxRow[]; recent: [string, string][] }, last: number): Promise<WriteOutcome> {
    let tx: IDBTransaction | undefined;
    let finished: Promise<void> | undefined;
    let wasFenced = () => false;
    try {
      tx = db.transaction(['convs', 'outbox', 'meta'], 'readwrite', { durability: 'strict' });
      finished = committed(tx);
      wasFenced = guardEpoch(tx);
      const convs = tx.objectStore('convs');
      for (const row of rows.convs) putConvRow(convs, row);
      const outbox = tx.objectStore('outbox');
      outbox.clear();
      for (const row of rows.outbox) outbox.put(row);
      const meta = tx.objectStore('meta');
      meta.put({ k: 'lastClientId', v: last } satisfies MetaRow);
      meta.put({ k: 'recentRequests', v: rows.recent } satisfies MetaRow);
      await finished;
      return 'ok';
    } catch (err) {
      try { tx?.abort(); } catch { /* already finished */ }
      finished?.catch(() => undefined);
      return wasFenced() ? 'fenced' : isQuota(err) || isQuota(tx?.error) ? 'quota' : 'failed';
    }
  }

  /** A serialized, fenced write; `work` queues its requests and returns a reader for the result once committed. */
  function writeTx<T>(stores: string[], work: (tx: IDBTransaction) => () => T): Promise<T> {
    return serialize(async () => {
      const tx = db.transaction(fenced ? [...stores, 'meta'] : stores, 'readwrite', { durability: 'strict' });
      const finished = committed(tx);
      const wasFenced = guardEpoch(tx);
      const result = work(tx);
      try {
        await finished;
      } catch (error) {
        if (wasFenced()) log.warn('chat.writer_fenced', { epoch });
        throw error;
      }
      return result();
    });
  }

  function read<T>(store: string, request: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return done(request(db.transaction(store, 'readonly').objectStore(store)));
  }

  function readPage(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage> {
    const empty: HistoryPage = { messages: [], hasMore: false };
    const limit = Math.min(req.limit, CHAT_PAGE);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['convs', 'messages'], 'readonly');
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
      const convRequest = tx.objectStore('convs').get(convId) as IDBRequest<ConvRow | undefined>;
      convRequest.onsuccess = () => {
        const conv = convRequest.result;
        if (!conv) { resolve(empty); return; }
        const top = Math.min(conv.cursor, (req.beforeSeq ?? Number.POSITIVE_INFINITY) - 1);
        if (top < 1 || limit < 1) { resolve(empty); return; }
        const rows: StoredMessage[] = [];
        const cursorRequest = tx.objectStore('messages').openCursor(keyRange.bound([convId, 1], [convId, top]), 'prev');
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor && rows.length < limit + 1) {
            rows.push(cursor.value as StoredMessage);
            cursor.continue();
            return;
          }
          resolve({ messages: rows.slice(0, limit).reverse(), hasMore: rows.length > limit });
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
        const rows = toRows(captured);
        if (!rows) return { ok: false };
        const outcome = await savePage(rows, captured.ids.last);
        if (outcome !== 'ok') {
          if (outcome === 'fenced') log.warn('chat.writer_fenced', { epoch });
          else log.error('chat.state_save_failed', { code: outcome === 'quota' ? 'E_QUOTA' : 'E_IDB' });
          return outcome === 'quota' ? { ok: false, quota: true } : { ok: false };
        }
        // Only a committed save changes what load() returns.
        current = {
          convs: new Map([...captured.convs].slice(0, MAX_DAL_CONVS)),
          outbox: captured.outbox,
          ids: { last: captured.ids.last, recent: new Map(rows.recent) },
        };
        return { ok: true };
      });
    },
    async flush() { await writes; },
    readHistory: readPage,
    async frame(convId, seq): Promise<MessageFrame | null> {
      const row = await read('messages', (s) => s.get([convId, seq]) as IDBRequest<MessageRow | undefined>);
      return row ? { frameId: row.frameId ?? null, frameRev: row.frameRev ?? 0 } : null;
    },
    async setFrame(convId, seq, frameId, frameRev) {
      requireRevision(frameRev);
      return writeTx(['messages'], (tx) => {
        let applied = false;
        const messages = tx.objectStore('messages');
        const request = messages.get([convId, seq]) as IDBRequest<MessageRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          if (!row || frameRev <= (row.frameRev ?? 0)) return;
          messages.put({ ...row, frameId, frameRev } satisfies MessageRow);
          applied = true;
        };
        return () => applied;
      });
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
    async applyFrames(convId, frames, eventSeq) {
      requireRevision(eventSeq);
      for (const f of frames) requireRevision(f.frameRev);
      return writeTx(['messages', 'convs'], (tx) => {
        const messages = tx.objectStore('messages');
        for (const f of frames) {
          const request = messages.get([convId, f.seq]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (row && f.frameRev > (row.frameRev ?? 0)) messages.put({ ...row, frameId: f.frameId, frameRev: f.frameRev } satisfies MessageRow);
          };
        }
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
    close() { db.close(); },
    onClosed(cb) {
      closedListeners.add(cb);
      return () => { closedListeners.delete(cb); };
    },
  };
}
