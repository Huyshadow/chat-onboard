import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from '../../../src/chat/adapters/server/client';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import type { FromChat } from '../../../src/chat/adapters/port/port-protocol';
import { createChatRuntime, STORE_RETRY_MS, type ChatRuntimeDeps } from '../../../src/chat/runtime';
import type { ChatPersistence, PersistenceSnapshot } from '../../../src/chat/application/persistence';
import type { AppendResult } from '../../../src/chat/application/persistence';
import { DAL_PORT_ID, fakeDalPort } from '../../helpers/fake-dal-port';
import { createLogger } from '../../../src/platform/logger';
import { fakePort } from '../../helpers/fake-port';
import { createPortAsk } from '../../helpers/port-ask';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { READY_WAIT_MS } from '../../../src/chat/session-wiring';
import { ackOne, sendItemsOf } from '../../helpers/send-batch';
import { fakeDifference, memorySync, pushOf } from '../../helpers/memory-sync';

const CID = '99999999-0000-4000-8000-000000000001';
// v1/2: the Page mints client_msg_id; these ops carry one as the renderer would.
const CMID = '1792487376881';

const IDENTITY = { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }] } as const;

function memoryStore() {
  const initial: PersistenceSnapshot = { convs: new Map(), outbox: new Map(), ids: { last: 0, recent: new Map() } };
  return {
    ...initial,
    load: async () => initial,
    append: vi.fn(async (batch): Promise<AppendResult> => ({ ...batch, ok: true, committed: { ...batch.proposed } })),
    save: vi.fn(async (_snapshot): Promise<{ ok: true } | { ok: false }> => ({ ok: true })),
    flush: vi.fn(async (): Promise<void> => undefined),
    ...memorySync(),
  } satisfies ChatPersistence & PersistenceSnapshot;
}

