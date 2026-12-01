import { describe, expect, it, vi } from 'vitest';
import type { AccessResult, HistoryPage, HistoryQuery } from '../../src/renderer/features/chat/application/chat-access';
import { createConversationCoordinator, COALESCE_MS, type ConversationState } from '../../src/renderer/features/chat/application/conversation';
import type { CachedRow, ViewMessage } from '../../src/renderer/features/chat/application/history-model';
import { createFakeScheduler } from '../helpers/fake-scheduler';

const msg = (seq: number, over: Partial<ViewMessage> = {}): ViewMessage => ({ convId: 1, seq, clientMsgId: null, sender: 'alice', body: `m${seq}`, ts: seq, mine: false, state: 'sent', attachment: null, ...over });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const page = (messages: ViewMessage[], hasMore = false): AccessResult<HistoryPage> => ({ ok: true, data: { messages, hasMore } });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fixture(options: { visible?: boolean; cache?: boolean; initial?: ConversationState; atBottom?: boolean; server?: boolean } = {}) {
  const clock = createFakeScheduler();
  const calls: HistoryQuery[] = [];
  const replies: Promise<AccessResult<HistoryPage>>[] = [];
  const changed = new Set<(event: { convId: number }) => void>();
  const pageVisible = { value: true, listeners: new Set<() => void>() };
  const published: ConversationState[] = [];
  const errors: string[] = [];
  const marked: number[] = [];
  const anchors = { captured: 0 };
  const cached = { rows: [] as CachedRow[] };
  const puts: ViewMessage[][] = [];
  // The chat process's history paging (G7): what the page asked, and what it answers.
  const serverCalls: { convId: number; older: boolean; beforeSeq?: number }[] = [];
  const serverReplies: AccessResult<{ loaded: number; more: boolean }>[] = [];
  const cache = options.cache ? {
    recent: vi.fn(async () => cached.rows),
    putMessages: vi.fn(async (_identity: string, messages: readonly ViewMessage[]) => { puts.push([...messages]); }),
  } : null;
  const coordinator = createConversationCoordinator({
    identity: 'bob@localhost:7001', convId: 1,
    history: {
      messages: (query) => { calls.push(query); return replies.shift() ?? Promise.resolve(page([])); },
      onChanged: (listener) => { changed.add(listener); return () => void changed.delete(listener); },
      ...(options.server && {
        fromServer: async (query: { convId: number; older: boolean; beforeSeq?: number }) => {
          serverCalls.push(query);
          return serverReplies.shift() ?? { ok: true as const, data: { loaded: 0, more: false } };
        },
      }),
    },
    read: { markRead: async (convId) => { marked.push(convId); } },
    cache,
    initial: options.initial ?? { messages: [], hasMore: null },
    visible: options.visible ?? true,
    page: { visible: () => pageVisible.value, onVisible: (l) => { pageVisible.listeners.add(l); return () => void pageVisible.listeners.delete(l); } },
    scroll: { atBottom: () => options.atBottom ?? true, captureAnchor: () => { anchors.captured++; } },
    trailing: (fn, ms) => {
      let cancel: (() => void) | null = null;
      const call = () => { cancel?.(); cancel = clock.schedule(() => { cancel = null; fn(); }, ms); };
      call.cancel = () => { cancel?.(); cancel = null; };
      return call;
    },
    publish: (state) => published.push(state),
    onError: (code) => errors.push(code),
  });
  const emit = (convId = 1) => { for (const l of [...changed]) l({ convId }); };
  return { coordinator, clock, calls, replies, emit, pageVisible, published, errors, marked, anchors, cached, puts, cache, changed, serverCalls, serverReplies };
}

