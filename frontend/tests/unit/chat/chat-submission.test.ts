import { describe, expect, it } from 'vitest';
import { createClientIdClock } from '../../../src/chat/application/client-id';
import { createChatEngine } from '../../../src/chat/application/engine';
import { createMessageSubmission } from '../../../src/chat/application/message-submission';
import { STORAGE_FULL, StorageFull } from '../../../src/chat/application/persistence';
import type { OutboxEntry } from '../../../src/shared/domain/chat-domain';
import { RECENT_REQUESTS } from '../../../src/shared/limits';

const KEY = '99999999-0000-4000-8000-000000000001';

function setup(opts: { last?: number; recent?: Map<string, string>; queue?: (entry: OutboxEntry) => Promise<boolean>; now?: () => number } = {}) {
  const ids = { last: opts.last ?? 0, recent: opts.recent ?? new Map<string, string>() };
  const queued: OutboxEntry[] = [];
  const submission = createMessageSubmission({
    clock: createClientIdClock({ now: opts.now ?? (() => 5_000), last: ids.last }),
    ids,
    recentLimit: RECENT_REQUESTS,
    queue: async (entry) => { queued.push(entry as OutboxEntry); return opts.queue ? opts.queue(entry as OutboxEntry) : true; },
  });
  return { ids, queued, submission };
}

describe('message submission', () => {
  it('deduplicates concurrent requests while the first durable submission is pending', async () => {
    let release!: (saved: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const t = setup({ queue: () => gate });
    const first = t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    const second = t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    expect(t.queued).toHaveLength(1);
    release(true);
    await expect(first).resolves.toEqual({ clientMsgId: '5000' });
    await expect(second).resolves.toEqual({ clientMsgId: '5000' });
    expect(t.queued).toHaveLength(1);
  });

  it('reuses a sent request key and a restored request mapping', async () => {
    const sent = setup();
    const first = await sent.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    expect(await sent.submission.submit({ requestKey: KEY, convId: 1, body: 'changed' })).toEqual(first);
    expect(sent.queued).toHaveLength(1);

    const restored = setup({ last: 7000, recent: new Map([[KEY, '7000']]) });
    expect(await restored.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).toEqual({ clientMsgId: '7000' });
    expect(restored.queued).toHaveLength(0);
  });

  it('preserves a minted ID after save failure and confirms it with the same ID on retry', async () => {
    const attempts: string[] = [];
    const t = setup({ queue: async (entry) => (attempts.push(entry.clientMsgId), attempts.length > 1) });
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).rejects.toThrow();
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '5000' });
    expect(attempts).toEqual(['5000', '5000']);
    expect(t.ids.last).toBe(5000);
  });

  it('does not report duplicate success until an uncertain save is confirmed', async () => {
    let ok = false;
    let attempts = 0;
    const t = setup({ queue: async () => (attempts++, ok) });
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).rejects.toThrow();
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).rejects.toThrow();
    expect(attempts).toBe(2);
    ok = true;
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '5000' });
    expect(attempts).toBe(3);
  });

  it('keeps the request identity when a caller times out before a late commit', async () => {
    let release!: (saved: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const t = setup({ queue: () => gate });
    const submitted = t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    const timedOut = Promise.race([submitted, Promise.resolve().then(() => { throw new Error('caller timeout'); })]);
    await expect(timedOut).rejects.toThrow('caller timeout');
    release(true);
    await expect(submitted).resolves.toEqual({ clientMsgId: '5000' });
    await expect(t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '5000' });
    expect(t.queued.map((entry) => entry.clientMsgId)).toEqual(['5000']);
  });

  it('persists observed server time and mints above the restored ID high-water mark', async () => {
    const t = setup({ last: 9_000, now: () => 1_000 });
    t.submission.observeServerTs(10_000);
    await t.submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    expect(t.queued[0]?.clientMsgId).toBe('10000');
    expect(t.ids.last).toBe(10_000);
    expect(t.ids.recent.get(KEY)).toBe('10000');
  });

  it('evicts old request keys at the configured limit', async () => {
    const t = setup({ recent: new Map([['old', '1']]) });
    for (let index = 0; index <= RECENT_REQUESTS; index += 1) {
      await t.submission.submit({ requestKey: `request-${index}`, convId: 1, body: 'same' });
    }
    expect(t.ids.recent.size).toBe(RECENT_REQUESTS);
    expect(t.ids.recent.has('old')).toBe(false);
    expect(t.ids.recent.has('request-0')).toBe(false);
    expect(t.ids.recent.has(`request-${RECENT_REQUESTS}`)).toBe(true);
  });

  it('keeps the request key when a save throws after the entry was queued', async () => {
    let failures = 1;
    const engine = createChatEngine({
      user: 'bob', historyPageSize: 100, send: () => undefined, persistMessage: () => undefined, phase: () => undefined, changed: () => undefined,
      persistState: () => { if (failures-- > 0) throw new Error('store went away'); return true; },
    });
    const ids = { last: 0, recent: new Map<string, string>() };
    const submission = createMessageSubmission({ clock: createClientIdClock({ now: () => 5_000, last: 0 }), ids, recentLimit: RECENT_REQUESTS, queue: (entry) => engine.queueSend(entry) });
    await expect(submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).rejects.toThrow('store went away');
    expect([...engine.outbox.keys()]).toEqual(['5000']);
    await expect(submission.submit({ requestKey: KEY, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '5000' });
    expect([...engine.outbox.keys()]).toEqual(['5000']);
  });

  it('a quota refusal of a file saves the request key as free, so a retry after a reload queues the message', async () => {
    const photo = { source: 'photo-source', name: 'photo.png', size: 12, mime: 'image/png' };
    let disk = { recent: new Map<string, string>(), outbox: [] as string[] };
    const open = (full: boolean) => {
      const ids = { last: 0, recent: new Map(disk.recent) };
      let refuse = full;
      const engine = createChatEngine({
        user: 'bob', historyPageSize: 100, send: () => undefined, persistMessage: () => undefined, phase: () => undefined, changed: () => undefined,
        persistState: async () => {
          if (refuse) { refuse = false; return STORAGE_FULL; }
          disk = { recent: new Map(ids.recent), outbox: [...engine.outbox.keys()] };
          return { ok: true };
        },
      });
      const submission = createMessageSubmission({ clock: createClientIdClock({ now: () => 5_000, last: 0 }), ids, recentLimit: RECENT_REQUESTS, queue: (entry, refused) => engine.queueSend(entry, refused) });
      return { engine, submission };
    };
    const first = open(true);
    await expect(first.submission.submit({ requestKey: KEY, convId: 1, body: 'hello', attachment: photo })).rejects.toBeInstanceOf(StorageFull);
    expect(disk.outbox).toEqual([]);
    expect(disk.recent.has(KEY)).toBe(false);

    const reloaded = open(false);
    const { clientMsgId } = await reloaded.submission.submit({ requestKey: KEY, convId: 1, body: 'hello', attachment: photo });
    expect([...reloaded.engine.outbox.keys()]).toEqual([clientMsgId]);
    expect(disk.outbox).toEqual([clientMsgId]);
  });

  it('a quota refusal of a text message keeps it, sending and not saved (it went out beside its save)', async () => {
    const engine = createChatEngine({
      user: 'bob', historyPageSize: 100, send: () => undefined, persistMessage: () => undefined, phase: () => undefined, changed: () => undefined,
      persistState: async () => STORAGE_FULL,
    });
    const submission = createMessageSubmission({ clock: createClientIdClock({ now: () => 5_000, last: 0 }), ids: { last: 0, recent: new Map() }, recentLimit: RECENT_REQUESTS, queue: (entry, refused) => engine.queueSend(entry, refused) });
    const { clientMsgId } = await submission.submit({ requestKey: KEY, convId: 1, body: 'hello' });
    expect([...engine.outbox.keys()]).toEqual([clientMsgId]);
    expect(engine.notSaved(clientMsgId)).toBe(true);
  });
});