function clonePersistence(snapshot: PersistenceSnapshot): PersistenceSnapshot {
  return {
    convs: new Map([...snapshot.convs].map(([id, state]) => [id, { ...state }])),
    outbox: new Map([...snapshot.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
    ids: { last: snapshot.ids.last, recent: new Map(snapshot.ids.recent) },
  };
}

function setup(opts: { now?: () => number; store?: ReturnType<typeof memoryStore>; gate?: Promise<void>; statFile?: (file: string) => Promise<{ isFile(): boolean; size: number }>; timeoutSignal?: (ms: number) => AbortSignal; media?: Pick<ChatRuntimeDeps, 'createMediaClient' | 'upload' | 'hashFile'> } = {}) {
  const posts: FromChat[] = [];
  const lines: string[] = [];
  let client!: ClientOptions;
  const clients: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
  const stores: ReturnType<typeof memoryStore>[] = [];
  const sent: { type: number; payload: unknown }[] = [];
  const difference = fakeDifference();
  const openStore = vi.fn(async () => {
    await opts.gate;
    const store = opts.store ?? memoryStore();
    stores.push(store);
    return store;
  });
  const runtime = createChatRuntime({
    post: (m) => posts.push(m),
    log: createLogger([(l) => lines.push(l)]),
    openStore,
    ...(opts.now && { now: opts.now }),
    ...(opts.statFile && { statFile: opts.statFile }),
    ...(opts.timeoutSignal && { timeoutSignal: opts.timeoutSignal }),
    ...opts.media,
    createDifference: () => difference,
    createClient: (opts) => {
      client = opts;
      const made = { start: vi.fn(), stop: vi.fn() };
      clients.push(made);
      return { ...made, reconnectNow: vi.fn(), send: (type, payload) => (sent.push({ type, payload }), true) };
    },
  });
  const settle = async () => {
    // Port dispatch can schedule a coalesced SEND_BATCH while settling the command.
    for (let i = 0; i < 2; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const replies = () => posts.filter((p): p is Extract<FromChat, { type: 'reply' }> => p.type === 'reply');
  const start = async (dal = fakeDalPort()) => {
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [dal.end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    await settle();
    client.onState('syncing', 'cs-1');
    client.engine.onConnected();
    await settle();
  };
  const ask = createPortAsk(runtime, posts, CID);
  const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { runtime, ask, posts, sent, openStore, stores, clients, settle, replies, start, logs, client: () => client, difference };
}

describe('chat runtime', () => {
  it('reports offline and logs when the store cannot be opened, and keeps answering', async () => {
    const posts: FromChat[] = [];
    const lines: string[] = [];
    const runtime = createChatRuntime({
      post: (m) => posts.push(m),
      log: createLogger([(l) => lines.push(l)]),
      openStore: () => Promise.reject(new Error('no store')),
    });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toContainEqual({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).some((l) => l.event === 'chat.store_unavailable')).toBe(true);
    runtime.handle({ type: 'request', correlationId: CID, requestId: 'r1', op: { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file: { path: '/f/a.png', name: 'a.png', size: 1, mime: 'image/png' } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts.at(-1)).toMatchObject({ type: 'reply', requestId: 'r1', ok: false });
  });

  it('dials the identity\'s servers in order', async () => {
    const t = setup();
    await t.start();
    expect(t.client().servers).toEqual([{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }]);
  });

  it('asks main for a token and resolves with the one it sends back', async () => {
    const t = setup();
    await t.start();
    const token = t.client().getToken();
    expect(t.posts.filter((p) => p.type === 'tokenRequest')).toEqual([{ type: 'tokenRequest', id: 1 }]);
    t.runtime.handle({ type: 'token', id: 1, token: 'access-1' });
    await expect(token).resolves.toBe('access-1');
  });

  it('answers concurrent token requests by id, in any order', async () => {
    const t = setup();
    await t.start();
    const first = t.client().getToken();
    const second = t.client().getToken();
    t.runtime.handle({ type: 'token', id: 2, token: 'b' });
    t.runtime.handle({ type: 'token', id: 1, token: 'a' });
    await expect(Promise.all([first, second])).resolves.toEqual(['a', 'b']);
  });

  it('rejects with the code main names, so the client can tell session_ended from a transient failure', async () => {
    const t = setup();
    await t.start();
    const ended = t.client().getToken();
    t.runtime.handle({ type: 'tokenError', id: 1, code: 'session_ended' });
    await expect(ended).rejects.toMatchObject({ code: 'session_ended' });
    const offline = t.client().getToken();
    t.runtime.handle({ type: 'tokenError', id: 2, code: 'unavailable' });
    await expect(offline).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('ignores a token for a request it never made', async () => {
    const t = setup();
    await t.start();
    t.runtime.handle({ type: 'token', id: 99, token: 'stray' });
    expect(t.logs().some((l) => l.event === 'chat.bad_message')).toBe(false);
  });

  it('answers E_CHAT_NOT_CONFIGURED before start', async () => {
    const t = setup();
    t.ask('r1', { op: 'markRead', convId: 1 });
    await t.settle();
    expect(t.replies()).toEqual([{ type: 'reply', requestId: 'r1', ok: false, code: 'E_CHAT_NOT_CONFIGURED' }]);
  });

  it('ignores a malformed message from main', async () => {
    const t = setup();
    t.runtime.handle({ type: 'start', identity: { user: 'Bob!', device: 'pc', servers: [{ host: '10.0.0.5', port: 7001 }] } });
    await t.settle();
    expect(t.posts).toEqual([]);
  });

  it('reports the node and online state', async () => {
    const t = setup();
    await t.start();
    expect(t.posts.filter((p) => p.type === 'status').at(-1)).toEqual({ type: 'status', state: 'online', node: 'cs-1', pending: 0, mediaBase: null });
  });

  it('no longer answers conversations, messages or mediaInfo (schema refuses them)', async () => {
    const t = setup();
    await t.start();
    for (const [requestId, op] of [
      ['c', { op: 'conversations' }],
      ['m', { op: 'messages', convId: 1, limit: 10 }],
      ['i', { op: 'mediaInfo', mediaId: '00000000-0000-4000-8000-000000000000' }],
    ] as const) {
      t.runtime.handle({ type: 'request', correlationId: CID, requestId, op });
      await t.settle();
    }
    expect(t.replies()).toEqual([]);
    expect(t.logs().filter((l) => l.event === 'chat.bad_message')).toHaveLength(3);
  });

  it('holds start until the DAL port arrives, then opens the store and dials', async () => {
    const t = setup();
    t.runtime.handle({ type: 'start', identity: IDENTITY });
    await t.settle();
    expect(t.openStore).not.toHaveBeenCalled();
    expect(t.client()).toBeUndefined();
    expect(t.posts).toEqual([{ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null }]);
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledOnce();
    expect(t.client()).toBeDefined();
    expect(t.posts.at(-1)).toEqual({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
    expect(t.clients[0]!.start).toHaveBeenCalledOnce();
  });

  it('opens nothing for a dalPort that arrives before any start', async () => {
    const t = setup();
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await t.settle();
    expect(t.openStore).not.toHaveBeenCalled();
    expect(t.posts).toEqual([]);
  });

  it('when the DAL port closes it stops the session, reports offline, and restarts on the next port', async () => {
    const first = fakeDalPort();
    const t = setup();
    await t.start(first);
    expect(t.openStore).toHaveBeenCalledTimes(1);
    const store = t.stores[0]!;
    store.flush.mockClear();
    t.posts.length = 0;

    first.drop();
    await t.settle();
    expect(t.clients[0]!.stop).toHaveBeenCalledOnce();
    expect(store.flush).toHaveBeenCalledOnce();
    expect(t.posts).toEqual([{ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null }]);
    t.ask('r1', { op: 'markRead', convId: 1 });
    await t.settle();
    expect(t.replies()).toEqual([{ type: 'reply', requestId: 'r1', ok: false, code: 'E_CHAT_UNAVAILABLE' }]);
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:markRead', { convId: 1 });
    await t.settle();
    expect(p.replies[0]!.result).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding', retryable: true }, correlationId: CID });

    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(2);
    expect(t.stores[1]).not.toBe(store);
    expect(t.clients).toHaveLength(2);
    expect(t.clients[1]!.start).toHaveBeenCalledOnce();
  });

  it('ignores the close of a DAL port that a newer port already replaced', async () => {
    const old = fakeDalPort();
    const t = setup();
    await t.start(old);
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(2);
    t.posts.length = 0;
    old.drop();
    await t.settle();
    expect(t.clients[1]!.stop).not.toHaveBeenCalled();
    expect(t.posts).toEqual([]);
  });

  it('does not restart after stop when a new DAL port arrives', async () => {
    const t = setup();
    await t.start();
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(1);
  });

  it('status carries the media base from HELLO_OK and null when offline', async () => {
    const t = setup();
    await t.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:7002');
    expect(t.posts.filter((p) => p.type === 'status').at(-1)).toMatchObject({ state: 'syncing', mediaBase: 'http://127.0.0.1:7002' });
    t.client().onState('offline', null);
    expect(t.posts.filter((p) => p.type === 'status').at(-1)).toEqual({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
  });

  it('answers send, markRead, retry, discard and attach through the engine', async () => {
    const t = setup({ now: () => 7_000 });
    await t.start();
    const ask = async (requestId: string, op: Record<string, unknown>) => {
      t.ask(requestId, op);
      await t.settle();
      return t.replies().find((r) => r.requestId === requestId);
    };
    expect(await ask('s', { op: 'send', convId: 1, body: 'hi', clientMsgId: '7000', ts: 7000 })).toMatchObject({ ok: true, data: { clientMsgId: '7000' } });
    expect([...t.client().engine.outbox.keys()]).toEqual(['7000']);
    expect(await ask('m', { op: 'markRead', convId: 1 })).toMatchObject({ ok: true, data: { readSeq: 0 } });
    expect(await ask('r', { op: 'retry', clientMsgId: '7000' })).toMatchObject({ ok: true, data: { retried: false } });
    expect(await ask('d', { op: 'discard', clientMsgId: '7000' })).toMatchObject({ ok: true, data: { discarded: false } });
    expect(t.client().engine.outbox.size).toBe(1);
    const file = { path: '/nope/x.png', name: 'x.png', size: 10, mime: 'image/png' };
    expect(await ask('a', { op: 'attach', convId: 1, body: '', clientMsgId: '7001', ts: 7001, file })).toMatchObject({ ok: false, code: 'E_MEDIA_UNAVAILABLE' });
  });
});

describe('chat runtime client ids (v1/2: minted in the Page)', () => {
  const send = (t: ReturnType<typeof setup>, requestId: string, clientMsgId = '5000') =>
    t.ask(requestId, { op: 'send', convId: 1, body: 'hi', clientMsgId, ts: Number(clientMsgId) });
  const sends = (t: ReturnType<typeof setup>) => sendItemsOf(t.sent);

  it('answers a repeated id with the same id and sends once', async () => {
    const t = setup({ now: () => 5_000 });
    await t.start();
    send(t, 'a');
    send(t, 'b');
    await t.settle();
    expect(t.replies().map((r) => (r.data as { clientMsgId: string }).clientMsgId)).toEqual(['5000', '5000']);
    expect(sends(t)).toHaveLength(1);
  });

  it('a failed outbox save still sends and answers ok: the row stays in memory (proposal case 1); a retry reuses the id', async () => {
    const store = memoryStore();
    let failNextSave = false;
    store.save.mockImplementation(async () => {
      if (!failNextSave) return { ok: true };
      failNextSave = false;
      return { ok: false };
    });
    const t = setup({ now: () => 5_000, store });
    await t.start();

    failNextSave = true;
    send(t, 'first');
    await t.settle();
    expect(t.replies()[0]).toMatchObject({ ok: true, data: { clientMsgId: '5000' } });
    expect(sends(t).map((p) => p.client_msg_id)).toEqual(['5000']);
    expect(t.client().engine.outbox.has('5000')).toBe(true);
    expect(t.client().engine.notSaved('5000')).toBe(true);

    send(t, 'retry');
    await t.settle();
    expect(t.replies()[1]).toMatchObject({ ok: true, data: { clientMsgId: '5000' } });
    expect(sends(t).map((p) => p.client_msg_id)).toEqual(['5000']);
  });

  it('recovers an ACKed message through getDifference after its save and the outbox save fail', async () => {
    let disk: PersistenceSnapshot = { convs: new Map(), outbox: new Map(), ids: { last: 0, recent: new Map() } };
    let failApply = false;
    let failSave = false;
    const store = memoryStore();
    store.load = async () => clonePersistence(disk);
    const applyUpdates = store.applyUpdates;
    store.applyUpdates = async (page) => {
      if (failApply) {
        failApply = false;
        throw new Error('disk');
      }
      return applyUpdates(page);
    };
    store.save.mockImplementation(async (snapshot) => {
      if (failSave) {
        failSave = false;
        return { ok: false };
      }
      disk = clonePersistence(snapshot);
      return { ok: true };
    });
    const t = setup({ now: () => 5_000, store });
    await t.start();

    send(t, 'first');
    await t.settle();
    failApply = true;
    failSave = true;
    t.client().engine.handle(FrameType.AckBatch, ackOne(1, { client_msg_id: '5000', server_msg_id: 'srv-1', server_id: 1, ts: 5_010, pts: 1, pts_count: 1 }));
    await t.settle();
    // Neither the row nor the outbox removal reached the disk, and pts did not move past it.
    expect(disk.outbox.has('5000')).toBe(true);
    expect(await store.loadPts()).toBe(0);

    t.runtime.handle({ type: 'stop' });
    await t.settle();
    // The next session's catch-up brings the row the server has (this page names no client_msg_id, so the row is not
    // matched and goes out again after catch-up, with the same id: the server's dedupe answers it).
    t.difference.pages.push({ updates: [{ pts: 1, ptsCount: 1, kind: 'message', convId: 1, serverId: 1,
      message: { convId: 1, serverId: 1, serverMsgId: 'srv-1', sender: 'bob', body: 'hi', ts: 5_010 } }], pts: 1, more: false, receipts: [] });
    await t.start();
    expect(store.pages.at(-1)!.messages).toEqual([expect.objectContaining({ convId: 1, serverId: 1, serverMsgId: 'srv-1' })]);
    expect(await store.loadPts()).toBe(1);
    await t.settle();
    expect(sends(t).map((item) => item.client_msg_id)).toEqual(['5000', '5000']);
  });

  it('keeps the id and ts the Page gave it', async () => {
    const t = setup({ now: () => 1_000 });
    await t.start();
    send(t, 'a', '5000');
    await t.settle();
    expect(t.client().engine.outbox.get('5000')).toMatchObject({ clientMsgId: '5000', ts: 5_000 });
    expect(sends(t).map((p) => p.client_msg_id)).toEqual(['5000']);
  });
});

describe('chat runtime crash recovery (v1/2 Task 9)', () => {
  const entry = (clientMsgId: string, convId = 1) => ({ clientMsgId, convId, body: `m${clientMsgId}`, ts: Number(clientMsgId), state: 'pending' as const });
  const ready = (posts: FromChat[]) => posts.filter((p): p is Extract<FromChat, { type: 'engineReady' }> => p.type === 'engineReady');

  it('ENGINE_READY carries unsent ordered by id and last = max(DB, server)', async () => {
    const store = memoryStore();
    store.load = async () => ({ convs: new Map(), outbox: new Map([['1000000000300', entry('1000000000300', 2)], ['999999999', entry('999999999')], ['1000000000200', entry('1000000000200')]]), ids: { last: 0, recent: new Map() } });
    const t = setup({ now: () => 1_000_000_000_000, store });
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    t.runtime.handle({ type: 'start', identity: IDENTITY });
    await t.settle();
    // Nothing before HELLO_OK (R11 waits up to READY_WAIT_MS for it).
    expect(ready(t.posts)).toEqual([]);
    t.client().onState('syncing', 'cs-1');
    t.client().engine.onConnected({ serverTs: 1_000_000_000_500, lastClientMsgId: '1000000000900' });
    await t.settle();
    expect(ready(t.posts)).toEqual([{
      type: 'engineReady', last: 1_000_000_000_900, serverOffset: 500,
      unsent: [
        { clientMsgId: '999999999', convId: 1, status: 'pending' },
        { clientMsgId: '1000000000200', convId: 1, status: 'pending' },
        { clientMsgId: '1000000000300', convId: 2, status: 'pending' },
      ],
    }]);
    // The DB's own highest id wins when the server knows less (its log was pruned, or the rows never reached it).
    const u = setup({ now: () => 1_000_000_000_000, store });
    u.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    u.runtime.handle({ type: 'start', identity: IDENTITY });
    await u.settle();
    u.client().onState('syncing', 'cs-1');
    u.client().engine.onConnected({ serverTs: 1_000_000_000_500, lastClientMsgId: '5' });
    await u.settle();
    expect(ready(u.posts)[0]!.last).toBe(1_000_000_000_300);
  });

  it('offline, ENGINE_READY goes after READY_WAIT_MS with last = max(DB, now + saved offset) (R11)', async () => {
    vi.useFakeTimers();
    try {
      const store = memoryStore();
      await store.saveServerOffset(250);
      const t = setup({ now: () => 2_000_000_000_000, store });
      t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
      t.runtime.handle({ type: 'start', identity: IDENTITY });
      await vi.advanceTimersByTimeAsync(READY_WAIT_MS - 1);
      expect(ready(t.posts)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ready(t.posts)).toEqual([{ type: 'engineReady', last: 2_000_000_000_250, serverOffset: 250, unsent: [] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('same id never sent twice with different content', async () => {
    const t = setup({ now: () => 5_000 });
    await t.start();
    t.ask('a', { op: 'send', convId: 1, body: 'hi', clientMsgId: '5000', ts: 5000 });
    await t.settle();
    t.ask('b', { op: 'send', convId: 1, body: 'not hi', clientMsgId: '5000', ts: 5000 });
    await t.settle();
    expect(t.replies().map((r) => r.ok)).toEqual([true, false]);
    expect(sendItemsOf(t.sent).map((i) => [i.client_msg_id, i.body])).toEqual([['5000', 'hi']]);
    expect(t.client().engine.outbox.get('5000')?.body).toBe('hi');
  });
});

describe('chat runtime send stages', () => {
  it('logs every stage of a send under its client id, and never the body', async () => {
    const t = setup({ now: () => 5_000 });
    await t.start();
    t.ask('r', { op: 'send', convId: 1, body: 'secret words', clientMsgId: '5000', ts: 5000 });
    await t.settle();
    t.client().engine.handle(FrameType.AckBatch, ackOne(1, { client_msg_id: '5000', server_msg_id: 'srv', server_id: 3, ts: 5_010 }));
    const stages = t.logs().filter((l) => l.event === 'chat.send_stage');
    expect(stages.map((l) => l.clientMsgId)).toEqual(['5000', '5000', '5000']);
    expect(stages.slice(0, -1).map((l) => l.stage).sort()).toEqual(['saved', 'transmit']);
    expect(stages.at(-1)?.stage).toBe('acked');
    expect(JSON.stringify(t.logs())).not.toContain('secret words');
  });
});

describe('chat runtime correlation', () => {
  it('logs each answered request with the id of the call that asked', async () => {
    const t = setup();
    await t.start();
    t.ask('r', { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file: { path: '/nope/a.png', name: 'a.png', size: 1, mime: 'image/png' } });
    await t.settle();
    expect(t.logs().find((l) => l.event === 'chat.request_refused')).toMatchObject({ correlationId: CID, op: 'attach' });
  });

  it('refuses a request that carries no correlation id', async () => {
    const t = setup();
    await t.start();
    t.runtime.handle({ type: 'request', requestId: 'r', op: { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file: { path: '/f/a.png', name: 'a.png', size: 1, mime: 'image/png' } } });
    await t.settle();
    expect(t.replies()).toEqual([]);
    expect(t.logs().some((l) => l.event === 'chat.bad_message')).toBe(true);
  });
});

const PORT_ID = '99999999-0000-4000-8000-0000000000b1';

describe('chat runtime renderer port', () => {
  it('answers on the port with exactly the envelope ipcRenderer.invoke would get', async () => {
    const t = setup();
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    t.client().engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 'a', sender: 'alice', body: 'hi', ts: 10 }));
    await t.settle();
    p.request('q1', 'chat:markRead', { convId: 1 });
    await t.settle();
    expect(p.replies).toEqual([{ id: 'q1', result: { ok: true, correlationId: CID, data: { readSeq: 1 } } }]);
  });

  it('checks the request against the channel schema before anything runs', async () => {
    const t = setup();
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:send', { convId: 1, body: '   ', clientMsgId: CMID, ts: Number(CMID) });
    await t.settle();
    expect(p.replies[0]!.result).toMatchObject({ ok: false, error: { code: 'E_VALIDATION' } });
    expect(sendItemsOf(t.sent)).toEqual([]);
  });

  it.each(['chat:attach', 'mediaInfo'])('refuses %s on the port: it is not a channel the chat port serves', async (channel) => {
    const t = setup();
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', channel, {});
    await t.settle();
    expect(p.replies).toEqual([
      { id: 'q1', result: { ok: false, error: { code: 'E_VALIDATION', message: 'Unknown channel', retryable: false }, correlationId: CID } },
    ]);
    expect(sendItemsOf(t.sent)).toEqual([]);
  });

  it('answers not-configured before start, like the IPC path', async () => {
    const t = setup();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:markRead', { convId: 1 });
    await t.settle();
    expect(p.replies[0]!.result).toEqual({ ok: false, error: { code: 'E_CHAT_NOT_CONFIGURED', message: 'Chat is not set up', retryable: false }, correlationId: CID });
  });

  it('a send retried on the other path gets the same client id: one row below both', async () => {
    const t = setup({ now: () => 1_792_487_376_881 });
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:send', { convId: 1, body: 'once', clientMsgId: CMID, ts: Number(CMID) });
    await t.settle();
    t.ask('r', { op: 'send', convId: 1, body: 'once', clientMsgId: CMID, ts: Number(CMID) });
    await t.settle();
    const viaPort = (p.replies[0]!.result as { data: { clientMsgId: string } }).data.clientMsgId;
    expect(t.replies()[0]!.data).toEqual({ clientMsgId: viaPort });
    expect(sendItemsOf(t.sent)).toHaveLength(1);
  });

  it('port and IPC requests share one queue: an IPC send after a port send sees its outbox entry', async () => {
    const t = setup();
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:send', { convId: 4, body: 'queued first', clientMsgId: CMID, ts: Number(CMID) });
    t.ask('r', { op: 'markRead', convId: 4 });
    await t.settle();
    expect(t.replies()[0]).toMatchObject({ requestId: 'r', ok: true });
    expect([...t.client().engine.outbox.values()]).toMatchObject([{ body: 'queued first', convId: 4 }]);
  });

  it('a port request sent right behind start waits for the store to open, like an IPC one', async () => {
    const t = setup();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    t.runtime.handle({ type: 'start', identity: IDENTITY });
    p.request('q1', 'chat:markRead', { convId: 1 });
    await t.settle();
    await t.settle();
    expect(p.replies[0]!.result).toMatchObject({ ok: true, data: { readSeq: 0 } });
  });

  it('logs the call with its correlation id and the path it came by, for pnpm trace', async () => {
    const t = setup();
    await t.start();
    const p = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [p.port]);
    p.request('q1', 'chat:markRead', { convId: 1 });
    await t.settle();
    expect(t.logs().find((l) => l.event === 'ipc.call')).toMatchObject({ channel: 'chat:markRead', correlationId: CID, via: 'port', ok: true });
  });

  it('ignores a rendererPort message that arrives without a port', async () => {
    const t = setup();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 });
    await t.settle();
    expect(t.logs().some((l) => l.event === 'chat.port_missing')).toBe(true);
  });

  it('does not allow a mutated conversation read model to corrupt engine state', async () => {
    const t = setup();
    await t.start();
    const e = t.client().engine;
    e.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'alice', body: 'x', ts: 1 }));
    await t.settle();
    e.convs.get(1)!.cursor = 1.5;
    expect(e.convs.get(1)!.cursor).toBe(1);
  });
});

describe('chat runtime: status posts (P3)', () => {
  it('posts a status only when it differs from the last one', async () => {
    const t = setup();
    await t.start();
    const statuses = () => t.posts.filter((p) => p.type === 'status').length;
    const before = statuses();
    const e = t.client().engine;
    for (let seq = 1; seq <= 10; seq++) e.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: seq, server_msg_id: `s${seq}`, sender: 'alice', body: 'x', ts: seq }));
    await t.settle();
    expect(statuses()).toBe(before);
    t.ask('s', { op: 'send', convId: 1, body: 'hi', clientMsgId: CMID, ts: Number(CMID) });
    await t.settle();
    expect(t.posts.filter((p) => p.type === 'status').at(-1)).toMatchObject({ pending: 1 });
    expect(statuses()).toBe(before + 1);
  });
});

describe('chat runtime over a real DAL link', () => {
  let links: DalLink[] = [];
  afterEach(() => {
    for (const l of links) l.close();
    links = [];
  });

  function rig() {
    const link = openDalLink();
    links.push(link);
    const posts: FromChat[] = [];
    const log = createLogger([]);
    let loads = 0;
    let client!: ClientOptions;
    const stops: ReturnType<typeof vi.fn>[] = [];
    const difference = fakeDifference();
    const runtime = createChatRuntime({
      post: (m) => posts.push(m),
      log,
      createDifference: () => difference,
      openStore: (dal) => (loads++, openChatPersistence(dal, log)),
      createClient: (o) => {
        client = o;
        const stop = vi.fn();
        stops.push(stop);
        return { start: vi.fn(), stop, reconnectNow: vi.fn(), send: () => true };
      },
    });
    const ticks = async (n = 8) => {
      for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
    };
    const begin = async () => {
      runtime.handle({ type: 'start', identity: IDENTITY });
      const port = link.openPort();
      runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [port.end]);
      await ticks();
      client.onState('syncing', 'cs-1');
      client.engine.onConnected();
      await ticks();
      return port;
    };
    const deliver = (from: number, n: number) => {
      for (let seq = from; seq < from + n; seq++) client.engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: seq, server_msg_id: `s${seq}`, sender: 'alice', body: 'x', ts: 1_000 + seq }));
    };
    return { link, posts, runtime, ticks, begin, deliver, loads: () => loads, stops, client: () => client, difference };
  }

  it('a DAL close with appends in flight reports offline without waiting out the port timeout, and the next port reloads from dal:load', async () => {
    const t = rig();
    const port = await t.begin();
    t.deliver(1, 5);
    t.posts.length = 0;
    port.kill();
    await t.ticks();
    expect(t.stops[0]).toHaveBeenCalledOnce();
    expect(t.posts.at(-1)).toEqual({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
    expect(t.loads()).toBe(1);

    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [t.link.openPort().end]);
    await t.ticks();
    expect(t.loads()).toBe(2);
    expect(t.stops).toHaveLength(2);
  });

  it('a second DAL port while live closes the old port and restarts once', async () => {
    const t = rig();
    const first = await t.begin();
    t.deliver(1, 3);
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [t.link.openPort().end]);
    await t.ticks();
    expect(first.closed()).toBe(true);
    expect(t.loads()).toBe(2);
    expect(t.stops).toHaveLength(2);
    expect(t.stops[0]).toHaveBeenCalledOnce();
    expect(t.stops[1]).not.toHaveBeenCalled();
  });

  it('markReactionPlayed from the page reaches the react engine and the stored played revision (spec 5.6)', async () => {
    const t = rig();
    await t.begin();
    const page = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [page.port]);
    // My message, then a getDifference page with alice's taps on it (the message as it is now, F8): the engine reads the
    // stored played revision, then shows it unplayed.
    t.client().engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'bob', body: 'mine', ts: 1_001 }));
    await t.ticks();
    t.difference.pages.push({ updates: [{ pts: 2, ptsCount: 1, kind: 'message', convId: 1, serverId: 1,
      message: { convId: 1, serverId: 1, serverMsgId: 's1', sender: 'bob', body: 'mine', ts: 1_001, reactionRev: 3 },
      reactions: [{ userId: 'alice', reactKey: 'heart', count: 2 }] }], pts: 2, more: false, receipts: [] });
    t.client().engine.front();
    const reactsOf = () => t.posts.filter((p): p is Extract<FromChat, { type: 'messageReacts' }> => p.type === 'messageReacts' && p.seq === 1).at(-1)?.reacts;
    await vi.waitFor(() => expect(reactsOf()?.unplayed).toEqual({ reactKey: 'heart', rev: 3 }));

    page.request('q1', 'chat:markReactionPlayed', { convId: 1, seq: 1, rev: 3 });
    await t.ticks();
    expect(page.replies).toEqual([{ id: 'q1', result: { ok: true, correlationId: expect.any(String), data: { played: true } } }]);
    expect(reactsOf()?.unplayed).toBeNull();
    await vi.waitFor(() => expect(t.link.databases.at(-1)!.reactions.messageReacts(1, 1)?.playedRev).toBe(3));
  });

  it('between the DAL close and the stop job a port request is refused retryably', async () => {
    const t = rig();
    const port = await t.begin();
    const page = fakePort();
    t.runtime.handle({ type: 'rendererPort', portId: PORT_ID, windowId: 1 }, [page.port]);
    page.request('q1', 'chat:send', { convId: 1, body: 'hi', clientMsgId: CMID, ts: Number(CMID) });
    port.kill();
    await t.ticks();
    expect(page.replies[0]!.result).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding', retryable: true }, correlationId: CID });
    expect([...t.client().engine.outbox.keys()]).toEqual([]);
  });
});

