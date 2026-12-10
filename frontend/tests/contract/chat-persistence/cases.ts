// Framework-free conformance cases: they run under Vitest (SQLite and fake-indexeddb) and in a real browser page.
// Where SQLite and IndexedDB disagree, SQLite is correct and the case or the adapter is wrong, never the DAL.
import type { ConvState, LogRow, StoredMessage, UnsentRow } from '@shared/domain/chat-domain';
import type { ChatHistory, HistoryPage } from '@chat/application/sync/history';
import type { SyncStorage } from '@chat/application/sync/sync-storage';
import type { ReactionCache } from '@chat/application/reactions/reaction-cache';
import { createPersistenceCoordinator, type AppendBatch, type ChatPersistence, type OutboxEntry, type PersistenceSnapshot, type UnsentStorage } from '@chat/application/engine/persistence';

export type Store = ChatPersistence & ChatHistory & SyncStorage & UnsentStorage;

/** Both stores (SQLite behind the DAL, IndexedDB) also keep the device's reaction cache; the react log cases use its log methods. */
const reactions = (s: Store): Pick<ReactionCache, 'applyReactLog' | 'reactLastSeq'> => s as unknown as ReactionCache;

export interface Check {
  equal(actual: unknown, expected: unknown, label: string): void;
  ok(value: unknown, label: string): void;
}

export interface Backend {
  name: string;
  /** Fresh, empty data. */
  open(): Promise<Store>;
  /** Closes the current store and opens the same data again. */
  reopen(): Promise<Store>;
  /** Every stored message of one conversation, whatever the cursor says. */
  stored(convId: number): Promise<{ serverId: number; body: string }[]>;
  /** This store's device: my rows are keyed (bob, device, client_msg_id). */
  device: string;
  /** Every `messages` row of one conversation, sent and unsent, in list order (server_id NULLS LAST, client_msg_id). */
  rows(convId: number): Promise<{ serverId: number | null; clientMsgId: string; status: string }[]>;
  /** The stored unread count of one conversation (G6), as the chat list reads it; 0 without a row. */
  unread(convId: number): Promise<number>;
  /** One message's stored reactions: `rev` is its reaction_rev (0 when none), `rows` every member's count per react, ordered by user and key. null: the message is not stored. */
  reacts(convId: number, serverId: number): Promise<{ rev: number; rows: { userId: string; reactKey: string; count: number }[] } | null>;
  /** The next append, save or applyUpdates fails inside the backend. */
  breakNextWrite(): void;
  attachment(): { source: string; name: string; size: number; mime: string };
  /** Both sources resolve to the same bytes. */
  sameAttachment(a: string, b: string): Promise<boolean>;
  dispose(): Promise<void>;
}

export interface Case {
  name: string;
  run(backend: Backend, check: Check): Promise<void>;
}

export function msg(convId: number, seq: number, body = `m${seq}`): StoredMessage {
  return { convId, serverId: seq, serverMsgId: `s-${convId}-${seq}`, sender: 'alice', body, ts: 1_700_000_000_000 + seq };
}

export function batch(convId: number, messages: StoredMessage[], cursor: number, id = 1): AppendBatch {
  return {
    batchId: id,
    generation: 1,
    observedConversationRevision: id,
    convId,
    messages,
    proposed: { cursor, lastSeq: Math.max(...messages.map((m) => m.serverId)), readSeq: 0 },
  };
}

export function seqs(page: HistoryPage): number[] {
  return page.messages.map((m) => m.serverId);
}

export function plain(s: PersistenceSnapshot): {
  convs: [number, { cursor: number; lastSeq: number; readSeq: number }][];
  outbox: OutboxEntry[];
  last: number;
  recent: [string, string][];
} {
  return {
    convs: [...s.convs]
      .sort(([a], [b]) => a - b)
      .map(([id, c]) => [id, { cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq }]),
    outbox: [...s.outbox.values()],
    last: s.ids.last,
    recent: [...s.ids.recent],
  };
}

/** A valid v4 UUID whose last group is the zero-padded index, for request keys. */
export const key = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** An outbox entry in conversation 1 with a pending body of 'p'; override only what a case cares about. */
export function entry(clientMsgId: string, partial: Partial<OutboxEntry> = {}): OutboxEntry {
  return { clientMsgId, convId: 1, body: 'p', ts: 1, state: 'pending', ...partial };
}

/** Builds a snapshot from plain values. Outbox order is the array order; the default ids are empty. */
export function snapshot(
  convs: Record<number, { cursor: number; lastSeq: number; readSeq: number }>,
  outbox: OutboxEntry[],
  ids: PersistenceSnapshot['ids'] = { last: 0, recent: new Map() },
): PersistenceSnapshot {
  return {
    convs: new Map(Object.entries(convs).map(([id, c]): [number, ConvState] => [Number(id), { ...c }])),
    outbox: new Map(outbox.map((e) => [e.clientMsgId, e])),
    ids,
  };
}

/** One of my unsent rows in conversation 1 with a body of 'p'; override only what a case cares about. */
export function unsent(clientMsgId: string, partial: Partial<UnsentRow> = {}): UnsentRow {
  return { clientMsgId, convId: 1, body: 'p', ts: 1, status: 'pending', attempts: 0, ...partial };
}

/** My own message from this device as the server echoes it (ACK, push or getDifference). */
export function mine(device: string, clientMsgId: string, convId: number, seq: number, body = 'p'): StoredMessage {
  return { convId, serverId: seq, serverMsgId: `s-${convId}-${seq}`, sender: 'bob', senderDeviceId: device, clientMsgId, body, ts: 1_700_000_000_000 + seq };
}

/** Fields both backends store for a sent message (SQLite does not return serverMsgId). */
const view = (p: HistoryPage) => p.messages.map(({ convId, serverId, sender, body, ts }) => ({ convId, seq: serverId, sender, body, ts }));