describe('text send: the id comes before the bubble (Zalo PC)', () => {
  it('mints the id without queueing anything, then sends under it', async () => {
    const t = setup();
    const clientMsgId = t.submission.newId();
    expect(clientMsgId).toBe('5000');
    expect(t.ids.last).toBe(5_000);
    expect(t.queued).toHaveLength(0);
    await expect(t.submission.send({ clientMsgId, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '5000' });
    expect(t.queued.map((entry) => [entry.clientMsgId, entry.ts])).toEqual([['5000', 5_000]]);
    expect(t.ids.recent.get('5000')).toBe('5000');
  });

  it('answers a repeated id with the same id and queues once, during the save and after it', async () => {
    let release!: (saved: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const t = setup({ queue: () => gate });
    const clientMsgId = t.submission.newId();
    const first = t.submission.send({ clientMsgId, convId: 1, body: 'hello' });
    const again = t.submission.send({ clientMsgId, convId: 1, body: 'hello' });
    release(true);
    await expect(first).resolves.toEqual({ clientMsgId });
    await expect(again).resolves.toEqual({ clientMsgId });
    await expect(t.submission.send({ clientMsgId, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId });
    expect(t.queued).toHaveLength(1);
  });

  it('a restored id answers as already sent', async () => {
    const t = setup({ last: 7_000, recent: new Map([['7000', '7000']]) });
    await expect(t.submission.send({ clientMsgId: '7000', convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '7000' });
    expect(t.queued).toHaveLength(0);
  });

  it('never puts an id it did not mint on the wire: the text goes under a new one, and a retry answers with it', async () => {
    const t = setup({ last: 9_000, now: () => 1_000 });
    await expect(t.submission.send({ clientMsgId: '6000', convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '9001' });
    await expect(t.submission.send({ clientMsgId: '6000', convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId: '9001' });
    expect(t.queued.map((entry) => entry.clientMsgId)).toEqual(['9001']);
    expect(t.ids.recent.get('6000')).toBe('9001');
  });

  it('an id the engine refused outright can be sent again under the same id', async () => {
    let refuse = true;
    const ids = { last: 0, recent: new Map<string, string>() };
    const queued: string[] = [];
    const submission = createMessageSubmission({
      clock: createClientIdClock({ now: () => 5_000, last: 0 }),
      ids,
      recentLimit: RECENT_REQUESTS,
      queue: async (entry, refused) => {
        if (refuse) { refuse = false; refused(); throw new StorageFull(); }
        queued.push(entry.clientMsgId);
        return true;
      },
    });
    const clientMsgId = submission.newId();
    await expect(submission.send({ clientMsgId, convId: 1, body: 'hello' })).rejects.toBeInstanceOf(StorageFull);
    expect(ids.recent.has(clientMsgId)).toBe(false);
    await expect(submission.send({ clientMsgId, convId: 1, body: 'hello' })).resolves.toEqual({ clientMsgId });
    expect(queued).toEqual([clientMsgId]);
  });
});