describe('chat runtime: a store that will not open', () => {
  const rig = (fail: () => boolean) => {
    const posts: FromChat[] = [];
    const sched = createFakeScheduler();
    const openStore = vi.fn(async () => {
      if (fail()) throw new Error('no store');
      return memoryStore();
    });
    const runtime = createChatRuntime({
      post: (m) => posts.push(m),
      log: createLogger([]),
      openStore,
      schedule: sched.schedule,
      createClient: () => ({ start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn(), send: () => true }),
    });
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    return { posts, sched, openStore, runtime, settle };
  };
  const states = (posts: FromChat[]) => posts.filter((p) => p.type === 'status').map((p) => (p as { state: string }).state);

  it('retries on a bounded backoff and goes live when the store opens', async () => {
    let failing = true;
    const t = rig(() => failing);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(1);
    expect(states(t.posts)).toEqual(['offline']);
    t.sched.advance(STORE_RETRY_MS[0] - 1);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(1);
    failing = false;
    t.sched.advance(1);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(2);
    // No HELLO_OK in this rig: ENGINE_READY goes after READY_WAIT_MS (R11), and then nothing is left scheduled.
    t.sched.advance(READY_WAIT_MS);
    await t.settle();
    expect(t.posts.filter((p) => p.type === 'engineReady')).toHaveLength(1);
    expect(t.sched.pending()).toBe(0);
  });

  it('after the last retry it reports unavailable and stops trying', async () => {
    const t = rig(() => true);
    await t.settle();
    for (const delay of STORE_RETRY_MS) {
      t.sched.advance(delay);
      await t.settle();
    }
    expect(t.openStore).toHaveBeenCalledTimes(STORE_RETRY_MS.length + 1);
    expect(t.posts.at(-1)).toEqual({ type: 'status', state: 'unavailable', node: null, pending: 0, mediaBase: null });
    expect(t.sched.pending()).toBe(0);
    t.sched.advance(60_000);
    await t.settle();
    expect(t.openStore).toHaveBeenCalledTimes(STORE_RETRY_MS.length + 1);
  });

  it('a stop cancels the pending retry', async () => {
    const t = rig(() => true);
    await t.settle();
    expect(t.sched.pending()).toBe(1);
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    expect(t.sched.pending()).toBe(0);
  });
});

