import { afterEach, describe, expect, it, vi } from 'vitest';
import { DalError, openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openPersistenceHarness as openDalStore } from '../../helpers/persistence-harness';
import { createLogger } from '../../../src/platform/logger';
import { ChatSnapshot, type StoredMessage } from '../../../src/shared/ipc/dal';
import { MAX_DAL_CONVS } from '../../../src/shared/limits';
import { createPortClient, type PortClient, type PortEnd } from '../../../src/shared/ipc/port-client';
import type { PortRequest } from '../../../src/shared/ipc/port-frame';
import { openDalLink, type DalLink } from '../../helpers/dal-link';

const REQ = '99999999-0000-4000-8000-0000000000aa';
const msg = (convId: number, seq: number): StoredMessage => ({ convId, serverId: seq, serverMsgId: `s${seq}`, sender: 'alice', body: `b${seq}`, ts: seq });

let links: DalLink[] = [];
afterEach(() => {
  for (const l of links) l.close();
  links = [];
});
const link = () => {
  const l = openDalLink();
  links.push(l);
  return l;
};

function logs() {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: createLogger([(l) => lines.push(JSON.parse(l) as Record<string, unknown>)]) };
}

function scripted(answer: (channel: string, payload: unknown) => Record<string, unknown>, opts: { hold?: (channel: string, payload: unknown) => Promise<void> | undefined; failPost?: (channel: string) => boolean } = {}) {
  const requests: PortRequest[] = [];
  let listener: (event: { data: unknown }) => void = () => undefined;
  const end: PortEnd = {
    postMessage: (m) => {
      const req = m as PortRequest;
      if (opts.failPost?.(req.channel)) throw new Error('port is closed');
      requests.push(req);
      const { correlationId, payload } = req.envelope as { correlationId: string; payload: unknown };
      void Promise.resolve(opts.hold?.(req.channel, payload)).then(() => listener({ data: { id: req.id, result: { ...answer(req.channel, payload), correlationId } } }));
    },
    addEventListener: (_t, l) => (listener = l),
    start: () => undefined,
    close: () => undefined,
  };
  const client: PortClient = createPortClient({ requestPort: async () => true, unavailable: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' } });
  client.attach(end);
  return { client, requests, end };
}

const refused = { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true } };
const empty: ChatSnapshot = { convs: [], outbox: [], lastClientId: 0, recentRequests: [] };

describe('dal store', () => {
  it('returns detached load snapshots and commits append metadata from its captured batch', async () => {
    const t = scripted((channel) => {
      if (channel === 'dal:appendPage') return { ok: true, data: { stored: 1 } };
      return { ok: true, data: { ...empty, convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 }] } };
    });
    const store = await openChatPersistence(t.client, logs().log);
    const first = await store.load();
    first.convs.get(1)!.cursor = 99;
    const second = await store.load();
    expect(second.convs.get(1)?.cursor).toBe(2);
    const result = await store.append({ batchId: 4, generation: 3, observedConversationRevision: 7, convId: 1, messages: [msg(1, 3)], proposed: { cursor: 3, lastSeq: 3, readSeq: 0 } });
    expect(result).toEqual({ batchId: 4, generation: 3, observedConversationRevision: 7, ok: true, committed: { cursor: 3, lastSeq: 3, readSeq: 0 } });
    expect(t.requests.at(-1)?.envelope).toMatchObject({ payload: { meta: { cursor: 3, lastSeq: 3 } } });
  });

  it('forwards a detached save snapshot without owning cursor recovery policy', async () => {
    let releaseAppend!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const t = scripted((channel) => {
      if (channel === 'dal:appendPage') return { ok: true, data: { stored: 1 } };
      if (channel === 'dal:saveState') return { ok: true, data: { saved: true } };
      return { ok: true, data: { ...empty, convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }] } };
    }, { hold: (channel) => channel === 'dal:appendPage' ? gate : undefined });
    const store = await openChatPersistence(t.client, logs().log);
    const stale = await store.load();
    const append = store.append({ batchId: 1, generation: 1, observedConversationRevision: 2, convId: 1, messages: [msg(1, 2)], proposed: { cursor: 2, lastSeq: 2, readSeq: 0 } });
    const save = store.save(stale);
    releaseAppend();
    expect((await append).ok).toBe(true);
    expect(await save).toEqual({ ok: true });
    const saveRequest = t.requests.find((request) => request.channel === 'dal:saveState');
    expect(saveRequest?.envelope).toMatchObject({ payload: { convs: [{ convId: 1, cursor: 1, lastSeq: 1 }] } });
  });
  it('maps a bounded append batch to the strict DAL contract', async () => {
    const t = scripted((channel) => channel === 'dal:appendPage' ? { ok: true, data: { stored: 100 } } : { ok: true, data: { ...empty } });
    const store = await openChatPersistence(t.client, logs().log);
    const result = await store.append({ batchId: 5, generation: 1, observedConversationRevision: 8, convId: 1, messages: Array.from({ length: 100 }, (_, index) => msg(1, index + 1)), proposed: { cursor: 100, lastSeq: 100, readSeq: 0 } });
    expect(result.ok).toBe(true);
    const pages = t.requests.filter((request) => request.channel === 'dal:appendPage');
    expect(pages).toHaveLength(1);
    expect((pages[0]?.envelope as { payload: { meta: Record<string, unknown>; messages: unknown[] } }).payload).toEqual(
      { convId: 1, meta: { convId: 1, cursor: 100, lastSeq: 100, readSeq: 0 }, messages: expect.any(Array) },
    );
    expect(pages[0]?.envelope).not.toHaveProperty('payload.meta.above');
  });
  it('a saved cursor counts as on disk: a page refused after a save puts the conversation back at the saved cursor, never an older one', async () => {
    let refuse = false;
    const t = scripted((channel) => {
      if (channel === 'dal:appendPage' && refuse) return refused;
      if (channel === 'dal:appendPage') return { ok: true, data: { stored: 1 } };
      if (channel === 'dal:saveState') return { ok: true, data: { saved: true } };
      return { ok: true, data: { ...empty, convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 }] } };
    });
    const store = await openDalStore(t.client, logs().log);
    const c = store.convs.get(1)!;
    c.cursor = 5;
    c.lastSeq = 5;
    expect(await store.saveState()).toBe(true);
    refuse = true;
    store.appendMessage(msg(1, 6));
    await store.flush();
    expect(c.cursor).toBe(5);
  });

  it('saveState sends at most MAX_DAL_CONVS conversations and warns, so a server that names more can never block the outbox and ids', async () => {
    const t = scripted((channel, payload) => {
      if (channel !== 'dal:saveState') return { ok: true, data: empty };
      return ChatSnapshot.safeParse(payload).success ? { ok: true, data: { saved: true } } : { ok: false, error: { code: 'E_VALIDATION', message: 'bad snapshot', retryable: false } };
    });
    const { log, lines } = logs();
    const store = await openDalStore(t.client, log);
    for (let id = 1; id <= MAX_DAL_CONVS + 5; id += 1) store.convs.set(id, { cursor: id, lastSeq: id, readSeq: 0, above: new Set() });
    store.outbox.set('1700000000005', { clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, state: 'pending' });
    store.ids.last = 1_700_000_000_005;
    expect(await store.saveState()).toBe(true);
    const sent = t.requests.find((r) => r.channel === 'dal:saveState')!.envelope as { payload: ChatSnapshot };
    expect(sent.payload.convs).toHaveLength(MAX_DAL_CONVS);
    expect(sent.payload.convs[0]).toEqual({ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 });
    expect(sent.payload.outbox).toHaveLength(1);
    expect(sent.payload.lastClientId).toBe(1_700_000_000_005);
    expect(lines.filter((l) => l['event'] === 'chat.convs_capped')).toEqual([expect.objectContaining({ dropped: 5, cap: MAX_DAL_CONVS })]);
  });

  it('loads convs, outbox and ids from dal:load', async () => {
    const snapshot: ChatSnapshot = {
      convs: [{ convId: 1, cursor: 4, lastSeq: 6, readSeq: 2 }],
      outbox: [{ clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, state: 'pending' }],
      lastClientId: 1_700_000_000_001,
      recentRequests: [[REQ, '1700000000003']],
    };
    const t = scripted(() => ({ ok: true, data: snapshot }));
    const store = await openDalStore(t.client, logs().log);
    expect(store.convs.get(1)).toEqual({ cursor: 4, lastSeq: 6, readSeq: 2, above: new Set() });
    expect([...store.outbox.values()]).toEqual(snapshot.outbox);
    expect(store.ids.recent).toEqual(new Map([[REQ, '1700000000003']]));
    expect(store.ids.last).toBe(1_700_000_000_005);
  });

  it('batches appends per conversation into one dal:appendPage with that conversation state', async () => {
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : { ok: true, data: { stored: 1 } }));
    const store = await openDalStore(t.client, logs().log);
    store.convs.set(1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
    store.convs.set(2, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
    store.appendMessage(msg(1, 1));
    store.appendMessage(msg(2, 1));
    store.appendMessage(msg(1, 2));
    Object.assign(store.convs.get(1)!, { cursor: 2, lastSeq: 2 });
    Object.assign(store.convs.get(2)!, { cursor: 1, lastSeq: 1, readSeq: 1 });
    await store.flush();
    const pages = t.requests.filter((r) => r.channel === 'dal:appendPage').map((r) => (r.envelope as { payload: unknown }).payload);
    expect(pages).toEqual([
      { convId: 1, messages: [msg(1, 1), msg(1, 2)], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 } },
      { convId: 2, messages: [msg(2, 1)], meta: { convId: 2, cursor: 1, lastSeq: 1, readSeq: 1 } },
    ]);
  });

  it('a refused page logs chat.append_failed and resets the conversation to what is persisted, for SYNC to refill', async () => {
    let refuse = false;
    const snapshot: ChatSnapshot = { ...empty, convs: [{ convId: 1, cursor: 3, lastSeq: 3, readSeq: 1 }] };
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: snapshot } : refuse ? refused : { ok: true, data: { stored: 1 } }));
    const l = logs();
    const store = await openDalStore(t.client, l.log);
    const c = store.convs.get(1)!;

    store.appendMessage(msg(1, 4));
    Object.assign(c, { cursor: 4, lastSeq: 4 });
    await store.flush();
    expect(c).toMatchObject({ cursor: 4, lastSeq: 4 });

    refuse = true;
    store.appendMessage(msg(1, 5));
    store.appendMessage(msg(1, 7));
    Object.assign(c, { cursor: 5, lastSeq: 7, readSeq: 5 });
    c.above.add(7);
    await store.flush();
    expect(store.convs.get(1)).toBe(c);
    expect(c).toEqual({ cursor: 4, lastSeq: 7, readSeq: 5, above: new Set() });
    expect(l.lines.filter((x) => x.event === 'chat.append_failed')).toEqual([expect.objectContaining({ convId: 1, count: 2, code: 'E_DB_UNAVAILABLE' })]);
  });

  it('saveState round-trips through dal:saveState and flush waits for appends and saves', async () => {
    const l = link();
    const store = await openDalStore(l.client, logs().log);
    store.convs.set(1, { cursor: 2, lastSeq: 2, readSeq: 1, above: new Set() });
    store.appendMessage(msg(1, 1));
    store.appendMessage(msg(1, 2));
    store.outbox.set('1700000000007', { clientMsgId: '1700000000007', convId: 1, body: 'queued', ts: 3, state: 'uploading', attachment: { source: store.sources.register('/a.png'), name: 'a.png', size: 5, mime: 'image/png' } });
    store.ids.last = 1_700_000_000_007;
    store.ids.recent.set(REQ, '1700000000007');
    void store.saveState();
    await store.flush();

    const reopened = await openDalStore(l.client, logs().log);
    expect(reopened.convs.get(1)).toEqual({ cursor: 2, lastSeq: 2, readSeq: 1, above: new Set() });
    const restoredAttachment = reopened.outbox.get('1700000000007')!.attachment!;
    expect(restoredAttachment).not.toHaveProperty('path');
    expect(reopened.sources.resolve(restoredAttachment.source)).toBe('/a.png');
    expect(restoredAttachment).toMatchObject({ name: 'a.png', size: 5, mime: 'image/png' });
    expect(reopened.ids.last).toBe(1_700_000_000_007);
    expect(reopened.ids.recent).toEqual(new Map([[REQ, '1700000000007']]));
  });

  it('saveState resolves false and logs chat.state_save_failed when refused', async () => {
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : refused));
    const l = logs();
    const store = await openDalStore(t.client, l.log);
    expect(await store.saveState()).toBe(false);
    expect(l.lines.some((x) => x.event === 'chat.state_save_failed' && x.code === 'E_DB_UNAVAILABLE')).toBe(true);
  });

  it('saveState sends only the last RECENT_REQUESTS request keys', async () => {
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : { ok: true, data: { saved: true } }));
    const store = await openDalStore(t.client, logs().log);
    for (let i = 0; i < 70; i++) store.ids.recent.set(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, String(i + 1));
    expect(await store.saveState()).toBe(true);
    const sent = t.requests.find((r) => r.channel === 'dal:saveState')!;
    const keys = (sent.envelope as { payload: ChatSnapshot }).payload.recentRequests;
    expect(keys).toHaveLength(64);
    expect(keys[0]![1]).toBe('7');
  });

  it('openDalStore throws when load answers E_DB_UNAVAILABLE', async () => {
    const t = scripted(() => refused);
    const err = await openDalStore(t.client, logs().log).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DalError);
    expect((err as DalError).code).toBe('E_DB_UNAVAILABLE');
  });

  it('page meta is the conversation state when the batch was taken, not after earlier pages awaited', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const t = scripted(
      (channel) => (channel === 'dal:load' ? { ok: true, data: empty } : { ok: true, data: { stored: 1 } }),
      {
        hold: (channel) => {
          if (channel !== 'dal:appendPage' || !first) return undefined;
          first = false;
          return gate;
        },
      },
    );
    const store = await openDalStore(t.client, logs().log);
    store.convs.set(1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
    store.convs.set(2, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
    store.appendMessage(msg(1, 1));
    store.appendMessage(msg(2, 1));
    Object.assign(store.convs.get(1)!, { cursor: 1, lastSeq: 1 });
    Object.assign(store.convs.get(2)!, { cursor: 1, lastSeq: 1 });
    const flushed = store.flush();
    await vi.waitFor(() => expect(t.requests.some((r) => r.channel === 'dal:appendPage')).toBe(true));
    store.appendMessage(msg(2, 2));
    Object.assign(store.convs.get(2)!, { cursor: 2, lastSeq: 2 });
    release();
    await flushed;
    await store.flush();
    const metas = t.requests.filter((r) => r.channel === 'dal:appendPage').map((r) => (r.envelope as { payload: { meta: unknown } }).payload.meta);
    expect(metas).toEqual([
      { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 },
      { convId: 2, cursor: 1, lastSeq: 1, readSeq: 0 },
      { convId: 2, cursor: 2, lastSeq: 2, readSeq: 0 },
    ]);
  });

  it('a call that throws is a refused page, and later appends and saves still go out', async () => {
    let broken = false;
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : channel === 'dal:saveState' ? { ok: true, data: { saved: true } } : { ok: true, data: { stored: 1 } }), { failPost: () => broken });
    const l = logs();
    const store = await openDalStore(t.client, l.log);
    store.convs.set(1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
    broken = true;
    store.appendMessage(msg(1, 1));
    Object.assign(store.convs.get(1)!, { cursor: 1, lastSeq: 1 });
    await store.flush();
    expect(store.convs.get(1)).toEqual({ cursor: 0, lastSeq: 1, readSeq: 0, above: new Set() });
    expect(l.lines.filter((x) => x.event === 'chat.append_failed')).toEqual([expect.objectContaining({ convId: 1, count: 1, code: 'E_DB_UNAVAILABLE' })]);

    broken = false;
    t.client.attach(t.end);
    store.appendMessage(msg(1, 1));
    Object.assign(store.convs.get(1)!, { cursor: 1, lastSeq: 1 });
    expect(await store.saveState()).toBe(true);
    await store.flush();
    expect(t.requests.filter((r) => r.channel === 'dal:appendPage')).toHaveLength(1);
  });

  describe('a batch larger than one page, arriving out of order', () => {
    const order = [500, ...Array.from({ length: 199 }, (_, i) => i + 1), ...Array.from({ length: 300 }, (_, i) => i + 200)];
    const feed = (store: Awaited<ReturnType<typeof openDalStore>>) => {
      store.convs.set(1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() });
      for (const seq of order) store.appendMessage(msg(1, seq));
      Object.assign(store.convs.get(1)!, { cursor: 500, lastSeq: 500, readSeq: 3 });
    };
    const metas = (t: ReturnType<typeof scripted>) =>
      t.requests.filter((r) => r.channel === 'dal:appendPage').map((r) => (r.envelope as { payload: { meta: unknown } }).payload.meta);

    it('only the last page moves the stored cursor; earlier pages carry what was already stored', async () => {
      const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : { ok: true, data: { stored: 1 } }));
      const store = await openDalStore(t.client, logs().log);
      feed(store);
      await store.flush();
      expect(metas(t)).toEqual([
        { convId: 1, cursor: 0, lastSeq: 0, readSeq: 0 },
        { convId: 1, cursor: 0, lastSeq: 0, readSeq: 0 },
        { convId: 1, cursor: 500, lastSeq: 500, readSeq: 3 },
      ]);
    });

    it('all pages stored: the persisted cursor is the snapshot', async () => {
      const l = link();
      const store = await openDalStore(l.client, logs().log);
      feed(store);
      await store.flush();
      const reopened = await openDalStore(l.client, logs().log);
      expect(reopened.convs.get(1)).toEqual({ cursor: 500, lastSeq: 500, readSeq: 3, above: new Set() });
    });

    it('a refused page leaves the stored cursor where it was, sends no later page, and resets the conversation', async () => {
      let pages = 0;
      const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : ++pages === 2 ? refused : { ok: true, data: { stored: 1 } }));
      const l = logs();
      const store = await openDalStore(t.client, l.log);
      feed(store);
      await store.flush();
      expect(metas(t)).toHaveLength(2);
      expect(metas(t).every((m) => (m as { cursor: number }).cursor === 0)).toBe(true);
      expect(store.convs.get(1)).toEqual({ cursor: 0, lastSeq: 500, readSeq: 3, above: new Set() });
      expect(l.lines.filter((x) => x.event === 'chat.append_failed')).toEqual([expect.objectContaining({ convId: 1, count: 200, code: 'E_DB_UNAVAILABLE' })]);
    });
  });
});
