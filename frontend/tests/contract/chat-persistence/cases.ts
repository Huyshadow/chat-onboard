// Framework-free conformance cases: they run under Vitest (SQLite and fake-indexeddb) and in a real browser page.
// Where SQLite and IndexedDB disagree, SQLite is correct and the case or the adapter is wrong, never the DAL.
import type { OutboxEntry, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatHistory, HistoryPage } from '@chat/application/history';
import type { AppendBatch, ChatPersistence, PersistenceSnapshot } from '@chat/application/persistence';

export type Store = ChatPersistence & ChatHistory;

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
  /** The next append or save fails inside the backend. */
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
  return { convId, seq, serverMsgId: `s-${convId}-${seq}`, sender: 'alice', body, ts: 1_700_000_000_000 + seq };
}

export function batch(convId: number, messages: StoredMessage[], cursor: number, id = 1): AppendBatch {
  return {
    batchId: id,
    generation: 1,
    observedConversationRevision: id,
    convId,
    messages,
    proposed: { cursor, lastSeq: Math.max(...messages.map((m) => m.seq)), readSeq: 0 },
  };
}

export function seqs(page: HistoryPage): number[] {
  return page.messages.map((m) => m.seq);
}

export function plain(s: PersistenceSnapshot): {
  convs: [number, { cursor: number; lastSeq: number; readSeq: number; above: number[] }][];
  outbox: OutboxEntry[];
  last: number;
  recent: [string, string][];
} {
  return {
    convs: [...s.convs]
      .sort(([a], [b]) => a - b)
      .map(([id, c]) => [id, { cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq, above: [...c.above].sort((a, b) => a - b) }]),
    outbox: [...s.outbox.values()],
    last: s.ids.last,
    recent: [...s.ids.recent],
  };
}

/** Fields both backends store for a sent message (SQLite does not return serverMsgId). */
const view = (p: HistoryPage) => p.messages.map(({ convId, seq, sender, body, ts }) => ({ convId, seq, sender, body, ts }));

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
];
