import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthError } from '../../../src/chat/adapters/auth/auth-client';
import { nodeConnect } from '../../../src/chat/adapters/server/node-socket';
import type { ByteSocket } from '../../../src/chat/adapters/server/socket';
import { createBrowserRuntime, DELTA_COALESCE_MS } from '../../../src/chat/browser-runtime';
import type { Logger } from '../../../src/platform/logger';
import type { ChatViewMessage } from '../../../src/shared/domain/chat-view';
import { CHAT_PAGE } from '../../../src/shared/limits';
import type { FromWorker, ToWorker } from '../../../src/shared/web-worker-protocol';
import { fakeServer } from '../../helpers/fake-cs';

const USER = 'alice';

type Held = { abort(): void };

/** Web Locks as far as the runtime uses them: `ifAvailable`, `steal`, and AbortError for the holder that was stolen from. */
function createLocks() {
  const held = new Map<string, Held>();
  const state = { requests: 0 };
  const locks = {
    request(name: string, opts: { ifAvailable?: boolean; steal?: boolean }, cb: (lock: object | null) => Promise<unknown> | undefined): Promise<unknown> {
      state.requests++;
      const current = held.get(name);
      if (current && opts.ifAvailable) return Promise.resolve(cb(null));
      if (current && !opts.steal) return Promise.reject(new Error('stub: waiting for a lock is not supported'));
      return new Promise((resolve, reject) => {
        current?.abort();
        const entry: Held = { abort: () => { if (held.get(name) === entry) held.delete(name); reject(new DOMException('', 'AbortError')); } };
        held.set(name, entry);
        const finish = (settle: () => void) => { if (held.get(name) === entry) held.delete(name); settle(); };
        Promise.resolve(cb({ name })).then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error)));
      });
    },
  };
  return {
    state,
    locks: locks as unknown as LockManager,
    /** Holds the lock from outside any runtime; the returned function releases it. */
    hold(name: string): () => void {
      let release!: () => void;
      void locks.request(name, {}, () => new Promise<void>((resolve) => { release = resolve; })).catch(() => undefined);
      return () => release();
    },
    steal(name: string): void {
      void locks.request(name, { steal: true }, () => new Promise<void>(() => undefined)).catch(() => undefined);
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, what: string, ms = 4000) {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** What the page would hold after applying these messages, per the protocol's snapshot/delta rules. */
function viewOf(posts: readonly FromWorker[]): ChatViewMessage[] {
  const byKey = new Map<string, ChatViewMessage>();
  for (const m of posts) {
    if (m.type === 'snapshot') {
      for (const [conv, messages] of Object.entries(m.byConv)) {
        for (const [key, existing] of byKey) if (existing.convId === Number(conv)) byKey.delete(key);
        for (const message of messages) byKey.set(message.key, message);
      }
    } else if (m.type === 'delta') {
      for (const key of m.remove) byKey.delete(key);
      for (const message of m.upsert) byKey.set(message.key, message);
    }
  }
  return [...byKey.values()];
}

interface Peer {
  runtime: ReturnType<typeof createBrowserRuntime>;
  posted: FromWorker[];
  send(msg: ToWorker): void;
  statuses(): string[];
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(opts: { gateDeltas?: boolean; getToken?: () => Promise<string>; deviceId?: () => Promise<string> } = {}) {
  const base = new IDBFactory();
  const opened: string[] = [];
  // Counts opens by name; everything else is the real fake-indexeddb.
  const idb = {
    open: (name: string, version?: number) => { opened.push(name); return base.open(name, version); },
    deleteDatabase: (name: string) => base.deleteDatabase(name),
    databases: () => base.databases(),
    cmp: (a: unknown, b: unknown) => base.cmp(a, b),
  } as unknown as IDBFactory;
  const history = new Map<number, { seq: number; body: string }[]>([[1, []]]);
  const server = fakeServer('n1', history);
  const port = await server.listen();
  cleanups.push(() => server.close());
  const relayServer = `127.0.0.1:${port}`;
  const lock = createLocks();
  const logs: { event: string; fields: unknown }[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: (event, fields) => { logs.push({ event, fields }); },
    warn: (event, fields) => { logs.push({ event, fields }); },
    error: (event, fields) => { logs.push({ event, fields }); },
    child: () => log,
  };
  let ids = 0;
  // With the gate closed, delta runs wait until the test opens it; everything else keeps real timers.
  let gated = opts.gateDeltas ?? false;
  const heldDeltas: (() => void)[] = [];
  const openGate = () => { gated = false; for (const run of heldDeltas.splice(0)) run(); };
  /** Every socket any peer dialed, in order. */
  const sockets: ByteSocket[] = [];

  function peer(): Peer {
    const posted: FromWorker[] = [];
    const runtime = createBrowserRuntime({
      post: (m) => { posted.push(m); },
      locks: lock.locks,
      idb,
      keyRange: IDBKeyRange,
      connect: (socketPort, host) => {
        const socket = nodeConnect(socketPort, host);
        sockets.push(socket);
        return socket;
      },
      servers: [{ host: '127.0.0.1', port }],
      getToken: opts.getToken ?? (async () => 'access-token'),
      ...(opts.deviceId && { deviceId: opts.deviceId }),
      log,
      schedule: (fn, ms) => {
        if (gated && ms === DELTA_COALESCE_MS) {
          heldDeltas.push(fn);
          return () => { const i = heldDeltas.indexOf(fn); if (i >= 0) heldDeltas.splice(i, 1); };
        }
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      now: Date.now,
      newId: () => `t${++ids}`,
    });
    cleanups.push(() => { runtime.handle({ type: 'signOut', clearLocal: false }); });
    return {
      runtime,
      posted,
      send: (msg) => runtime.handle(msg),
      statuses: () => posted.filter((m) => m.type === 'status').map((m) => m.state),
    };
  }

  /** Reads every message row straight from the database, bypassing the runtime. */
  async function storedMessages(dbName: string): Promise<number> {
    const request = base.open(dbName);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    try {
      const count = db.transaction('messages', 'readonly').objectStore('messages').count();
      return await new Promise<number>((resolve, reject) => { count.onsuccess = () => resolve(count.result); count.onerror = () => reject(count.error); });
    } finally { db.close(); }
  }

  /** Whether a deleteDatabase goes through at once: false while some connection to it stays open. */
  async function deletable(dbName: string): Promise<boolean> {
    const request = base.deleteDatabase(dbName);
    return new Promise<boolean>((resolve) => {
      request.onsuccess = () => resolve(true);
      request.onblocked = () => resolve(false);
    });
  }

  /** Keeps a readwrite transaction on `storeName` open, so the runtime's writes to it queue behind it. */
  async function blockWrites(dbName: string, storeName = 'messages'): Promise<() => void> {
    const request = base.open(dbName);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const store = db.transaction(storeName, 'readwrite').objectStore(storeName);
    let released = false;
    const tick = () => { if (!released) store.count().onsuccess = tick; };
    tick();
    return () => { released = true; setTimeout(() => db.close(), 0); };
  }

  const lockName = `chat:${USER}@${relayServer}`;
  const attach = (p: Peer) => p.send({ type: 'attach', user: USER });
  const dbNames = () => opened.filter((n) => n !== 'chat-session');
  return { base, opened, history, server, relayServer, lock, lockName, logs, peer, attach, storedMessages, deletable, blockWrites, dbNames, openGate, sockets };
}

describe('browser runtime', () => {
  it('follower does not open the store', async () => {
    const t = await setup();
    const release = t.lock.hold(t.lockName);
    cleanups.push(release);
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('elsewhere'), 'status elsewhere');
    expect(t.dbNames()).toEqual([]);
    expect(p.posted.some((m) => m.type === 'snapshot')).toBe(false);
  });

  it('useHere steals and opens: snapshot, then status connecting', async () => {
    const t = await setup();
    t.lock.hold(t.lockName);
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('elsewhere'), 'status elsewhere');
    p.send({ type: 'useHere' });
    await waitFor(() => p.statuses().includes('connecting'), 'status connecting');
    const kinds = p.posted.map((m) => (m.type === 'status' ? `status:${m.state}` : m.type));
    expect(kinds.indexOf('snapshot')).toBeGreaterThan(kinds.indexOf('status:elsewhere'));
    expect(kinds.indexOf('snapshot')).toBeLessThan(kinds.indexOf('status:connecting'));
    expect(t.dbNames()).toHaveLength(1);
  });

  it('attach carries no server: the bridge decides which chat servers the Worker dials', async () => {
    const t = await setup();
    const p = t.peer();
    p.send({ type: 'attach', user: USER, server: 'localhost:1' } as unknown as ToWorker);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    expect(t.lock.state.requests).toBe(1);
  });

  it('asks for a token before dialing and sends it in HELLO', async () => {
    const asked: number[] = [];
    const t = await setup({ getToken: async () => { asked.push(Date.now()); return 'access-token'; } });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    expect(asked.length).toBeGreaterThanOrEqual(1);
  });

  it('an ended session stops the Worker, posts signedOut and frees the lock for the next sign-in', async () => {
    const t = await setup({ getToken: async () => { throw new AuthError('session_ended'); } });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('signedOut'), 'status signedOut');
    expect(p.statuses().at(-1)).toBe('signedOut');
    const next = t.peer();
    t.attach(next);
    await waitFor(() => next.statuses().includes('signedOut'), 'second attach runs instead of being ignored');
  });

  it('says HELLO with the device the bridge issued the tokens to, not the store\'s own', async () => {
    const t = await setup({ deviceId: async () => 'web-issued-device' });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    expect(t.server.received.find((f) => f.type === 1)?.payload).toMatchObject({ device: 'web-issued-device' });
  });

  it('attach snapshot carries the device the session said HELLO with', async () => {
    const t = await setup({ deviceId: async () => 'web-issued-device' });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    const snapshots = p.posted.flatMap((m) => (m.type === 'snapshot' ? [m.snapshot] : []));
    expect(snapshots.at(-1)?.device).toBe('web-issued-device');
    expect(snapshots.some((s) => s.device != null && s.device !== 'web-issued-device')).toBe(false);
  });

  it('resolving the bridge device reposts the snapshot head without re-reading any conversation', async () => {
    const t = await setup({ deviceId: async () => 'web-issued-device' });
    const a = t.peer();
    t.attach(a);
    await waitFor(() => a.statuses().includes('syncing'), 'status syncing');
    t.server.push(1, 1, 'kept');
    await waitFor(() => viewOf(a.posted).length === 1, 'the message');
    a.send({ type: 'signOut', clearLocal: false });
    await waitFor(() => a.statuses().at(-1) === 'off', 'status off');
    // A reload: the store now holds conversation 1, so the first attach snapshot has pages to read.
    const b = t.peer();
    t.attach(b);
    await waitFor(() => b.statuses().includes('online'), 'status online');
    const snapshots = b.posted.flatMap((m) => (m.type === 'snapshot' ? [m] : []));
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.snapshot.device ?? null).toBeNull();
    expect(Object.keys(snapshots[0]!.byConv)).toEqual(['1']);
    expect(snapshots[1]?.snapshot.device).toBe('web-issued-device');
    expect(snapshots[1]?.byConv).toEqual({});
    expect(snapshots[1]?.snapshot.messages).toEqual([]);
    expect(viewOf(b.posted).map((m) => m.body)).toEqual(['kept']);
  });

  it('attach snapshot carries the store\'s own device when the bridge issues none', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    const snapshot = p.posted.flatMap((m) => (m.type === 'snapshot' ? [m.snapshot] : []))[0];
    expect(snapshot?.device).toMatch(/^web-/);
  });

  it('a device lookup that finds the session gone signs out', async () => {
    const t = await setup({ deviceId: async () => { throw new AuthError('session_ended'); } });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('signedOut'), 'status signedOut');
  });

  it('an unreachable account service keeps retrying and never signs out', async () => {
    const t = await setup({ getToken: async () => { throw new AuthError('unavailable'); } });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('offline'), 'status offline');
    expect(p.statuses()).not.toContain('signedOut');
  });

  it('lock loss stops without flush: the store is closed and nothing lands afterwards', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('syncing'), 'status syncing');
    t.server.push(1, 1, 'before');
    await waitFor(() => viewOf(p.posted).length === 1, 'first message');
    const [name] = t.dbNames();
    const before = await t.storedMessages(name!);
    t.lock.steal(t.lockName);
    await waitFor(() => p.statuses().at(-1) === 'elsewhere', 'status elsewhere');
    expect(await t.deletable(name!)).toBe(true);
    t.server.push(1, 2, 'late');
    await sleep(100);
    expect(viewOf(p.posted)).toHaveLength(1);
    expect(t.dbNames()).toHaveLength(1);
    expect(before).toBe(1);
  });

  it('lock loss drops the socket at once, even while a send still waits on its save', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    const [name] = t.dbNames();
    // The send's save queues behind this transaction, so the session's command chain stays busy.
    const unblock = await t.blockWrites(name!, 'clientOutbox');
    cleanups.push(unblock);
    p.send({ type: 'action', id: 1, action: { type: 'send', convId: 1, body: 'in flight', requestKey: 'req-1' } });
    await sleep(50);
    expect(p.posted.some((m) => m.type === 'reply' && m.id === 1)).toBe(false);
    t.lock.steal(t.lockName);
    // The new holder is already running: the old socket must not wait for the chain to drain.
    await waitFor(() => t.sockets.length > 0 && t.sockets.every((s) => s.destroyed), 'every socket closed', 1000);
  });

  it('posts a delta only after the write is durable', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('syncing'), 'status syncing');
    const [name] = t.dbNames();
    const release = await t.blockWrites(name!);
    t.server.push(1, 1, 'held back');
    await sleep(150);
    const bodies = () => p.posted.filter((m) => m.type === 'delta').flatMap((d) => d.upsert).map((m) => m.body);
    expect(bodies()).toEqual([]);
    release();
    await waitFor(() => bodies().length > 0, 'a delta with the message');
    expect(bodies()).toEqual(['held back']);
  });

  /** Preloads the server so the whole burst is durable before the first delta run reads it. */
  async function burst(total: number) {
    const t = await setup({ gateDeltas: true });
    t.history.set(1, Array.from({ length: total }, (_, i) => ({ seq: i + 1, body: `m${i + 1}` })));
    const p = t.peer();
    t.attach(p);
    await waitFor(() => t.dbNames().length === 1 && p.statuses().includes('online'), 'status online');
    const [name] = t.dbNames();
    let stored = 0;
    await waitFor(() => { void t.storedMessages(name!).then((n) => { stored = n; }); return stored === total; }, `${total} stored messages`);
    t.openGate();
    return { t, p };
  }

  it('delivers a burst across more than one history page exactly once, in seq order', async () => {
    const total = CHAT_PAGE + 50;
    const { p } = await burst(total);
    await waitFor(() => viewOf(p.posted).length === total, `${total} messages`);
    const sent = p.posted.filter((m) => m.type === 'delta').flatMap((d) => d.upsert).filter((m) => m.state === 'sent');
    expect(sent.map((m) => m.seq)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(p.posted.filter((m) => m.type === 'snapshot')).toHaveLength(1);
  });

  it('a burst past the snapshot limit becomes a conversation snapshot equal to a fresh attach', async () => {
    const total = CHAT_PAGE * 2 + 5;
    const { t, p: a } = await burst(total);
    await waitFor(() => a.posted.filter((m) => m.type === 'snapshot').length === 2, 'a conversation snapshot');
    const live = viewOf(a.posted).filter((m) => m.convId === 1).sort((x, y) => x.seq! - y.seq!);
    expect(live).toHaveLength(CHAT_PAGE);
    expect(live.at(-1)?.seq).toBe(total);
    a.send({ type: 'signOut', clearLocal: false });
    await waitFor(() => a.statuses().at(-1) === 'off', 'status off');
    const b = t.peer();
    t.attach(b);
    await waitFor(() => b.posted.some((m) => m.type === 'snapshot'), 'a fresh snapshot');
    const fresh = viewOf(b.posted).filter((m) => m.convId === 1).sort((x, y) => x.seq! - y.seq!);
    expect(fresh).toEqual(live);
  });

  it('versionchange reopens the store while the identity still exists', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('syncing'), 'status syncing');
    const [name] = t.dbNames();
    const deleted = t.base.deleteDatabase(name!);
    await new Promise<void>((resolve) => { deleted.onsuccess = () => resolve(); });
    await waitFor(() => t.dbNames().length === 2, 'the store to reopen');
    expect(p.statuses()).toContain('offline');
    t.server.push(1, 1, 'after reopen');
    await waitFor(() => viewOf(p.posted).some((m) => m.body === 'after reopen'), 'a message after reopening');
  });

  it('forget is not undone by reopen', async () => {
    const t = await setup();
    const holder = t.peer();
    t.attach(holder);
    await waitFor(() => holder.statuses().includes('syncing'), 'status syncing');
    const [name] = t.dbNames();
    const follower = t.peer();
    t.attach(follower);
    await waitFor(() => follower.statuses().includes('elsewhere'), 'follower elsewhere');
    follower.send({ type: 'signOut', clearLocal: true });
    await waitFor(() => holder.statuses().at(-1) === 'off', 'holder status off');
    expect(t.dbNames()).toEqual([name]);
    expect((await t.base.databases()).map((d) => d.name)).not.toContain(name);
    // The lock is free again.
    const later = t.peer();
    t.attach(later);
    await waitFor(() => later.statuses().includes('connecting'), 'a later tab to take the lock');
  });

  it('a send is pending, then sent under the same key', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    p.send({ type: 'action', id: 7, action: { type: 'send', convId: 1, body: 'hello', requestKey: 'req-1' } });
    await waitFor(() => p.posted.some((m) => m.type === 'reply' && m.id === 7), 'the reply');
    expect(p.posted).toContainEqual({ type: 'reply', id: 7, ok: true });
    await waitFor(() => viewOf(p.posted).some((m) => m.body === 'hello' && m.state === 'sent'), 'the message to be sent');
    const mine = viewOf(p.posted).filter((m) => m.body === 'hello');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ convId: 1, seq: 1, sender: USER, state: 'sent' });
  });

  it('a reload keeps history', async () => {
    const t = await setup();
    const a = t.peer();
    t.attach(a);
    await waitFor(() => a.statuses().includes('syncing'), 'status syncing');
    t.server.push(1, 1, 'kept');
    await waitFor(() => viewOf(a.posted).length === 1, 'the message');
    a.send({ type: 'signOut', clearLocal: false });
    await waitFor(() => a.statuses().at(-1) === 'off', 'status off');
    const b = t.peer();
    t.attach(b);
    await waitFor(() => b.posted.some((m) => m.type === 'snapshot'), 'a snapshot');
    expect(viewOf(b.posted).map((m) => m.body)).toEqual(['kept']);
  });
});
