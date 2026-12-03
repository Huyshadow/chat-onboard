import { describe, expect, it } from 'vitest';
import { createHistorySync, HISTORY_PAGE, type HistoryPageIn } from '../../../src/chat/application/history-sync';
import type { StoredMessage } from '../../../src/shared/domain/chat-domain';

// v1/1 history paging (spec G7, F8, §11 D2): 50 per page, from history_from; never synced_id or pts.

function msg(convId: number, serverId: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId, serverId, serverMsgId: `s${convId}-${serverId}`, sender: 'alice', body: `m${serverId}`, ts: 1_000 + serverId, ...extra };
}

const range = (convId: number, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(convId, from + i));

function setup(initial: Record<number, number | null> = {}) {
  const historyFrom = new Map<number, number | null>(Object.entries(initial).map(([k, v]) => [Number(k), v]));
  const asked: [number, number | undefined][] = [];
  const answers: (HistoryPageIn | Error)[] = [];
  const saved: { convId: number; ids: number[]; historyFrom: number }[] = [];
  const changed: number[] = [];
  const savedRows: StoredMessage[][] = [];
  let online = true;
  const order: string[] = [];
  const reactPulls: number[] = [];
  const sync = createHistorySync({
    store: {
      loadHistoryFrom: async (convId) => historyFrom.get(convId) ?? null,
      saveHistory: async (convId, messages, from) => {
        order.push('save');
        saved.push({ convId, ids: messages.map((m) => m.serverId), historyFrom: from });
        savedRows.push(messages);
        const old = historyFrom.get(convId) ?? null;
        historyFrom.set(convId, old === null ? from : Math.min(old, from));
      },
    },
    api: () => (online ? {
      history: async (convId, before) => {
        asked.push([convId, before]);
        const next = answers.shift() ?? { messages: [], receipts: [] };
        if (next instanceof Error) throw next;
        return next;
      },
    } : null),
    changed: (convId) => changed.push(convId),
    saved: (convId) => { order.push('saved'); reactPulls.push(convId); },
  });
  return { sync, historyFrom, asked, answers, saved, savedRows, changed, order, reactPulls, offline: () => { online = false; }, online: () => { online = true; } };
}

const pageOf = (messages: StoredMessage[]): HistoryPageIn => ({ messages, receipts: [] });