describe('chat runtime: changed waits for the write', () => {
  it('is posted only after the store has flushed what the change reports', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const store = memoryStore();
    const t = setup({ store });
    await t.start();
    store.flush.mockImplementation(() => gate.then(() => undefined));
    t.posts.length = 0;
    t.client().engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'alice', body: 'x', ts: 1 }));
    await t.settle();
    expect(t.posts.filter((p) => p.type === 'changed')).toEqual([]);
    release();
    await t.settle();
    expect(t.posts.filter((p) => p.type === 'changed')).toEqual([{ type: 'changed', convId: 1 }]);
  });

  it('does not publish a delayed old-session flush after a replacement session starts', async () => {
    let releaseOldFlush!: () => void;
    const oldFlush = new Promise<undefined>((resolve) => { releaseOldFlush = () => resolve(undefined); });
    const store = memoryStore();
    let flushes = 0;
    store.flush.mockImplementation(() => (++flushes === 1 ? oldFlush : Promise.resolve(undefined)));
    const t = setup({ store });
    await t.start();
    t.posts.length = 0;

    t.client().engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 'old', sender: 'alice', body: 'old session', ts: 1 }));
    await t.settle();
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    t.runtime.handle({ type: 'start', identity: IDENTITY });
    await t.settle();
    releaseOldFlush();
    await t.settle();

    expect(t.posts.filter((p) => p.type === 'changed')).toEqual([]);
  });
});