export const CASES: Case[] = [
  {
    name: 'C1 empty load',
    async run(backend, check) {
      const s = await backend.open();
      check.equal(plain(await s.load()), { convs: [], outbox: [], last: 0, recent: [] }, 'fresh snapshot is empty');
      check.equal(await s.readHistory(1, { limit: 50 }), { messages: [], hasMore: false }, 'fresh history is empty');
    },
  },
  {
    name: 'C2 append echoes identity',
    async run(backend, check) {
      const s = await backend.open();
      const result = await s.append({ ...batch(1, [msg(1, 1)], 1, 7), generation: 3 });
      check.equal(
        result,
        { batchId: 7, generation: 3, observedConversationRevision: 7, ok: true, committed: { cursor: 1, lastSeq: 1, readSeq: 0 } },
        'result carries the batch identity and the committed meta',
      );
    },
  },
  {
    name: 'C3 pages arrive out of order',
    async run(backend, check) {
      const s = await backend.open();
      await s.append(batch(1, [msg(1, 4), msg(1, 5), msg(1, 6)], 0, 1));
      const early = batch(1, [msg(1, 1, 'Xin chào 👋'), msg(1, 2, 'tiếng Việt có dấu'), msg(1, 3)], 6, 2);
      await s.append({ ...early, proposed: { cursor: 6, lastSeq: 6, readSeq: 0 } });
      const page = await s.readHistory(1, { limit: 50 });
      check.equal(seqs(page), [1, 2, 3, 4, 5, 6], 'history is ascending by seq');
      check.equal(view(page)[0]?.body, 'Xin chào 👋', 'emoji body round-trips');
      check.equal(view(page)[1]?.body, 'tiếng Việt có dấu', 'diacritics round-trip');
    },
  },
  {
    name: 'C4 numeric seq order',
    async run(backend, check) {
      const s = await backend.open();
      await s.append(batch(1, [msg(1, 2), msg(1, 10), msg(1, 100)], 100));
      check.equal(seqs(await s.readHistory(1, { limit: 50 })), [2, 10, 100], 'seq sorts as a number, not as text');
    },
  },
  {
    name: 'C5 first write wins',
    async run(backend, check) {
      const s = await backend.open();
      await s.append(batch(1, [msg(1, 1, 'a')], 1, 1));
      const again = await s.append(batch(1, [msg(1, 1, 'b')], 1, 2));
      check.equal(again.ok, true, 'a duplicate message is not a failure');
      const page = await s.readHistory(1, { limit: 50 });
      check.equal(view(page).map((m) => m.body), ['a'], 'the first body is kept and there is one message');
    },
  },
  {
    name: 'C6 cursor hides the gap',
    async run(backend, check) {
      const s = await backend.open();
      await s.append({ ...batch(1, [msg(1, 1), msg(1, 2), msg(1, 4)], 2, 1), proposed: { cursor: 2, lastSeq: 4, readSeq: 0 } });
      check.equal(seqs(await s.readHistory(1, { limit: 50 })), [1, 2], 'a message above the cursor stays hidden');
      await s.append({ ...batch(1, [msg(1, 3)], 4, 2), proposed: { cursor: 4, lastSeq: 4, readSeq: 0 } });
      check.equal(seqs(await s.readHistory(1, { limit: 50 })), [1, 2, 3, 4], 'filling the gap shows every message');
    },
  },
  {
    name: 'C7 history paging',
    async run(backend, check) {
      const s = await backend.open();
      await s.append(batch(1, [1, 2, 3, 4, 5, 6, 7].map((n) => msg(1, n)), 7));
      const newest = await s.readHistory(1, { limit: 3 });
      check.equal(seqs(newest), [5, 6, 7], 'the newest page is ascending');
      check.equal(newest.hasMore, true, 'older messages remain');
      const middle = await s.readHistory(1, { beforeSeq: 5, limit: 3 });
      check.equal(seqs(middle), [2, 3, 4], 'the page before seq 5');
      check.equal(middle.hasMore, true, 'seq 1 remains');
      const oldest = await s.readHistory(1, { beforeSeq: 2, limit: 3 });
      check.equal(seqs(oldest), [1], 'the oldest page is short');
      check.equal(oldest.hasMore, false, 'nothing older than seq 1');
      const none = await s.readHistory(1, { beforeSeq: 1, limit: 3 });
      check.equal(none, { messages: [], hasMore: false }, 'nothing exists before seq 1');
      check.equal(await s.readHistory(99, { limit: 3 }), { messages: [], hasMore: false }, 'an unknown conversation is empty');
    },
  },
  {
    name: 'C8 save round-trip',
    async run(backend, check) {
      const s = await backend.open();
      const saved = snapshot(
        { 1: { cursor: 3, lastSeq: 5, readSeq: 2 }, 2: { cursor: 0, lastSeq: 0, readSeq: 0 } },
        [
          entry('101', { state: 'pending', convId: 1, body: 'p', ts: 1 }),
          entry('102', { state: 'failed', convId: 2, body: 'f', ts: 2 }),
          entry('103', { state: 'uploading', convId: 1, body: 'u', ts: 3 }),
        ],
        { last: 42, recent: new Map([[key(1), '101'], [key(2), '102']]) },
      );
      check.equal(await s.save(saved), { ok: true }, 'save reports success');
      // Schema v8: the last id is the highest one this device used (its rows); request keys live only in memory.
      check.equal(plain(await (await backend.reopen()).load()), { ...plain(saved), last: 103, recent: [] }, 'convs and the unsent rows in id order survive a reopen; last is the highest id');
    },
  },
  {
    name: 'C9 save replaces outbox, keeps convs',
    async run(backend, check) {
      const s = await backend.open();
      const meta = { cursor: 1, lastSeq: 1, readSeq: 0 };
      await s.save(snapshot({ 1: meta, 2: meta }, [entry('201'), entry('202')]));
      await s.save(snapshot({ 2: { ...meta, cursor: 9 } }, [entry('202')]));
      const after = plain(await (await backend.reopen()).load());
      check.equal(after.outbox.map((e) => e.clientMsgId), ['202'], 'the outbox is replaced, not merged');
      check.equal(after.convs.map(([id]) => id), [1, 2], 'a save never deletes a conversation');
      check.equal(after.convs.find(([id]) => id === 2)?.[1].cursor, 9, 'a saved conversation is updated');
    },
  },
  {
    name: 'C11 flush makes writes durable',
    async run(backend, check) {
      const s = await backend.open();
      void s.append(batch(1, [msg(1, 1), msg(1, 2)], 2));
      void s.save(snapshot({ 1: { cursor: 2, lastSeq: 2, readSeq: 0 } }, [entry('301')]));
      await s.flush();
      const again = await backend.reopen();
      check.equal(seqs(await again.readHistory(1, { limit: 50 })), [1, 2], 'the append is durable once flush resolves');
      check.equal([...(await again.load()).outbox.keys()], ['301'], 'the save is durable once flush resolves');
    },
  },
  {
    name: 'C12 writes are serialized',
    async run(backend, check) {
      const s = await backend.open();
      const a = s.append(batch(1, [1, 2, 3, 4, 5].map((n) => msg(1, n)), 5));
      const b = s.save(snapshot({ 1: { cursor: 7, lastSeq: 7, readSeq: 0 } }, []));
      await Promise.all([a, b]);
      const again = await backend.reopen();
      check.equal(plain(await again.load()).convs[0]?.[1].cursor, 7, 'the save issued after the append is applied after it and wins');
      check.equal(seqs(await again.readHistory(1, { limit: 50 })), [1, 2, 3, 4, 5], 'every appended message is present');
    },
  },
  {
    name: 'C13 refused write reports and recovers',
    async run(backend, check) {
      const s = await backend.open();
      backend.breakNextWrite();
      const refused = await s.append(batch(1, [msg(1, 1)], 1));
      check.equal(refused, { batchId: 1, generation: 1, observedConversationRevision: 1, ok: false }, 'a refused append echoes the batch identity');
      check.ok(!('committed' in refused), 'a refused append reports no committed meta');
      check.equal(await s.readHistory(1, { limit: 50 }), { messages: [], hasMore: false }, 'a refused append stores nothing');
      check.equal((await s.append(batch(1, [msg(1, 1)], 1, 2))).ok, true, 'the same message is accepted once the backend recovers');
      const saved = snapshot({ 1: { cursor: 1, lastSeq: 1, readSeq: 0 } }, [entry('601')]);
      backend.breakNextWrite();
      check.equal(await s.save(saved), { ok: false }, 'a refused save reports failure');
      check.equal(await s.save(saved), { ok: true }, 'the same save succeeds once the backend recovers');
      const again = await backend.reopen();
      check.equal(seqs(await again.readHistory(1, { limit: 50 })), [1], 'the retried append stored the message once');
      const loaded = plain(await again.load());
      check.equal(loaded.outbox.map((e) => e.clientMsgId), ['601'], 'the retried save wrote its outbox entry');
      check.equal(loaded.convs, [[1, { cursor: 1, lastSeq: 1, readSeq: 0 }]], 'the retried save wrote its conversation state');
    },
  },
  {
    name: 'C14 outbox attachment round-trip',
    async run(backend, check) {
      const s = await backend.open();
      const att = backend.attachment();
      const saved = { ...att, sha256: 'a'.repeat(64) };
      check.equal(await s.save(snapshot({}, [entry('501', { state: 'uploading', attachment: saved })])), { ok: true }, 'save with an attachment succeeds');
      const loaded = (await (await backend.reopen()).load()).outbox.get('501')?.attachment;
      check.ok(loaded, 'the attachment survives a reopen');
      if (!loaded) return;
      check.equal({ name: loaded.name, size: loaded.size, mime: loaded.mime, sha256: loaded.sha256 }, { name: saved.name, size: saved.size, mime: saved.mime, sha256: saved.sha256 }, 'attachment metadata survives a reopen');
      check.equal(await backend.sameAttachment(att.source, loaded.source), true, 'the loaded source resolves to the saved bytes');
    },
  },
  {
    name: 'C15 applyUpdates pages and the coordinator end to end',
    async run(backend, check) {
      const store = await backend.open();
      const state = await store.load();
      const coordinator = createPersistenceCoordinator({ persistence: store, capture: () => state });
      // Received rows go in through applyUpdates, one transaction per page; the coordinator saves the outbox and view.
      for (let from = 1; from <= 450; from += 150) {
        const messages = Array.from({ length: 150 }, (_, i) => msg(1, from + i));
        await store.applyUpdates({ messages, syncedIds: new Map([[1, from + 149]]), pts: from + 149 });
      }
      state.convs.set(1, { cursor: 450, lastSeq: 450, readSeq: 0 });
      check.equal(await coordinator.saveState(), true, 'the coordinator saves the state');
      check.equal(await coordinator.flush(), true, 'the coordinator flushes');
      const again = await backend.reopen();
      check.equal((await again.load()).convs.get(1)?.cursor, 450, 'the cursor reached the last message');
      const page = await again.readHistory(1, { limit: 200 });
      check.equal(page.messages.length, 200, 'the newest page is full');
      check.equal(seqs(page).at(-1), 450, 'the newest page ends at the last message');
      check.equal(page.hasMore, true, 'older messages remain');
      const stored: number[] = [];
      let older: HistoryPage = page;
      for (let guard = 0; guard < 10; guard++) {
        stored.unshift(...seqs(older));
        if (!older.hasMore) break;
        older = await again.readHistory(1, { beforeSeq: seqs(older)[0], limit: 200 });
      }
      check.equal(stored, Array.from({ length: 450 }, (_, i) => i + 1), 'all 450 messages are stored, contiguous and in order');
    },
  },
  {
    name: 'C16 save with an unknown attachment source fails and writes nothing',
    async run(backend, check) {
      const s = await backend.open();
      const meta = { 1: { cursor: 0, lastSeq: 0, readSeq: 0 } };
      check.equal(await s.save(snapshot(meta, [entry('401')])), { ok: true }, 'a save without attachments succeeds');
      const unknown = { source: 'not-registered', name: 'x', size: 1, mime: 'text/plain' };
      check.equal(await s.save(snapshot(meta, [entry('402', { attachment: unknown })])), { ok: false }, 'an unregistered attachment source is refused');
      const after = await (await backend.reopen()).load();
      check.equal([...after.outbox.keys()], ['401'], 'the refused save wrote nothing');
    },
  },
  {
    name: 'C17 applyUpdates writes msgs, synced_id and pts, and survives a reopen',
    async run(backend, check) {
      const s = await backend.open();
      check.equal(await s.loadPts(), 0, 'a new store is at pts 0');
      check.equal(await s.loadServerOffset(), 0, 'a new store has no server offset');
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(2, 1)], syncedIds: new Map([[1, 2], [2, 1]]), pts: 7 });
      const again = await backend.reopen();
      check.equal(await again.loadPts(), 7, 'pts is committed');
      check.equal([...(await again.loadSyncedIds())].sort(([a], [b]) => a - b), [[1, 2], [2, 1]], 'synced_id is committed per conversation');
      check.equal((await backend.stored(1)).map((m) => m.serverId), [1, 2], 'the messages of conversation 1 are stored');
      check.equal((await backend.stored(2)).map((m) => m.serverId), [1], 'the messages of conversation 2 are stored');
    },
  },
  {
    name: 'C18 applyUpdates never lowers pts or synced_id, and keeps the first copy of a message',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1, 'first')], syncedIds: new Map([[1, 5]]), pts: 10 });
      await s.applyUpdates({ messages: [msg(1, 1, 'second')], syncedIds: new Map([[1, 2]]), pts: 4 });
      check.equal(await s.loadPts(), 10, 'pts stays at the higher value');
      check.equal([...(await s.loadSyncedIds())], [[1, 5]], 'synced_id stays at the higher value');
      check.equal((await backend.stored(1)).map((m) => m.body), ['first'], 'the first body is kept');
    },
  },
  {
    name: 'C19 a refused applyUpdates changes none of messages, synced_id and pts',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 3 });
      backend.breakNextWrite();
      let refused = false;
      try {
        await s.applyUpdates({ messages: [msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 9 });
      } catch {
        refused = true;
      }
      check.ok(refused, 'a refused applyUpdates rejects, so the caller keeps pts and retries');
      const again = await backend.reopen();
      check.equal(await again.loadPts(), 3, 'pts is unchanged');
      check.equal([...(await again.loadSyncedIds())], [[1, 1]], 'synced_id is unchanged');
      check.equal((await backend.stored(1)).map((m) => m.serverId), [1], 'no message of the refused page is stored');
      await again.applyUpdates({ messages: [msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 9 });
      check.equal(await again.loadPts(), 9, 'the same page applies once the backend recovers');
    },
  },
  {
    name: 'C20 server offset is saved next to pts and survives applyUpdates',
    async run(backend, check) {
      const s = await backend.open();
      await s.saveServerOffset(-1250);
      await s.applyUpdates({ messages: [], syncedIds: new Map(), pts: 5 });
      const again = await backend.reopen();
      check.equal(await again.loadServerOffset(), -1250, 'the offset is kept');
      check.equal(await again.loadPts(), 5, 'pts is kept beside it');
    },
  },
  {
    name: 'C21 receipts only go up',
    async run(backend, check) {
      const s = await backend.open();
      await s.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 5, readId: 3, readAt: 100 }]);
      await s.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 4, readId: 2, readAt: null }]);
      check.equal(await (await backend.reopen()).loadReceipts(), [{ convId: 1, userId: 'bob', deliveredId: 5, readId: 3, readAt: 100 }], 'delivered and read keep the higher value and the real read_at');
    },
  },
  {
    name: 'C23 a snapshot page may lower pts, a normal page may not, and synced_id stays monotonic',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [], syncedIds: new Map([[1, 9]]), pts: 12 });
      await s.applyUpdates({ messages: [], syncedIds: new Map(), pts: 3 });
      check.equal(await s.loadPts(), 12, 'a normal page with a lower pts leaves pts where it is');
      await s.applyUpdates({ messages: [], syncedIds: new Map([[1, 4]]), pts: 5, snapshot: true });
      check.equal(await s.loadPts(), 5, 'a snapshot writes pts exactly as given');
      check.equal([...(await s.loadSyncedIds())], [[1, 9]], 'a snapshot does not lower synced_id');
      check.equal(await (await backend.reopen()).loadPts(), 5, 'the lowered pts is durable');
    },
  },
  {
    name: 'C24 a null read_at never replaces a real one, even when read_id rises',
    async run(backend, check) {
      const s = await backend.open();
      await s.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 1, readId: 1, readAt: 100 }]);
      await s.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 2, readId: 4, readAt: null }]);
      check.equal(await (await backend.reopen()).loadReceipts(), [{ convId: 1, userId: 'bob', deliveredId: 4, readId: 4, readAt: 100 }], 'read_id rose (a read implies delivered), the real read_at stays');
    },
  },
  {
    name: 'C25 applyUpdates raises the view head and my read id in its transaction, and never lowers them (G6)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(1, 4)], syncedIds: new Map([[1, 2]]), pts: 3, readIds: new Map([[1, 1]]) });
      const view = async (store: Store) => (await store.load()).convs.get(1);
      check.equal(await view(await backend.reopen()), { cursor: 4, lastSeq: 4, readSeq: 1 }, 'the head is the highest stored row (a gap row is drawn), read is mine; unread = 4 - 1');
      const again = await backend.reopen();
      await again.applyUpdates({ messages: [msg(1, 3)], syncedIds: new Map([[1, 4]]), pts: 4, readIds: new Map([[1, 0]]) });
      // A save captured before that page must not undo it.
      await again.save(snapshot({ 1: { cursor: 2, lastSeq: 2, readSeq: 0 } }, []));
      check.equal(await view(await backend.reopen()), { cursor: 4, lastSeq: 4, readSeq: 1 }, 'neither a lower page nor an older save lowers the view');
      const third = await backend.reopen();
      backend.breakNextWrite();
      let refused = false;
      try {
        await third.applyUpdates({ messages: [msg(1, 9)], syncedIds: new Map([[1, 9]]), pts: 9, readIds: new Map([[1, 9]]) });
      } catch {
        refused = true;
      }
      check.ok(refused, 'the broken write is refused');
      check.equal(await view(await backend.reopen()), { cursor: 4, lastSeq: 4, readSeq: 1 }, 'a refused page leaves the view as it was');
    },
  },
  {
    name: 'C26 a recall in applyUpdates blanks the stored body and attachment of its target (G5)',
    async run(backend, check) {
      const s = await backend.open();
      const photo = { ...msg(1, 2, 'look'), attachment: { mediaId: '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f', name: 'a.png', size: 5, mime: 'image/png', sha256: 'a'.repeat(64) } };
      await s.applyUpdates({ messages: [msg(1, 1), photo], syncedIds: new Map([[1, 2]]), pts: 2 });
      await s.applyUpdates({ messages: [], syncedIds: new Map([[1, 3]]), pts: 3, recalls: [{ convId: 1, serverId: 2 }, { convId: 1, serverId: 99 }] });
      const again = await backend.reopen();
      check.equal((await backend.stored(1)).map((m) => m.body), ['m1', ''], 'the target lost its body; a target not stored is skipped');
      const page = await again.readHistory(1, { limit: 50 });
      check.equal(page.messages.map((m) => m.attachment ?? null), [null, null], 'the target lost its attachment');
    },
  },
  {
    name: 'C27 too far clears only changed chats, keeps unsent (D2)',
    async run(backend, check) {
      const s = await backend.open();
      await s.save(snapshot({}, [entry('701', { body: 'unsent' })], { last: 8, recent: new Map() }));
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(1, 3), msg(2, 1), msg(2, 2)], syncedIds: new Map([[1, 3], [2, 2]]), pts: 10 });
      await s.saveHistory(1, [msg(1, 1)], 1);
      await s.saveHistory(2, [msg(2, 1)], 1);
      // Conversation 1's head moved past my synced_id, 2's did not, 3 is new to this device. The snapshot pts is lower.
      await s.applyUpdates({
        messages: [], syncedIds: new Map(), pts: 4, snapshot: true,
        // The heads as the snapshot carries them: with the last message's time (v1/1 review M2).
        heads: [{ convId: 1, lastServerId: 7, readId: 6, lastTs: 1_700_000_000_007 }, { convId: 2, lastServerId: 2, readId: 2, lastTs: 1_700_000_000_002 }, { convId: 3, lastServerId: 5, readId: 0, lastTs: 0 }],
      });
      const again = await backend.reopen();
      check.equal(await backend.stored(1), [], 'the changed chat lost its sent rows');
      check.equal((await backend.stored(2)).map((m) => m.serverId), [1, 2], 'the unchanged chat keeps its rows');
      check.equal(await again.loadHistoryFrom(1), null, 'the changed chat reloads history from the newest page');
      check.equal(await again.loadHistoryFrom(2), 1, 'the unchanged chat keeps history_from');
      check.equal(await again.loadHistoryFrom(3), null, 'a new chat has no history yet');
      check.equal(await again.loadPts(), 4, 'pts is the snapshot pts, even lower');
      check.equal([...(await again.loadSyncedIds())], [[1, 7], [2, 2], [3, 5]], 'synced_id is the head the snapshot names');
      const loaded = plain(await again.load());
      check.equal(loaded.convs, [[1, { cursor: 7, lastSeq: 7, readSeq: 6 }], [2, { cursor: 2, lastSeq: 2, readSeq: 2 }], [3, { cursor: 5, lastSeq: 5, readSeq: 0 }]],
        'every chat of the snapshot is listed with its head and my read id');
      check.equal(loaded.outbox.map((e) => e.clientMsgId), ['701'], 'the unsent row stays');
      check.equal(loaded.last, 701, 'the last client id is the unsent row\'s');
      check.equal((await again.loadReceipts()).filter((r) => r.userId === 'bob'),
        [{ convId: 1, userId: 'bob', deliveredId: 6, readId: 6, readAt: null }, { convId: 2, userId: 'bob', deliveredId: 2, readId: 2, readAt: null }, { convId: 3, userId: 'bob', deliveredId: 0, readId: 0, readAt: null }],
        'my conv_receipts.read_id comes from the snapshot');
    },
  },
  {
    name: 'C28 history saves rows and history_from, never synced_id or pts (G7)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 60)], syncedIds: new Map([[1, 60]]), pts: 9 });
      await s.saveHistory(1, [msg(1, 58), msg(1, 59), msg(1, 60, 'again')], 58);
      const again = await backend.reopen();
      check.equal(await backend.stored(1), [{ serverId: 58, body: 'm58' }, { serverId: 59, body: 'm59' }, { serverId: 60, body: 'm60' }], 'rows are saved, the first copy kept');
      check.equal(await again.loadHistoryFrom(1), 58, 'history_from is the oldest server_id loaded');
      check.equal([...(await again.loadSyncedIds())], [[1, 60]], 'synced_id is not moved');
      check.equal(await again.loadPts(), 9, 'pts is not moved');
      await again.saveHistory(1, [msg(1, 57)], 0);
      check.equal(await again.loadHistoryFrom(1), 0, 'a short page says nothing older is left');
      await again.saveHistory(5, [msg(5, 1), msg(5, 2)], 0);
      check.equal(seqs(await again.readHistory(5, { limit: 50 })), [1, 2], 'a chat first seen through history shows its rows');
      check.equal([...(await again.loadSyncedIds())], [[1, 60]], 'history of a new chat gives it no synced_id');
    },
  },
  {
    name: 'C29 unread is the exact count of the others\' messages above my read id, with a hole (G6)',
    async run(backend, check) {
      const s = await backend.open();
      // 4 is missing. Mine (3) is not counted; read id 1.
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), { ...msg(1, 3), sender: 'bob' }, msg(1, 5)], syncedIds: new Map([[1, 3]]), pts: 4, readIds: new Map([[1, 1]]) });
      check.equal(await backend.unread(1), 2, 'others above read id 1: 2 and 5');
      await s.applyUpdates({ messages: [msg(1, 4)], syncedIds: new Map([[1, 5]]), pts: 5 });
      check.equal(await backend.unread(1), 3, 'the hole filled: 2, 4 and 5');
      await s.save(snapshot({ 1: { cursor: 5, lastSeq: 5, readSeq: 4 } }, []));
      check.equal(await backend.unread(1), 1, 'reading up to 4 leaves 5');
      await s.saveHistory(1, [{ ...msg(1, 6), sender: 'carol' }], 6);
      check.equal(await backend.unread(1), 2, 'a history row above my read id counts too');
    },
  },
  {
    name: 'C30 a recall lowers unread when its target was unread (G5)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(1, 3)], syncedIds: new Map([[1, 3]]), pts: 3, readIds: new Map([[1, 1]]) });
      check.equal(await backend.unread(1), 2, '2 and 3 are unread');
      await s.applyUpdates({ messages: [], syncedIds: new Map([[1, 4]]), pts: 4, recalls: [{ convId: 1, serverId: 2 }] });
      check.equal(await backend.unread(1), 1, 'the recalled 2 is no longer unread');
      await s.applyUpdates({ messages: [], syncedIds: new Map([[1, 5]]), pts: 5, recalls: [{ convId: 1, serverId: 1 }] });
      check.equal(await backend.unread(1), 1, 'recalling a read message changes nothing');
      check.equal(await (await backend.reopen()).loadPts(), 5, 'the recalls were saved');
    },
  },
  {
    name: 'C31 a history row the server already marks recalled is stored recalled and not unread (G5)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 4)], syncedIds: new Map([[1, 4]]), pts: 4 });
      check.equal(await backend.unread(1), 1, '4 is unread');
      // The newest page overlaps the stored 4, which was recalled since; 2 arrives recalled.
      await s.saveHistory(1, [msg(1, 1), { ...msg(1, 2), body: '', recalled: true }, msg(1, 3), { ...msg(1, 4), body: '', recalled: true }], 1);
      check.equal(await backend.unread(1), 2, 'only 1 and 3 are unread');
      check.equal(await backend.stored(1), [{ serverId: 1, body: 'm1' }, { serverId: 2, body: '' }, { serverId: 3, body: 'm3' }, { serverId: 4, body: '' }],
        'the stored 4 lost its body too');
      await (await backend.reopen()).saveHistory(1, [msg(1, 3)], 1);
      check.equal(await backend.unread(1), 2, 'a recount later keeps them out');
    },
  },
  {
    name: 'C22 clearCacheKeepUnsent empties messages, conv_state and conv_receipts and keeps the outbox',
    async run(backend, check) {
      const s = await backend.open();
      await s.save(snapshot({ 1: { cursor: 1, lastSeq: 1, readSeq: 0 } }, [entry('701', { body: 'unsent' })], { last: 8, recent: new Map() }));
      await s.append(batch(1, [msg(1, 1)], 1));
      await s.applyUpdates({ messages: [msg(1, 2), msg(2, 1)], syncedIds: new Map([[1, 2], [2, 1]]), pts: 12 });
      await s.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 2, readId: 1, readAt: 5 }]);
      await s.saveServerOffset(77);
      await s.clearCacheKeepUnsent();
      // Reads that go to the database answer right away; load() is the snapshot taken at open, so it is read after a reopen.
      check.equal([...(await s.loadSyncedIds())], [], 'conv_state is empty');
      check.equal(await s.loadReceipts(), [], 'conv_receipts is empty');
      const again = await backend.reopen();
      check.equal(await backend.stored(1), [], 'conversation 1 history is gone');
      check.equal(await backend.stored(2), [], 'conversation 2 history is gone');
      check.equal([...(await again.loadSyncedIds())], [], 'conv_state stays empty after a reopen');
      check.equal(await again.loadReceipts(), [], 'conv_receipts stays empty after a reopen');
      const loaded = plain(await again.load());
      check.equal(loaded.outbox.map((e) => e.clientMsgId), ['701'], 'the outbox stays');
      check.equal(loaded.last, 701, 'the last client id is the unsent row\'s');
      check.equal(loaded.convs, [], 'no conversation state is left');
      check.equal(await again.loadPts(), 12, 'the account row stays');
      check.equal(await again.loadServerOffset(), 77, 'the server offset stays');
    },
  },
  {
    name: 'C32 an unsent row has no server_id, lists after the sent ones and is not history (G11)',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('1764000000002', { body: 'second' }) }, { op: 'saveUnsent', row: unsent('1764000000001', { body: 'first', ts: 9e12 }) }]);
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 2 });
      check.equal(await backend.rows(1), [
        { serverId: 1, clientMsgId: '~1:1', status: 'sent' },
        { serverId: 2, clientMsgId: '~1:2', status: 'sent' },
        { serverId: null, clientMsgId: '1764000000001', status: 'pending' },
        { serverId: null, clientMsgId: '1764000000002', status: 'pending' },
      ], 'unsent rows have a NULL server_id and sort last, by client_msg_id');
      check.equal(seqs(await s.readHistory(1, { limit: 50 })), [1, 2], 'history lists only sent rows');
      check.equal(await s.loadUnsent(), [unsent('1764000000001', { body: 'first', ts: 9e12 }), unsent('1764000000002', { body: 'second' })], 'loadUnsent gives the rows back');
    },
  },
  {
    name: 'C33 loadUnsent is ordered by client_msg_id as a number and keeps status and attempts',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([
        { op: 'saveUnsent', row: unsent('100', { status: 'uploading' }) },
        { op: 'saveUnsent', row: unsent('9', { convId: 2 }) },
        { op: 'saveUnsent', row: unsent('10', { status: 'failed' }) },
        { op: 'saveUnsent', row: unsent('11') },
        { op: 'setAttempts', clientMsgId: '11', attempts: 3 },
        { op: 'setStatus', clientMsgId: '9', status: 'failed' },
      ]);
      const expected = [unsent('9', { convId: 2, status: 'failed' }), unsent('10', { status: 'failed' }), unsent('11', { attempts: 3 }), unsent('100', { status: 'uploading' })];
      check.equal(await s.loadUnsent(), expected, 'shorter ids first, then by text');
      const again = await backend.reopen();
      check.equal(await again.loadUnsent(), expected, 'the rows survive a reopen');
      await again.writeBatch([{ op: 'saveUnsent', row: unsent('11', { body: 'edited', status: 'failed' }) }, { op: 'deleteUnsent', clientMsgId: '10' }]);
      check.equal(await again.loadUnsent(), [unsent('9', { convId: 2, status: 'failed' }), unsent('11', { body: 'edited', status: 'failed', attempts: 3 }), unsent('100', { status: 'uploading' })],
        'saveUnsent replaces the content and keeps the attempts; deleteUnsent removes an unsent row');
    },
  },
  {
    name: 'C34 applyUpdates turns my pending row sent, no second row',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('1001', { body: 'hi' }) }, { op: 'saveUnsent', row: unsent('1002', { body: 'next' }) }]);
      await s.applyUpdates({ messages: [msg(1, 4), mine(backend.device, '1001', 1, 5, 'hi')], syncedIds: new Map([[1, 5]]), pts: 5 });
      check.equal(await backend.rows(1), [
        { serverId: 4, clientMsgId: '~1:4', status: 'sent' },
        { serverId: 5, clientMsgId: '1001', status: 'sent' },
        { serverId: null, clientMsgId: '1002', status: 'pending' },
      ], 'my row took its server_id; no second row');
      check.equal((await s.loadUnsent()).map((r) => r.clientMsgId), ['1002'], 'only the other row is unsent');
      await s.applyUpdates({ messages: [mine(backend.device, '1001', 1, 5, 'hi')], syncedIds: new Map([[1, 5]]), pts: 6 });
      const again = await backend.reopen();
      check.equal((await backend.rows(1)).length, 3, 'the same message again adds nothing');
      check.equal(view(await again.readHistory(1, { limit: 50 })).map((m) => [m.seq, m.sender, m.body]), [[4, 'alice', 'm4'], [5, 'bob', 'hi']], 'my sent row is history');
      check.equal(await backend.unread(1), 1, 'my own row is not unread');
    },
  },
  {
    name: 'C35 status never goes back from sent and server_id is never cleared',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('1001', { body: 'hi' }) }]);
      await s.applyUpdates({ messages: [mine(backend.device, '1001', 1, 5, 'hi')], syncedIds: new Map([[1, 5]]), pts: 5 });
      await s.writeBatch([
        { op: 'saveUnsent', row: unsent('1001', { body: 'rewritten' }) },
        { op: 'setStatus', clientMsgId: '1001', status: 'failed' },
        { op: 'setAttempts', clientMsgId: '1001', attempts: 4 },
        { op: 'deleteUnsent', clientMsgId: '1001' },
      ]);
      check.equal(await backend.rows(1), [{ serverId: 5, clientMsgId: '1001', status: 'sent' }], 'a sent row ignores every unsent op');
      check.equal(view(await s.readHistory(1, { limit: 50 })).map((m) => m.body), ['hi'], 'and keeps its body');
      // markSent: the ACK came, the save of the row was lost (review focus 4): written as sent, never pending after.
      await s.writeBatch([{ op: 'markSent', message: mine(backend.device, '1002', 1, 6, 'lost save') }, { op: 'saveUnsent', row: unsent('1002', { body: 'late' }) }]);
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('1003') }, { op: 'markSent', message: mine(backend.device, '1003', 1, 7) }, { op: 'markSent', message: mine(backend.device, '1003', 1, 8) }]);
      const again = await backend.reopen();
      check.equal(await backend.rows(1), [
        { serverId: 5, clientMsgId: '1001', status: 'sent' },
        { serverId: 6, clientMsgId: '1002', status: 'sent' },
        { serverId: 7, clientMsgId: '1003', status: 'sent' },
      ], 'markSent writes a lost row as sent; a later saveUnsent or markSent changes nothing');
      check.equal(seqs(await again.readHistory(1, { limit: 50 })), [5, 6, 7], 'markSent rows are listed');
      check.equal(await again.loadUnsent(), [], 'nothing is unsent');
    },
  },
  {
    name: 'C36 clearCacheKeepUnsent keeps pending, failed and uploading rows (F9)',
    async run(backend, check) {
      const s = await backend.open();
      const kept = [unsent('1001'), unsent('1002', { status: 'failed', attempts: 5 }), unsent('1003', { status: 'uploading', convId: 2 })];
      await s.writeBatch([...kept, unsent('1000')].map((row) => ({ op: 'saveUnsent' as const, row })));
      await s.applyUpdates({ messages: [msg(1, 1), mine(backend.device, '1000', 1, 2)], syncedIds: new Map([[1, 2]]), pts: 2 });
      await s.clearCacheKeepUnsent();
      const again = await backend.reopen();
      check.equal(await again.loadUnsent(), kept, 'the unsent rows stay');
      check.equal(await backend.rows(1), [{ serverId: null, clientMsgId: '1001', status: 'pending' }, { serverId: null, clientMsgId: '1002', status: 'failed' }], 'every sent row is gone, mine too');
      check.equal(await again.readHistory(1, { limit: 50 }), { messages: [], hasMore: false }, 'no history is left');
      check.equal(await again.maxClientMsgId(backend.device), '1003', 'the highest id left is an unsent one');
    },
  },
  {
    name: 'C37 too far deletes only the sent rows of a changed chat; its unsent rows stay (D2)',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('1002') }]);
      await s.applyUpdates({ messages: [msg(1, 1), mine(backend.device, '1001', 1, 2)], syncedIds: new Map([[1, 2]]), pts: 2 });
      await s.applyUpdates({ messages: [], syncedIds: new Map(), pts: 9, snapshot: true, heads: [{ convId: 1, lastServerId: 9, readId: 2 }] });
      check.equal(await backend.rows(1), [{ serverId: null, clientMsgId: '1002', status: 'pending' }], 'the sent rows are gone, the unsent one stays');
      check.equal((await s.loadUnsent()).map((r) => r.clientMsgId), ['1002'], 'loadUnsent still lists it');
    },
  },
  {
    name: 'C38 maxClientMsgId is the highest id one device used, sent or unsent',
    async run(backend, check) {
      const s = await backend.open();
      check.equal(await s.maxClientMsgId(backend.device), '', 'none yet');
      await s.writeBatch([{ op: 'saveUnsent', row: unsent('99') }, { op: 'saveUnsent', row: unsent('1000') }]);
      check.equal(await s.maxClientMsgId(backend.device), '1000', 'as a number: 1000 > 99');
      await s.applyUpdates({
        messages: [mine(backend.device, '1005', 1, 1), { ...msg(1, 2), clientMsgId: '99999', senderDeviceId: 'a1' }, { ...mine('d2', '2000', 1, 3), senderDeviceId: 'd2' }],
        syncedIds: new Map([[1, 3]]), pts: 3,
      });
      check.equal(await s.maxClientMsgId(backend.device), '1005', 'a sent row counts; other senders and devices do not');
      check.equal(await s.maxClientMsgId('d2'), '2000', 'my other device has its own');
      check.equal(await (await backend.reopen()).maxClientMsgId(backend.device), '1005', 'it survives a reopen');
    },
  },
  {
    name: 'C39 the receipts op never goes back, a read implies delivered, and it rides one transaction with other ops',
    async run(backend, check) {
      const s = await backend.open();
      await s.writeBatch([
        { op: 'saveUnsent', row: unsent('2001', { body: 'with receipts' }) },
        { op: 'receipts', rows: [{ convId: 1, userId: 'carol', deliveredId: 1, readId: 6, readAt: 500 }, { convId: 1, userId: 'dave', deliveredId: 9, readId: 2, readAt: 300 }] },
      ]);
      await s.writeBatch([{ op: 'receipts', rows: [{ convId: 1, userId: 'carol', deliveredId: 0, readId: 4, readAt: 900 }, { convId: 1, userId: 'dave', deliveredId: 7, readId: 3, readAt: null }] }]);
      const again = await backend.reopen();
      const others = (await again.loadReceipts()).filter((r) => r.userId !== 'bob');
      check.equal(others, [
        { convId: 1, userId: 'carol', deliveredId: 6, readId: 6, readAt: 500 },
        { convId: 1, userId: 'dave', deliveredId: 9, readId: 3, readAt: 300 },
      ], 'read implies delivered (carol 6/6); a lower or older row changes nothing; a later null read_at keeps the real one');
      check.equal((await again.loadUnsent()).map((r) => r.clientMsgId), ['2001'], 'the other op of the same batch is stored too');
    },
  },
  {
    name: 'C40 my receipts row is my read id: the op and applyUpdates recount unread in the same transaction (G6)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(1, 3), msg(1, 4)], syncedIds: new Map([[1, 4]]), pts: 4 });
      check.equal(await backend.unread(1), 4, 'nothing read yet');
      await s.writeBatch([{ op: 'receipts', rows: [{ convId: 1, userId: 'bob', deliveredId: 2, readId: 2, readAt: 10 }] }]);
      check.equal(await backend.unread(1), 2, 'my receipts row moved my read id: 3 and 4 are unread');
      await s.writeBatch([{ op: 'receipts', rows: [{ convId: 1, userId: 'bob', deliveredId: 1, readId: 1, readAt: null }] }]);
      check.equal(await backend.unread(1), 2, 'an older row of mine does not bring unread back');
      backend.breakNextWrite();
      let refused = false;
      try { await s.applyUpdates({ messages: [msg(1, 5)], syncedIds: new Map([[1, 5]]), pts: 5, readIds: new Map([[1, 4]]) }); } catch { refused = true; }
      check.ok(refused, 'the broken page is refused');
      const again = await backend.reopen();
      check.equal(await backend.unread(1), 2, 'a refused page changes neither unread nor my read id');
      await again.applyUpdates({ messages: [msg(1, 5)], syncedIds: new Map([[1, 5]]), pts: 5, readIds: new Map([[1, 4]]) });
      check.equal(await backend.unread(1), 1, 'my other device read up to 4: only 5 is unread');
      check.equal((await again.loadReceipts()).filter((r) => r.userId === 'bob'), [{ convId: 1, userId: 'bob', deliveredId: 4, readId: 4, readAt: 10 }], 'my read id is my conv_receipts row; the null read_at of the page keeps the real one');
      check.equal((await (await backend.reopen()).load()).convs.get(1)?.readSeq, 4, 'the engine view reads it from there');
    },
  },
  {
    name: 'C41 a snapshot head with no messages still lists its chat (created, nothing said yet)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [], syncedIds: new Map(), pts: 3, snapshot: true, heads: [{ convId: 1, lastServerId: 0, readId: 0 }] });
      const loaded = plain(await (await backend.reopen()).load());
      check.equal(loaded.convs, [[1, { cursor: 0, lastSeq: 0, readSeq: 0 }]], 'the empty chat is listed with a head of 0');
    },
  },
  {
    name: 'C42 react log rows are added up per message: its counts, its rev (the seq of the last row) and the chat\'s cursor',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      check.equal(await backend.reacts(1, 1), { rev: 0, rows: [] }, 'a message carries no reactions: it starts with none');
      const applied = await reactions(s).applyReactLog(1, [row(3, 'alice'), row(4, 'alice'), row(5, 'carol', 'like')], 5);
      check.equal(applied, [{ conv: 1, serverId: 1, rev: 5, added: [] }], 'the message that moved is reported (nothing plays: not asked to)');
      // Counts are totals (user ''), then one who row per member and emoji (mine, bob, too when I am among the reactors).
      check.equal(await backend.reacts(1, 1), { rev: 5, rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: '', reactKey: 'like', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'carol', reactKey: 'like', count: 1 }] }, 'the rows are stored with the last seq as rev');
      await reactions(s).applyReactLog(1, [clearRow(6, 'alice', 2)], 6);
      const again = await backend.reopen();
      check.equal(await backend.reacts(1, 1), { rev: 6, rows: [{ userId: '', reactKey: 'like', count: 1 }, { userId: 'carol', reactKey: 'like', count: 1 }] }, 'the clear took alice\'s two taps down, and it survives a reopen');
      check.equal(await reactions(again).reactLastSeq(1), 6, 'the chat\'s cursor is where the last page left it');
    },
  },
  {
    name: 'C43 a log row that is not above the message\'s rev is skipped (a page replayed after a failed write or an overlapping pull)',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      await reactions(s).applyReactLog(1, [row(5, 'alice')], 5);
      const skipped = await reactions(s).applyReactLog(1, [row(5, 'bob', 'wow'), row(3, 'bob', 'wow'), row(5, 'alice')], 5);
      check.equal(skipped, [], 'nothing moved');
      check.equal(await backend.reacts(1, 1), { rev: 5, rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 1 }] }, 'an equal or older seq changes nothing, so a replayed page does not double a count');
      check.equal(await reactions(s).reactLastSeq(1), 5, 'and the cursor never goes down');
      await reactions(s).applyReactLog(1, [], 2);
      check.equal(await reactions(s).reactLastSeq(1), 5, 'not even by a page that says a lower seq');
    },
  },
  {
    name: 'C44 a log row for a message that is not stored is skipped, and the cursor still moves',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 2 });
      const saved = await reactions(s).applyReactLog(1, [row(2, 'alice', 'heart', 9), row(3, 'alice')], 3);
      check.equal(saved.map((r) => r.serverId), [1], 'only the stored message was written');
      check.equal([await backend.reacts(1, 9), await backend.reacts(2, 1)], [null, null], 'no row for a message this device does not hold');
      check.equal(await reactions(s).reactLastSeq(1), 3, 'the page was read: the cursor moved past the row nobody could take');
    },
  },
  {
    name: 'C45 a clear below 0 clamps to 0: a count below 1 is never stored',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      const applied = await reactions(s).applyReactLog(1, [row(1, 'alice'), clearRow(2, 'alice', 3)], 2);
      check.equal(applied[0]?.mismatch, 1, 'the clear asked for more than the rows held: counted as a mismatch');
      check.equal(await backend.reacts(1, 1), { rev: 2, rows: [] }, 'the last react cleared: no rows, the rev moved');
    },
  },
  {
    name: 'C46 too far drops the reactions of a dropped chat and its cursor; history brings no reactions and does not move the cursor',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      await reactions(s).applyReactLog(1, [row(2, 'alice'), row(3, 'alice', 'heart', 5)], 3);
      // History brings rows and no reactions. A copy of a stored row, or a new row, leaves the counts and the cursor alone.
      await s.saveHistory(1, [msg(1, 1), msg(1, 7)], 1);
      check.equal([await backend.reacts(1, 1), await reactions(s).reactLastSeq(1)], [{ rev: 2, rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 1 }] }, 3], 'the stored row\'s counts and the cursor are as they were');
      // too_far: a chat whose head moved past synced_id loses its rows and their reactions, and its cursor.
      await s.applyUpdates({ messages: [], syncedIds: new Map(), pts: 9, snapshot: true, heads: [{ convId: 1, lastServerId: 9, readId: 0 }] });
      check.equal([await backend.reacts(1, 1), await reactions(s).reactLastSeq(1)], [null, 0], 'the reactions of a dropped row are gone with it, and the cursor with them');
    },
  },
  {
    name: 'C47 a log page\'s rows and the chat\'s cursor are one transaction: a failing write saves neither',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      await reactions(s).applyReactLog(1, [row(1, 'alice')], 1);
      backend.breakNextWrite();
      let refused = false;
      try {
        await reactions(s).applyReactLog(1, [row(2, 'bob', 'like')], 2);
      } catch { refused = true; }
      check.ok(refused, 'the broken page is refused');
      const again = await backend.reopen();
      check.equal(await backend.reacts(1, 1), { rev: 1, rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 1 }] }, 'the counts are as they were');
      check.equal(await reactions(again).reactLastSeq(1), 1, 'and so is the cursor');
    },
  },
  {
    name: 'C48 a log row for a message that is not stored yet is folded; the message stored later shows its count, at the cursor, with no pull',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      const applied = await reactions(s).applyReactLog(1, [row(2, 'alice', 'heart', 50), row(3, 'carol', 'heart', 50), row(4, 'alice', 'like', 1)], 4);
      check.equal(applied.map((a) => a.serverId), [1], 'only the stored message is reported (an unknown one draws nothing and never animates)');
      check.equal(await backend.reacts(1, 50), null, 'message 50 is not stored yet');
      await s.saveHistory(1, [msg(1, 50)], 50);
      check.equal(await backend.reacts(1, 50), { rev: 4, rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'alice', reactKey: 'heart', count: 1 }, { userId: 'carol', reactKey: 'heart', count: 1 }] }, 'the count is there once the row is stored, at the cursor');
      check.equal(await reactions(s).reactLastSeq(1), 4, 'the cursor did not move');
      // The same page again changes nothing: not for the stored message and not for the one that was unknown.
      await reactions(s).applyReactLog(1, [row(2, 'alice', 'heart', 50), row(3, 'carol', 'heart', 50), row(4, 'alice', 'like', 1)], 4);
      check.equal(await backend.reacts(1, 50), { rev: 4, rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'alice', reactKey: 'heart', count: 1 }, { userId: 'carol', reactKey: 'heart', count: 1 }] }, 'a replayed page does not double the count');
      check.equal(await backend.reacts(1, 1), { rev: 4, rows: [{ userId: '', reactKey: 'like', count: 1 }, { userId: 'alice', reactKey: 'like', count: 1 }] }, 'nor the stored message\'s');
      // And rows that come after, for a message that now exists, add on top.
      await reactions(s).applyReactLog(1, [row(5, 'alice', 'heart', 50)], 5);
      check.equal(await backend.reacts(1, 50), { rev: 5, rows: [{ userId: '', reactKey: 'heart', count: 3 }, { userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'carol', reactKey: 'heart', count: 1 }] }, 'a later row adds');
    },
  },
  {
    name: 'C49 a message row stored for the first time starts at the chat\'s react cursor, by every way a row is stored',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      check.equal((await backend.reacts(1, 1))?.rev, 0, 'with no reactions the cursor is 0');
      await reactions(s).applyReactLog(1, [row(7, 'alice')], 7);
      await s.applyUpdates({ messages: [msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 2 });
      check.equal((await backend.reacts(1, 2))?.rev, 7, 'a pushed or getDifference row');
      await s.saveHistory(1, [msg(1, 3)], 3);
      check.equal((await backend.reacts(1, 3))?.rev, 7, 'a history row');
      await s.append(batch(1, [msg(1, 4)], 4, 9));
      check.equal((await backend.reacts(1, 4))?.rev, 7, 'an appended row');
      check.equal((await backend.reacts(1, 1))?.rev, 7, 'a row stored before keeps the rev its own rows gave it');
      check.equal((await backend.reacts(2, 1)), null, 'another chat is untouched');
      await s.applyUpdates({ messages: [msg(2, 1)], syncedIds: new Map([[2, 1]]), pts: 3 });
      check.equal((await backend.reacts(2, 1))?.rev, 0, 'whose cursor is 0');
      // A row of mine that was unsent and is turned sent starts there too.
      await s.writeBatch([{ op: 'saveUnsent', row: { clientMsgId: '1700000000001', convId: 1, body: 'mine', ts: 1, status: 'pending', attempts: 0 } }]);
      await reactions(s).applyReactLog(1, [row(9, 'alice')], 9);
      await s.writeBatch([{ op: 'markSent', message: { ...msg(1, 8), sender: 'bob', clientMsgId: '1700000000001', senderDeviceId: backend.device } }]);
      check.equal((await backend.reacts(1, 8))?.rev, 9, 'my own message turned sent by its ACK');
    },
  },
  {
    name: 'C50 who rows written for a message that was not stored are kept when it is stored, whoever wrote it',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      await reactions(s).applyReactLog(1, [row(2, 'alice', 'heart', 60), row(3, 'alice', 'heart', 60), row(4, 'bob', 'heart', 60), row(5, 'alice', 'like', 61), row(6, 'carol', 'like', 61)], 6);
      await s.saveHistory(1, [msg(1, 60), { ...msg(1, 61), sender: 'bob' }], 60);
      // Somebody else's message keeps every member's who rows, mine included.
      check.equal(await backend.reacts(1, 60), { rev: 6, rows: [{ userId: '', reactKey: 'heart', count: 3 }, { userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 1 }] }, 'not mine: who rows kept');
      // My own message keeps them too.
      check.equal(await backend.reacts(1, 61), { rev: 6, rows: [{ userId: '', reactKey: 'like', count: 2 }, { userId: 'alice', reactKey: 'like', count: 1 }, { userId: 'carol', reactKey: 'like', count: 1 }] }, 'mine: who rows kept');
    },
  },
  {
    name: 'C51 a clear-all that removed nothing (key "", amount 0) is a row like any other: it moves the rev and the cursor, and the page after it is written',
    async run(backend, check) {
      const s = await backend.open();
      await s.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 1 });
      // The server logs a clear-all with nothing to clear as one row with a NULL react_key, sent as key "". A store that refused the
      // page would leave the chat's cursor before it for ever: every later tap in the chat would never reach this device's counts.
      await reactions(s).applyReactLog(1, [row(1, 'alice'), clearRow(2, 'alice', 0, ''), row(3, 'alice')], 3);
      check.equal(await backend.reacts(1, 1), { rev: 3, rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'alice', reactKey: 'heart', count: 2 }] }, 'the no-op changed no count; the rows on both sides of it are in');
      check.equal(await reactions(s).reactLastSeq(1), 3, 'the cursor is past it');
    },
  },
];

/** A log row of chat 1, message `m`: an add (amount 1). */
function row(seq: number, user: string, key = 'heart', m = 1): LogRow {
  return { seq, msg: m, user, key, op: 'add', amount: 1, at: new Date(1_700_000_000_000 + seq * 1000).toISOString() };
}

function clearRow(seq: number, user: string, amount: number, key = 'heart', m = 1): LogRow {
  return { seq, msg: m, user, key, op: 'clear', amount, at: new Date(1_700_000_000_000 + seq * 1000).toISOString() };
}