describe('history paging', () => {
  it('history_from NULL asks server newest 50', async () => {
    const t = setup();
    t.answers.push(pageOf(range(1, 11, 60)));
    expect(await t.sync.open(1)).toEqual({ loaded: HISTORY_PAGE, more: true });
    expect(t.asked).toEqual([[1, undefined]]);
    expect(t.saved).toEqual([{ convId: 1, ids: range(1, 11, 60).map((m) => m.serverId), historyFrom: 11 }]);
    expect(t.changed).toEqual([1]);
    // history_from is set: opening again asks nothing.
    expect(await t.sync.open(1)).toEqual({ loaded: 0, more: true });
    expect(t.asked).toHaveLength(1);
  });

  it('scroll-up asks before history_from', async () => {
    const t = setup({ 1: 11 });
    t.answers.push(pageOf(range(1, 1, 10)));
    expect(await t.sync.older(1)).toEqual({ loaded: 10, more: false });
    expect(t.asked).toEqual([[1, 11]]);
    // A short page: nothing older is left, history_from 0, and no request goes out again.
    expect(t.saved).toEqual([{ convId: 1, ids: range(1, 1, 10).map((m) => m.serverId), historyFrom: 0 }]);
    expect(await t.sync.older(1)).toEqual({ loaded: 0, more: false });
    expect(t.asked).toHaveLength(1);
  });

  it('scroll-up from rows kept below history_from asks before the oldest shown', async () => {
    const t = setup({ 1: 151 });
    t.answers.push(pageOf(range(1, 51, 100)));
    await t.sync.older(1, 101);
    expect(t.asked).toEqual([[1, 101]]);
    expect(t.saved.at(-1)?.historyFrom).toBe(51);
  });

  it('history only writes through saveHistory: synced_id and pts are not touched (G7)', async () => {
    const t = setup();
    t.answers.push(pageOf(range(1, 1, 3)));
    await t.sync.open(1);
    // The store fake has no applyUpdates at all; the only write is the history save.
    expect(t.saved).toHaveLength(1);
  });

  it('tells the receiver once the page is saved, so the chat\'s react log is pulled for the new rows; a failed page tells nothing', async () => {
    const t = setup();
    t.answers.push(pageOf([msg(1, 1), msg(1, 2)]));
    await t.sync.open(1);
    expect(t.order).toEqual(['save', 'saved']);
    expect(t.reactPulls).toEqual([1]);
    expect(t.savedRows[0]!.map((m) => Object.keys(m).filter((k) => k.startsWith('reaction')))).toEqual([[], []]);
    t.answers.push(new Error('unavailable'));
    await t.sync.older(1);
    expect(t.reactPulls).toEqual([1]);
  });

  it('offline or a failed request saves nothing and keeps history_from', async () => {
    const t = setup();
    t.answers.push(new Error('unavailable'));
    expect(await t.sync.open(1)).toEqual({ loaded: 0, more: true });
    expect(t.saved).toEqual([]);
    t.offline();
    expect(await t.sync.open(1)).toEqual({ loaded: 0, more: true });
    expect(t.historyFrom.get(1)).toBeUndefined();
  });

  it('a chat opened while offline loads its newest page once back online', async () => {
    const t = setup();
    t.offline();
    await t.sync.open(1);
    expect(t.asked).toEqual([]);
    t.online();
    t.answers.push(pageOf(range(1, 1, 2)));
    await t.sync.retry();
    expect(t.asked).toEqual([[1, undefined]]);
    expect(t.saved).toHaveLength(1);
    await t.sync.retry();
    expect(t.asked).toHaveLength(1);
  });

  it('two opens of the same chat share one request', async () => {
    const t = setup();
    t.answers.push(pageOf(range(1, 1, 2)));
    await Promise.all([t.sync.open(1), t.sync.open(1)]);
    expect(t.asked).toEqual([[1, undefined]]);
  });
});

describe('history prefetch after too_far (new device previews)', () => {
  it('loads the newest page of each listed chat, 2 at a time, skipping chats that already have history', async () => {
    const historyFrom = new Map<number, number | null>([[3, 40]]);
    const asked: number[] = [];
    let inFlight = 0;
    let most = 0;
    const waiting: (() => void)[] = [];
    const sync = createHistorySync({
      store: {
        loadHistoryFrom: async (convId) => historyFrom.get(convId) ?? null,
        saveHistory: async (convId, _messages, from) => { historyFrom.set(convId, from); },
      },
      api: () => ({
        history: async (convId) => {
          asked.push(convId);
          inFlight++;
          most = Math.max(most, inFlight);
          await new Promise<void>((resolve) => waiting.push(resolve));
          inFlight--;
          return pageOf(range(convId, 1, 10));
        },
      }),
      changed: () => undefined,
    });
    const done = sync.prefetch([5, 4, 3, 2, 1]);
    const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    await tick();
    // Two requests at a time, in the order given (newest chat first); chat 3 already has history and is not asked.
    expect(asked).toEqual([5, 4]);
    while (waiting.length > 0) { waiting.shift()!(); await tick(); }
    await done;
    expect(asked).toEqual([5, 4, 2, 1]);
    expect(most).toBe(2);
    expect(historyFrom.get(1)).toBe(0);
  });

  it('a prefetch that fails is owed like an open, and is asked again on retry', async () => {
    const t = setup();
    t.answers.push(new Error('down'));
    await t.sync.prefetch([7]);
    expect(t.saved).toEqual([]);
    t.answers.push(pageOf(range(7, 1, 3)));
    await t.sync.retry();
    expect(t.asked).toEqual([[7, undefined], [7, undefined]]);
    expect(t.saved.map((s) => s.convId)).toEqual([7]);
  });
});