describe('chat runtime: asking main for a DAL port', () => {
  it('a port that stays silent is dropped, and the next call asks main to broker a new one', async () => {
    const posts: FromChat[] = [];
    const sched = createFakeScheduler();
    const runtime = createChatRuntime({ post: (m) => posts.push(m), log: createLogger([]), schedule: sched.schedule });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };
    await settle();
    expect(posts.filter((p) => p.type === 'needDal')).toEqual([]);
    for (let i = 0; i < 8 && !posts.some((p) => p.type === 'needDal'); i++) {
      sched.advance(20_000);
      await settle();
    }
    expect(posts.filter((p) => p.type === 'needDal').length).toBeGreaterThanOrEqual(1);
  });
});

describe('chat runtime: failures it must survive and log', () => {
  const events = (t: ReturnType<typeof setup>) => t.logs().map((l) => l.event);

  it('logs a failed flush on stop and still reports stopped', async () => {
    const store = memoryStore();
    store.flush.mockRejectedValue(new Error('disk full'));
    const t = setup({ store });
    await t.start();
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    expect(events(t)).toContain('chat.flush_failed');
    expect(t.posts).toContainEqual({ type: 'stopped' });
  });

  it('reports an undurable shutdown even when the persistence port settles normally', async () => {
    const store = memoryStore();
    store.save.mockImplementation(async () => ({ ok: false }));
    const t = setup({ store });
    await t.start();
    t.ask('send', { op: 'send', convId: 1, body: 'pending', clientMsgId: CMID, ts: Number(CMID) });
    await t.settle();
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    expect(events(t)).toContain('chat.flush_failed');
    expect(t.posts).toContainEqual({ type: 'stopped' });
  });

  it('does not notify the window when the flush behind a change failed', async () => {
    const store = memoryStore();
    store.flush.mockRejectedValue(new Error('disk full'));
    const t = setup({ store });
    await t.start();
    t.posts.length = 0;
    t.client().engine.handle(FrameType.MsgBatch, pushOf({ conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'alice', body: 'hi', ts: 1 }));
    await t.settle();
    expect(t.posts).not.toContainEqual({ type: 'changed', convId: 1 });
  });

  it('a window back in front (main\'s front message) asks getDifference', async () => {
    const t = setup();
    await t.start();
    const before = t.difference.asked.length;
    t.runtime.handle({ type: 'front' });
    await t.settle();
    expect(t.difference.asked.length).toBe(before + 1);
  });

  it('logs a protocol error the client reports', async () => {
    const t = setup();
    await t.start();
    t.client().onProtocolError?.('second HELLO_OK');
    expect(t.logs().find((l) => l.event === 'chat.protocol_error')).toMatchObject({ reason: 'second HELLO_OK' });
  });

  it('uploads with a media client that asks main for the device token, as the chat connection does', async () => {
    const createMediaClient = vi.fn<NonNullable<ChatRuntimeDeps['createMediaClient']>>(() => ({}) as never);
    const upload = vi.fn<NonNullable<ChatRuntimeDeps['upload']>>(() => new Promise(() => undefined));
    const t = setup({ statFile: async () => ({ isFile: () => true, size: 10 }), media: { createMediaClient, upload, hashFile: async () => 'a'.repeat(64) } });
    await t.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    const file = { path: '/f/a.png', name: 'a.png', size: 10, mime: 'image/png' };
    t.runtime.handle({ type: 'request', correlationId: CID, requestId: 'a', op: { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file } });
    await vi.waitFor(() => expect(createMediaClient).toHaveBeenCalled());
    const opts = createMediaClient.mock.calls[0]![0];
    expect(opts).toMatchObject({ base: 'http://127.0.0.1:9000', user: 'bob', device: 'pc' });
    const token = opts.token!();
    const asked = t.posts.filter((p) => p.type === 'tokenRequest').at(-1) as Extract<FromChat, { type: 'tokenRequest' }>;
    t.runtime.handle({ type: 'token', id: asked.id, token: 'access-9' });
    await expect(token).resolves.toBe('access-9');
  });

  it('refuses an attach whose file cannot be stat-ed, once the server offers a media URL', async () => {
    const t = setup();
    await t.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    const file = { path: '/definitely/not/here.png', name: 'here.png', size: 10, mime: 'image/png' };
    t.runtime.handle({ type: 'request', correlationId: CID, requestId: 'a', op: { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file } });
    await vi.waitFor(() => expect(t.replies().find((r) => r.requestId === 'a')).toMatchObject({ ok: false, code: 'E_ATTACHMENT_UNREADABLE' }));
  });

  it('refuses an attachment if DAL loss occurs while inspecting its source', async () => {
    let inspected!: (value: { isFile(): boolean; size: number }) => void;
    const inspection = new Promise<{ isFile(): boolean; size: number }>((resolve) => { inspected = resolve; });
    const t = setup({ statFile: () => inspection });
    const dal = fakeDalPort();
    await t.start(dal);
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    t.runtime.handle({ type: 'request', correlationId: CID, requestId: 'a', op: {
      op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID),
      file: { path: '/selected/a.png', name: 'a.png', size: 1, mime: 'image/png' },
    } });
    await t.settle();
    dal.drop();
    inspected({ isFile: () => true, size: 1 });
    await t.settle();
    expect(t.replies()).toContainEqual({ type: 'reply', requestId: 'a', ok: false, code: 'E_CHAT_UNAVAILABLE' });
    expect(t.client().engine.outbox.size).toBe(0);
  });

  it('logs and keeps serving when starting a session throws', async () => {
    const posts: FromChat[] = [];
    const lines: string[] = [];
    const runtime = createChatRuntime({
      post: (m) => posts.push(m),
      log: createLogger([(l) => lines.push(l)]),
      openStore: async () => memoryStore(),
      createClient: () => {
        throw new Error('no sockets');
      },
    });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    expect(lines.some((l) => l.includes('chat.runtime_failed'))).toBe(true);
    runtime.handle({ type: 'request', correlationId: CID, requestId: 'r1', op: { op: 'attach', convId: 1, body: '', clientMsgId: CMID, ts: Number(CMID), file: { path: '/f/a.png', name: 'a.png', size: 1, mime: 'image/png' } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts.at(-1)).toMatchObject({ type: 'reply', requestId: 'r1', ok: false });
  });

  it('logs and keeps serving when the restart after a store retry throws', async () => {
    const sched = createFakeScheduler();
    const lines: string[] = [];
    let opens = 0;
    const runtime = createChatRuntime({
      post: () => undefined,
      log: createLogger([(l) => lines.push(l)]),
      openStore: async () => {
        if (++opens === 1) throw new Error('no store');
        return memoryStore();
      },
      schedule: sched.schedule,
      createClient: () => {
        throw new Error('no sockets');
      },
    });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    sched.advance(STORE_RETRY_MS[0]);
    await new Promise((r) => setTimeout(r, 0));
    expect(opens).toBe(2);
    expect(lines.filter((l) => l.includes('chat.runtime_failed'))).toHaveLength(1);
  });

  it('logs and keeps serving when a new DAL port restarts a wanted session that then throws', async () => {
    const lines: string[] = [];
    const runtime = createChatRuntime({
      post: () => undefined,
      log: createLogger([(l) => lines.push(l)]),
      openStore: async () => memoryStore(),
      createClient: () => {
        throw new Error('no sockets');
      },
    });
    runtime.handle({ type: 'start', identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    await new Promise((r) => setTimeout(r, 0));
    expect(lines.some((l) => l.includes('chat.runtime_failed'))).toBe(true);
  });

  it('logs and keeps serving when stopping after the DAL port closed throws', async () => {
    const lines: string[] = [];
    const clientStop = vi.fn(() => {
      throw new Error('already gone');
    });
    const runtime = createChatRuntime({
      post: () => undefined,
      log: createLogger([(l) => lines.push(l)]),
      openStore: async () => memoryStore(),
      createClient: () => ({ start: vi.fn(), stop: clientStop, reconnectNow: vi.fn(), send: () => true }),
    });
    const dal = fakeDalPort();
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [dal.end]);
    runtime.handle({ type: 'start', identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    dal.drop();
    await new Promise((r) => setTimeout(r, 0));
    expect(clientStop).toHaveBeenCalled();
    expect(lines.some((l) => l.includes('chat.runtime_failed'))).toBe(true);
  });
});