describe('conversation coordinator', () => {
  it('loads the newest page, publishes it and marks it read when seen', async () => {
    const f = fixture();
    f.replies.push(Promise.resolve(page(range(1, 3), true)));
    await f.coordinator.load();
    expect(f.calls).toEqual([{ convId: 1, limit: 50 }]);
    expect(f.published.at(-1)).toEqual({ messages: range(1, 3), hasMore: true });
    expect(f.marked).toEqual([1]);
  });

  it('paints cached rows first only while nothing is shown', async () => {
    const f = fixture({ cache: true });
    f.cached.rows = [{ convId: 1, seq: 1, sender: 'alice', body: 'cached', ts: 1, mine: false }];
    const reply = deferred<AccessResult<HistoryPage>>();
    f.replies.push(reply.promise);
    const loading = f.coordinator.load();
    await flush();
    expect(f.published.at(-1)?.messages.map((m) => m.body)).toEqual(['cached']);
    reply.resolve(page([msg(1, { body: 'fresh' })]));
    await loading;
    expect(f.published.at(-1)?.messages.map((m) => m.body)).toEqual(['fresh']);
    expect(f.puts).toHaveLength(1);
  });

  it('does not let a cache that answers late replace the history already shown', async () => {
    const f = fixture({ cache: true });
    f.replies.push(Promise.resolve(page(range(1, 2))));
    await f.coordinator.load();
    f.cached.rows = [{ convId: 1, seq: 9, sender: 'x', body: 'late', ts: 9, mine: false }];
    expect(f.published.every((s) => s.messages.every((m) => m.body !== 'late'))).toBe(true);
  });

  it('coalesces a burst of changes into one reload after 50 ms', async () => {
    const f = fixture();
    await f.coordinator.load();
    f.calls.length = 0;
    for (let i = 0; i < 5; i++) { f.emit(); f.clock.advance(10); }
    expect(f.calls).toHaveLength(0);
    f.clock.advance(COALESCE_MS);
    expect(f.calls).toHaveLength(1);
  });

  it('ignores changes for other conversations', async () => {
    const f = fixture();
    await f.coordinator.load();
    f.calls.length = 0;
    f.emit(2);
    f.clock.advance(1000);
    expect(f.calls).toHaveLength(0);
  });

  it('while hidden neither reloads nor marks read, then catches up once when shown', async () => {
    const f = fixture({ visible: false });
    await f.coordinator.load();
    expect(f.marked).toEqual([]);
    f.calls.length = 0;
    f.emit(); f.emit();
    f.clock.advance(1000);
    expect(f.calls).toHaveLength(0);
    f.coordinator.setVisible(true);
    await flush();
    expect(f.calls).toHaveLength(1);
    expect(f.marked).toEqual([1]);
    f.coordinator.setVisible(false);
    f.coordinator.setVisible(true);
    expect(f.calls).toHaveLength(1);
  });

  it('a window that is not visible defers read marking until the document is visible again', async () => {
    const f = fixture();
    f.pageVisible.value = false;
    await f.coordinator.load();
    expect(f.marked).toEqual([]);
    f.pageVisible.value = true;
    for (const l of f.pageVisible.listeners) l();
    expect(f.marked).toEqual([1]);
  });

  it('only the newest of overlapping loads is applied', async () => {
    const f = fixture();
    const slow = deferred<AccessResult<HistoryPage>>();
    f.replies.push(slow.promise, Promise.resolve(page(range(1, 4))));
    const first = f.coordinator.load();
    f.emit();
    f.clock.advance(COALESCE_MS);
    await flush();
    slow.resolve(page(range(1, 2)));
    await first;
    expect(f.published.at(-1)?.messages).toHaveLength(4);
  });

  it('reports a failed page by code and keeps what is shown', async () => {
    const f = fixture({ initial: { messages: range(1, 2), hasMore: null } });
    f.replies.push(Promise.resolve({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }));
    await f.coordinator.load();
    expect(f.errors).toEqual(['E_CHAT_UNAVAILABLE']);
    expect(f.published).toEqual([]);
  });

  it('loads older pages once at a time, keeps the anchor and does not duplicate', async () => {
    const f = fixture();
    f.replies.push(Promise.resolve(page(range(51, 100), true)));
    await f.coordinator.load();
    const older = deferred<AccessResult<HistoryPage>>();
    f.replies.push(older.promise);
    const first = f.coordinator.loadOlder();
    const second = f.coordinator.loadOlder();
    older.resolve(page(range(1, 51), false));
    await Promise.all([first, second]);
    expect(f.calls.filter((c) => c.beforeSeq !== undefined)).toEqual([{ convId: 1, beforeSeq: 51, limit: 50 }]);
    expect(f.anchors.captured).toBe(1);
    expect(f.published.at(-1)?.messages.map((m) => m.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(f.published.at(-1)?.hasMore).toBe(false);
  });

  it('opening a chat asks the chat process for its newest page (history_from NULL is decided there)', async () => {
    const f = fixture({ server: true });
    f.replies.push(Promise.resolve(page([])));
    await f.coordinator.load();
    await flush();
    expect(f.serverCalls).toEqual([{ convId: 1, older: false }]);
  });

  it('scroll-up past the stored rows asks the chat process for the page before them, then reads it', async () => {
    const f = fixture({ server: true });
    f.replies.push(Promise.resolve(page(range(11, 60), true)));
    await f.coordinator.load();
    // The DB has nothing below 11: the chat process loads 50 more from the server, then the page reads them.
    f.replies.push(Promise.resolve(page([], true)), Promise.resolve(page(range(1, 10), false)));
    f.serverReplies.push({ ok: true, data: { loaded: 10, more: false } });
    await f.coordinator.loadOlder();
    expect(f.serverCalls.at(-1)).toEqual({ convId: 1, older: true, beforeSeq: 11 });
    expect(f.calls.filter((c) => c.beforeSeq !== undefined)).toEqual([{ convId: 1, beforeSeq: 11, limit: 50 }, { convId: 1, beforeSeq: 11, limit: 50 }]);
    expect(f.published.at(-1)?.messages.map((m) => m.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(f.published.at(-1)?.hasMore).toBe(false);
  });

  it('a full stored page needs no server page', async () => {
    const f = fixture({ server: true });
    f.replies.push(Promise.resolve(page(range(51, 100), true)));
    await f.coordinator.load();
    f.replies.push(Promise.resolve(page(range(1, 50), false)));
    await f.coordinator.loadOlder();
    expect(f.serverCalls.filter((c) => c.older)).toEqual([]);
  });

  it('a load-older answer that arrives after dispose publishes nothing', async () => {
    const f = fixture();
    f.replies.push(Promise.resolve(page(range(51, 100), true)));
    await f.coordinator.load();
    const older = deferred<AccessResult<HistoryPage>>();
    f.replies.push(older.promise);
    const pending = f.coordinator.loadOlder();
    const before = f.published.length;
    f.coordinator.dispose();
    older.resolve(page(range(1, 50)));
    await pending;
    expect(f.published).toHaveLength(before);
    expect(f.anchors.captured).toBe(0);
  });

  it('trims only while the reader is at the bottom and then offers older history', async () => {
    const atBottom = fixture();
    atBottom.replies.push(Promise.resolve(page(range(1, 200), false)));
    await atBottom.coordinator.load();
    expect(atBottom.published.at(-1)?.messages).toHaveLength(150);
    expect(atBottom.published.at(-1)?.hasMore).toBe(true);
    const reading = fixture({ atBottom: false });
    reading.replies.push(Promise.resolve(page(range(1, 200), false)));
    await reading.coordinator.load();
    expect(reading.published.at(-1)?.messages).toHaveLength(200);
  });

  it('dispose stops subscriptions and drops late answers', async () => {
    const f = fixture();
    const slow = deferred<AccessResult<HistoryPage>>();
    f.replies.push(slow.promise);
    const loading = f.coordinator.load();
    await flush();
    f.coordinator.dispose();
    expect(f.changed.size).toBe(0);
    expect(f.pageVisible.listeners.size).toBe(0);
    slow.resolve(page(range(1, 3)));
    await loading;
    expect(f.published).toEqual([]);
    expect(f.marked).toEqual([]);
  });

  it('does not mark unseen messages read when a page lands while hidden', async () => {
    const f = fixture({ visible: false });
    f.replies.push(Promise.resolve(page(range(1, 3))));
    await f.coordinator.load();
    expect(f.marked).toEqual([]);
  });
});

describe('conversation coordinator: a text send is drawn at once', () => {
  const own = (clientMsgId: string, over: Partial<ViewMessage> = {}) =>
    msg(0, { seq: null, clientMsgId, sender: 'bob@localhost:7001', body: 'hi', mine: true, state: 'pending', ...over });
  const bodies = (f: ReturnType<typeof fixture>) => f.published.at(-1)?.messages.map((m) => `${m.body}:${m.clientMsgId ?? m.localKey ?? null}`);

  it('draws the bubble before any save or page read, after the history', async () => {
    const f = fixture();
    f.replies.push(Promise.resolve(page(range(1, 2))));
    await f.coordinator.load();
    const reads = f.calls.length;
    f.coordinator.sending('k1', 'hi');
    expect(f.calls).toHaveLength(reads);
    const last = f.published.at(-1)!.messages;
    expect(last.map((m) => m.seq)).toEqual([1, 2, null]);
    expect(last.at(-1)).toMatchObject({ body: 'hi', mine: true, state: 'pending', clientMsgId: null, localKey: 'k1' });
  });

  it('the saved row replaces the bubble: one row, whichever of the answer and the page comes first', async () => {
    const answerFirst = fixture();
    await answerFirst.coordinator.load();
    answerFirst.coordinator.sending('k1', 'hi');
    answerFirst.coordinator.saved('k1', 'c1');
    expect(bodies(answerFirst)).toEqual(['hi:c1']);
    answerFirst.replies.push(Promise.resolve(page([own('c1')])));
    answerFirst.emit();
    answerFirst.clock.advance(COALESCE_MS);
    await flush();
    expect(answerFirst.published.at(-1)?.messages).toEqual([own('c1')]);

    const pageFirst = fixture();
    await pageFirst.coordinator.load();
    pageFirst.coordinator.sending('k1', 'hi');
    pageFirst.replies.push(Promise.resolve(page([own('c1')])));
    pageFirst.emit();
    pageFirst.clock.advance(COALESCE_MS);
    await flush();
    expect(bodies(pageFirst)).toEqual(['hi:c1', 'hi:k1']);
    pageFirst.coordinator.saved('k1', 'c1');
    expect(pageFirst.published.at(-1)?.messages).toEqual([own('c1')]);
  });

  it('a page without the row keeps the bubble; the ACKed row replaces it too', async () => {
    const f = fixture();
    await f.coordinator.load();
    f.coordinator.sending('k1', 'hi');
    f.coordinator.saved('k1', 'c1');
    f.replies.push(Promise.resolve(page(range(1, 1))));
    f.emit();
    f.clock.advance(COALESCE_MS);
    await flush();
    expect(bodies(f)).toEqual(['m1:null', 'hi:c1']);
    f.replies.push(Promise.resolve(page([msg(1), msg(2, { clientMsgId: 'c1', body: 'hi', mine: true })])));
    f.emit();
    f.clock.advance(COALESCE_MS);
    await flush();
    expect(bodies(f)).toEqual(['m1:null', 'hi:c1']);
    expect(f.published.at(-1)?.messages.at(-1)?.seq).toBe(2);
  });

  it('a retried request key draws one bubble, and a refused send takes it away', async () => {
    const f = fixture();
    await f.coordinator.load();
    f.coordinator.sending('k1', 'hi');
    f.coordinator.sending('k1', 'hi');
    f.coordinator.sending('k2', 'again');
    expect(bodies(f)).toEqual(['hi:k1', 'again:k2']);
    f.coordinator.refused('k1');
    expect(bodies(f)).toEqual(['again:k2']);
  });

  it('nothing is drawn after dispose', async () => {
    const f = fixture();
    await f.coordinator.load();
    const before = f.published.length;
    f.coordinator.dispose();
    f.coordinator.sending('k1', 'hi');
    expect(f.published).toHaveLength(before);
  });
});
