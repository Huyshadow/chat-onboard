import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthError } from '../../../src/chat/adapters/auth/auth-client';
import { createBrowserMediaClient } from '../../../src/chat/adapters/media/media-api';
import type { MessageRow, UnsentFile } from '../../../src/chat/adapters/storage/indexeddb-schema';

/** An unsent `messages` row as stored (schema v6), its file as `attachment`. */
type OutboxRow = Omit<MessageRow, 'attachment' | 'file'> & { attachment?: UnsentFile };
import { nodeConnect } from '../../../src/chat/adapters/server/node-socket';
import type { ByteSocket } from '../../../src/chat/adapters/server/socket';
import { createBrowserRuntime } from '../../../src/chat/browser-runtime';
import { DELTA_COALESCE_MS } from '../../../src/chat/browser-runtime/deltas';
import type { Logger } from '../../../src/platform/logger';
import type { ChatViewMessage } from '../../../src/shared/domain/chat-view';
import { CHAT_PAGE } from '../../../src/shared/limits';
import type { FromWorker, ToWorker } from '../../../src/shared/web-worker-protocol';
import { MAX_UPLOAD_BYTES } from '../../../src/shared/media';
import { fakeCaches } from '../../helpers/fake-caches';
import { fakeServer } from '../../helpers/fake-cs';
import { fakeZlM3 } from '../../helpers/fake-zl-m3';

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

/** One request the page's media routes would forward; `before` may hold it (or never settle, honouring the abort). */
type MediaRequest = { method: string; path: string; signal: AbortSignal };

async function setup(opts: { gateDeltas?: boolean; getToken?: () => Promise<string>; deviceId?: () => Promise<string>; history?: Parameters<typeof fakeServer>[1]; reactsFetch?: typeof fetch } = {}) {
  const base = new IDBFactory();
  const parts = fakeCaches();
  const opened: string[] = [];
  // Counts opens by name; everything else is the real fake-indexeddb.
  const idb = {
    open: (name: string, version?: number) => { opened.push(name); return base.open(name, version); },
    deleteDatabase: (name: string) => base.deleteDatabase(name),
    databases: () => base.databases(),
    cmp: (a: unknown, b: unknown) => base.cmp(a, b),
  } as unknown as IDBFactory;
  const history: Parameters<typeof fakeServer>[1] = opts.history ?? new Map([[1, []]]);
  // The media service behind the bridge's /api/media routes; small chunks so a test file spans several.
  const zl = fakeZlM3(1024);
  const media = { requests: [] as MediaRequest[], before: null as ((req: MediaRequest) => Promise<void> | void) | null };
  const mediaFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const req = { method: init?.method ?? 'GET', path: url.replace(/^\/api/, ''), signal: init!.signal! };
    media.requests.push(req);
    await media.before?.(req);
    // The bridge adds the identity from the cookie; the fake service wants it as headers.
    return zl.fetch(`http://media.test${req.path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), 'X-Chat-User': USER, 'X-Chat-Device': 'web' } });
  };
  const server = fakeServer('n1', history, { media: 'http://127.0.0.1:18801', record: zl.record });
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
      caches: parts.caches,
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
      createMediaClient: (mediaOpts) => createBrowserMediaClient({ ...mediaOpts, fetch: mediaFetch }),
      // In the page this is GET /api/difference through the web server; here it reads the fake CS's log.
      createDifference: () => server.difference,
      ...(opts.reactsFetch && { reactsFetch: opts.reactsFetch }),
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

  /** The unsent rows as stored, blobs included. */
  async function outboxRows(dbName: string): Promise<OutboxRow[]> {
    const request = base.open(dbName);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    try {
      const all = db.transaction('messages', 'readonly').objectStore('messages').getAll();
      const rows = await new Promise<MessageRow[]>((resolve, reject) => { all.onsuccess = () => resolve(all.result as MessageRow[]); all.onerror = () => reject(all.error); });
      return rows.filter((r) => r.status !== 'sent').map(({ file, attachment: _sent, ...rest }) => ({ ...rest, ...(file && { attachment: file }) }));
    } finally { db.close(); }
  }

  const lockName = `chat:${USER}@${relayServer}`;
  const attach = (p: Peer) => p.send({ type: 'attach', user: USER });
  const dbNames = () => opened.filter((n) => n !== 'chat-session');
  return { base, parts, opened, history, server, relayServer, lock, lockName, logs, peer, attach, storedMessages, deletable, blockWrites, dbNames, openGate, sockets, zl, media, outboxRows };
}

describe('browser runtime', () => {
  it('downloads a part the page wants into the sha256-keyed part store, fetching it once', async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
    const sha = bytesToHex(sha256(png));
    const gets: string[] = [];
    const WAVE = { react_key: 'wave', react_id: 'r1', name: 'wave', owner_id: 'bob', rev: 1, deleted: false, renderer: 'gif', static_path: 'media/x', animation_path: null, sha256: 'a'.repeat(64), parts: { idle: { media_id: 'part-1', sha256: sha, bytes: png.byteLength } } };
    const reactsFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('/api/media/')) {
        gets.push(url);
        return new Response(png);
      }
      if (url === '/api/reacts/wave') return Response.json(WAVE);
      if (url.startsWith('/api/reacts?')) return Response.json({ reacts: [WAVE], rev: 1 });
      return new Response(null, { status: 404 });
    };
    const t = await setup({ reactsFetch });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'chat online');
    p.send({ type: 'wantReactPart', key: 'wave', part: 'idle' });
    p.send({ type: 'wantReactPart', key: 'wave', part: 'idle' });
    const kept = async () => t.parts.keys('chat-react-parts').includes(`/react-parts/${sha}`);
    for (let n = 0; n < 800 && !(await kept()); n++) await sleep(5);
    expect(await kept()).toBe(true);
    expect(gets).toEqual(['/api/media/part-1']);
  });

  it('a part evicted from Cache Storage (missingFile) is downloaded again', async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
    const sha = bytesToHex(sha256(png));
    const gets: string[] = [];
    const WAVE = { react_key: 'wave', react_id: 'r1', name: 'wave', owner_id: 'bob', rev: 1, deleted: false, renderer: 'gif', static_path: 'media/x', animation_path: null, sha256: 'a'.repeat(64), parts: { idle: { media_id: 'part-1', sha256: sha, bytes: png.byteLength } } };
    const reactsFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('/api/media/')) {
        gets.push(url);
        return new Response(png);
      }
      if (url === '/api/reacts/wave') return Response.json(WAVE);
      if (url.startsWith('/api/reacts?')) return Response.json({ reacts: [WAVE], rev: 1 });
      return new Response(null, { status: 404 });
    };
    const t = await setup({ reactsFetch });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'chat online');
    p.send({ type: 'wantReactPart', key: 'wave', part: 'idle' });
    p.send({ type: 'wantReactPart', key: 'wave', part: 'idle' });
    const kept = async () => t.parts.keys('chat-react-parts').includes(`/react-parts/${sha}`);
    for (let n = 0; n < 800 && !(await kept()); n++) await sleep(5);
    expect(await kept()).toBe(true);
    expect(gets).toEqual(['/api/media/part-1']);
    // The browser evicts it; the page's read fails and it says so.
    await (await t.parts.caches.open('chat-react-parts')).delete(`/react-parts/${sha}`);
    expect(await kept()).toBe(false);
    p.send({ type: 'wantReactPart', key: 'wave', part: 'idle', missingFile: true });
    for (let n = 0; n < 800 && !(await kept()); n++) await sleep(5);
    expect(await kept()).toBe(true);
    expect(gets).toEqual(['/api/media/part-1', '/api/media/part-1']);
  });

  it('prefetches the panel\'s reacts into the part store when the page asks', async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
    const sha = bytesToHex(sha256(png));
    const gets: string[] = [];
    const WAVE = { react_key: 'wave', react_id: 'r1', name: 'wave', owner_id: 'bob', rev: 1, deleted: false, renderer: 'gif', static_path: 'media/x', animation_path: null, sha256: 'a'.repeat(64), parts: { idle: { media_id: 'part-1', sha256: sha, bytes: png.byteLength } } };
    const reactsFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('/api/media/')) {
        gets.push(url);
        return new Response(png);
      }
      if (url === '/api/reacts/wave') return Response.json(WAVE);
      if (url.startsWith('/api/reacts?')) return Response.json({ reacts: [WAVE], rev: 1 });
      return new Response(null, { status: 404 });
    };
    const t = await setup({ reactsFetch });
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'chat online');
    p.send({ type: 'prefetchReactParts', keys: ['wave'] });
    const kept = async () => t.parts.keys('chat-react-parts').includes(`/react-parts/${sha}`);
    for (let n = 0; n < 800 && !(await kept()); n++) await sleep(5);
    expect(await kept()).toBe(true);
    expect(gets).toEqual(['/api/media/part-1']);
  });

  it('aborts an in-flight custom react upload on sign-out', async () => {
    const t = await setup();
    const p = t.peer();
    t.media.before = (request) => new Promise<void>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'chat online');
    const file = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'react.svg', { type: 'image/svg+xml' });
    const still = new File([Uint8Array.of(0x89, 80, 78, 71, 13, 10, 26, 10)], 'react.png', { type: 'image/png' });
    p.send({ type: 'action', id: 62, action: { type: 'reactUpload', file, still, name: 'React' } });
    await waitFor(() => t.media.requests.length === 1, 'the media upload to start');
    p.send({ type: 'signOut', clearLocal: false });
    await waitFor(() => t.media.requests[0]!.signal.aborted, 'the media request to abort', 1000);
  });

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
    const unblock = await t.blockWrites(name!, 'messages');
    cleanups.push(unblock);
    p.send({ type: 'action', id: 1, action: { type: 'send', convId: 1, body: 'in flight', clientMsgId: '1700000000001', ts: 1700000000001 } });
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
    // In the server's log, not pushed: the session's getDifference brings them.
    for (let seq = 1; seq <= total; seq++) t.server.hold(1, seq, `m${seq}`);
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
    p.send({ type: 'action', id: 7, action: { type: 'send', convId: 1, body: 'hello', clientMsgId: '1700000000001', ts: 1700000000001 } });
    await waitFor(() => p.posted.some((m) => m.type === 'reply' && m.id === 7), 'the reply');
    expect(p.posted).toContainEqual({ type: 'reply', id: 7, ok: true });
    await waitFor(() => viewOf(p.posted).some((m) => m.body === 'hello' && m.state === 'sent'), 'the message to be sent');
    const mine = viewOf(p.posted).filter((m) => m.body === 'hello');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ convId: 1, seq: 1, sender: USER, state: 'sent' });
  });

  it('every row the page gets for a send is keyed by the id the page minted, so the page keeps one row', async () => {
    const t = await setup();
    const p = t.peer();
    t.attach(p);
    await waitFor(() => p.statuses().includes('online'), 'status online');
    p.send({ type: 'action', id: 7, action: { type: 'send', convId: 1, body: 'hello', clientMsgId: '1700000000001', ts: 1700000000001 } });
    await waitFor(() => viewOf(p.posted).some((m) => m.body === 'hello' && m.state === 'sent'), 'the message to be sent');
    const rows = p.posted.flatMap((m) => (m.type === 'delta' ? m.upsert : m.type === 'snapshot' ? Object.values(m.byConv).flat() : []))
      .filter((m) => m.body === 'hello');
    expect(rows).not.toHaveLength(0);
    for (const m of rows) expect(m.key).toBe('1700000000001');
  });

  it('a hole filled later by getDifference reaches the page, below rows it already has', async () => {
    const t = await setup();
    const a = t.peer();
    t.attach(a);
    await waitFor(() => a.statuses().includes('online'), 'status online');
    t.server.push(1, 1, 'one');
    await waitFor(() => viewOf(a.posted).length === 1, 'the first message');
    // 2 is lost on the way; 3 arrives and is shown at once, then the gap timer fetches 2.
    t.server.hold(1, 2, 'two');
    t.server.push(1, 3, 'three');
    await waitFor(() => viewOf(a.posted).some((m) => m.body === 'three'), 'the message above the hole');
    await waitFor(() => viewOf(a.posted).some((m) => m.body === 'two'), 'the filled hole', 3000);
    expect(viewOf(a.posted).map((m) => m.seq).sort((x, y) => x! - y!)).toEqual([1, 2, 3]);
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
  it('older posts the page before a seq from the store, and asks the server once the store runs out', async () => {
    const history: Parameters<typeof fakeServer>[1] = new Map([[1, Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, body: `m${i + 1}` }))]]);
    const t = await setup({ history });
    const a = t.peer();
    t.attach(a);
    await waitFor(() => viewOf(a.posted).length === 120, 'the catch-up');
    a.send({ type: 'older', id: 7, convId: 1, beforeSeq: 71 });
    await waitFor(() => a.posted.some((m) => m.type === 'older'), 'the older page');
    const first = a.posted.find((m) => m.type === 'older')!;
    expect(first).toMatchObject({ type: 'older', id: 7, convId: 1, more: true });
    expect((first as Extract<FromWorker, { type: 'older' }>).messages.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 21));
    // Only 20 are stored below 21: the server is asked for the page before them, and it says nothing older is left.
    a.send({ type: 'older', id: 8, convId: 1, beforeSeq: 21 });
    await waitFor(() => a.posted.filter((m) => m.type === 'older').length === 2, 'the second older page');
    const second = a.posted.filter((m) => m.type === 'older')[1] as Extract<FromWorker, { type: 'older' }>;
    expect(second.messages.map((m) => m.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(second.more).toBe(false);
    expect(t.server.historyAsked).toContainEqual([1, 21]);
  });

  it('a reload shows the reactions the device stored, as totals', async () => {
    const t = await setup();
    const a = t.peer();
    t.attach(a);
    await waitFor(() => a.statuses().includes('syncing'), 'status syncing');
    t.server.push(1, 1, 'kept');
    await waitFor(() => viewOf(a.posted).length === 1, 'the message');
    a.send({ type: 'signOut', clearLocal: false });
    await waitFor(() => a.statuses().at(-1) === 'off', 'status off');
    // What earlier sessions saved: 3 hearts nobody on this device can name, as the message's one record at its reaction_rev.
    const [dbName] = t.dbNames();
    const request = t.base.open(dbName!);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['messages', 'messageReacts'], 'readwrite');
      const messages = tx.objectStore('messages');
      const got = messages.index('byServer').get([1, 1]);
      got.onsuccess = () => messages.put({ ...got.result, reactionRev: 7 });
      tx.objectStore('messageReacts').put({ convId: 1, serverId: 1, reacts: { '': { heart: 3 } }, reactedAt: null });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();

    const b = t.peer();
    t.attach(b);
    await waitFor(() => b.posted.some((m) => m.type === 'snapshot' && Object.keys(m.byConv).length > 0), 'a snapshot');
    expect(viewOf(b.posted).find((m) => m.body === 'kept')?.reacts).toEqual({ rows: [{ userId: '', reactKey: 'heart', count: 3 }], pending: false, failed: false });
  });

  describe('attachments', () => {
    const MEDIA_ID = '0b9e6a4e-6f1f-4d8e-9a3c-2f1d5b7c8e90';
    /** 5 KiB and a bit: six 1 KiB chunks at the fake service's chunk size. */
    const bytes = () => Uint8Array.from({ length: 5 * 1024 + 10 }, (_, i) => (i * 31) % 251);
    const sendFile = (p: Peer, id: number, file: File, clientMsgId = String(1_700_000_000_000 + id)) =>
      p.send({ type: 'action', id, action: { type: 'sendFile', convId: 1, body: '', clientMsgId, ts: Number(clientMsgId), file } });
    const replyTo = async (p: Peer, id: number) => {
      await waitFor(() => p.posted.some((m) => m.type === 'reply' && m.id === id), `reply ${id}`);
      return p.posted.find((m) => m.type === 'reply' && m.id === id);
    };
    const sentWithMedia = (p: Peer) => viewOf(p.posted).find((m) => m.state === 'sent' && m.attachment?.mediaId);
    const puts = (t: Awaited<ReturnType<typeof setup>>, from = 0) =>
      t.media.requests.slice(from).filter((r) => r.method === 'PUT').map((r) => Number(r.path.split('/').at(-1)));

    async function outboxEmpties(t: Awaited<ReturnType<typeof setup>>, name: string) {
      let left = -1;
      await waitFor(() => { void t.outboxRows(name).then((rows) => { left = rows.length; }); return left === 0; }, 'an empty outbox');
    }

    async function online() {
      const t = await setup();
      const p = t.peer();
      t.attach(p);
      await waitFor(() => p.statuses().includes('online'), 'status online');
      return { t, p, name: t.dbNames()[0]! };
    }

    it('a sendFile persists the blob before the upload starts', async () => {
      const { t, p, name } = await online();
      let atStart: OutboxRow[] | null = null;
      t.media.before = async (req) => {
        if (req.method === 'POST' && req.path === '/media' && !atStart) atStart = await t.outboxRows(name);
      };
      const data = bytes();
      sendFile(p, 1, new File([data], 'photo.png'));
      expect(await replyTo(p, 1)).toEqual({ type: 'reply', id: 1, ok: true });
      await waitFor(() => atStart !== null, 'the first start');
      expect(atStart!).toHaveLength(1);
      const blob = atStart![0]!.attachment!.blob;
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data);
      expect(atStart![0]!.attachment).toMatchObject({ name: 'photo.png', size: data.length, mime: 'image/png' });
    });

    it('an uploading message shows, then is sent with its attachment', async () => {
      const { t, p } = await online();
      // The upload waits until the page has seen the row uploading.
      let go!: () => void;
      const held = new Promise<void>((resolve) => { go = resolve; });
      t.media.before = () => held;
      sendFile(p, 1, new File([bytes()], 'photo.png'));
      await waitFor(() => viewOf(p.posted).some((m) => m.state === 'uploading'), 'an uploading row');
      go();
      expect(viewOf(p.posted).find((m) => m.state === 'uploading')?.attachment).toEqual({ mediaId: null, name: 'photo.png', size: bytes().length, kind: 'image' });
      await waitFor(() => sentWithMedia(p) !== undefined, 'the sent message');
      expect(sentWithMedia(p)?.attachment).toMatchObject({ name: 'photo.png', size: bytes().length, kind: 'image' });
    });

    it('a sent message deletes the blob', async () => {
      const { t, p, name } = await online();
      sendFile(p, 1, new File([bytes()], 'photo.png'));
      await waitFor(() => sentWithMedia(p) !== undefined, 'the sent message');
      await outboxEmpties(t, name);
    });

    it('discard deletes the blob', async () => {
      const { t, p, name } = await online();
      t.zl.faults.status.set('POST /media', 413);
      sendFile(p, 1, new File([bytes()], 'big.bin'));
      await waitFor(() => viewOf(p.posted).some((m) => m.state === 'failed'), 'a failed row');
      const key = viewOf(p.posted).find((m) => m.state === 'failed')!.key;
      expect((await t.outboxRows(name)).map((r) => r.attachment?.name)).toEqual(['big.bin']);
      p.send({ type: 'action', id: 2, action: { type: 'discard', clientMsgId: key } });
      expect(await replyTo(p, 2)).toEqual({ type: 'reply', id: 2, ok: true });
      await waitFor(() => !viewOf(p.posted).some((m) => m.key === key), 'the row to go');
      await outboxEmpties(t, name);
    });

    it('a restored outbox resumes and sends only the missing chunks', async () => {
      const { t, p: a } = await online();
      // Two chunks reach the service, then every request hangs until the tab lets go.
      let passed = 0;
      t.media.before = (req) => {
        if (req.method !== 'PUT' || passed++ < 2) return;
        return new Promise<void>((_resolve, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason as Error), { once: true }));
      };
      sendFile(a, 1, new File([bytes()], 'photo.png'));
      await waitFor(() => passed >= 3, 'the upload to stall');
      const stored = new Set([...t.zl.uploads.values()][0]!.chunks.keys());
      expect(stored.size).toBe(2);
      a.send({ type: 'signOut', clearLocal: false });
      await waitFor(() => a.statuses().at(-1) === 'off', 'status off');
      t.media.before = null;
      const mark = t.media.requests.length;
      const b = t.peer();
      t.attach(b);
      await waitFor(() => sentWithMedia(b) !== undefined, 'the resumed upload to be sent');
      const resent = puts(t, mark);
      expect(resent.filter((i) => stored.has(i))).toEqual([]);
      expect(new Set([...stored, ...resent]).size).toBe(6);
    });

    it('a quota error refuses the send and keeps nothing', async () => {
      const { t, p, name } = await online();
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        if (this.name === 'messages' && (value as MessageRow).file) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return put.call(this, value, key);
      };
      cleanups.push(() => { IDBObjectStore.prototype.put = put; });
      sendFile(p, 1, new File([bytes()], 'photo.png'));
      expect(await replyTo(p, 1)).toEqual({ type: 'reply', id: 1, ok: false, error: 'E_ATTACHMENT_NOT_SAVED' });
      expect(await t.outboxRows(name)).toEqual([]);
      // The refused file must not ride along with the next save, nor show on the page.
      p.send({ type: 'action', id: 2, action: { type: 'send', convId: 1, body: 'after', clientMsgId: '1700000000002', ts: 1700000000002 } });
      expect(await replyTo(p, 2)).toEqual({ type: 'reply', id: 2, ok: true });
      await waitFor(() => viewOf(p.posted).some((m) => m.body === 'after' && m.state === 'sent'), 'the text to be sent');
      const rows = p.posted.flatMap((m) => (m.type === 'delta' ? m.upsert : m.type === 'snapshot' ? Object.values(m.byConv).flat() : []));
      expect(rows.filter((m) => m.attachment !== null)).toEqual([]);
      expect(t.media.requests).toEqual([]);
    });

    it('progress reaches the page', async () => {
      const { p } = await online();
      sendFile(p, 1, new File([bytes()], 'photo.png'));
      await waitFor(() => sentWithMedia(p) !== undefined, 'the sent message');
      const progress = p.posted.filter((m) => m.type === 'progress');
      expect(progress.length).toBeGreaterThan(0);
      expect(progress.at(-1)).toEqual({ type: 'progress', clientMsgId: sentWithMedia(p)!.key, done: 6, total: 6 });
    });

    it('refuses an empty or oversize file without queueing it', async () => {
      const { t, p, name } = await online();
      sendFile(p, 1, new File([], 'empty.txt'));
      const huge = new File([new Uint8Array(1)], 'huge.bin');
      Object.defineProperty(huge, 'size', { value: MAX_UPLOAD_BYTES + 1 });
      sendFile(p, 2, huge);
      expect(await replyTo(p, 1)).toEqual({ type: 'reply', id: 1, ok: false, error: 'E_ATTACHMENT_UNREADABLE' });
      expect(await replyTo(p, 2)).toEqual({ type: 'reply', id: 2, ok: false, error: 'E_ATTACHMENT_TOO_LARGE' });
      expect(await t.outboxRows(name)).toEqual([]);
    });

    it('received messages carry the attachment', async () => {
      const t = await setup({ history: new Map([[1, [{ seq: 1, body: '', attachment: { media_id: MEDIA_ID, name: 'cat.png', size: 2048, mime: 'image/png', sha256: 'a'.repeat(64) } }]]]) });
      const p = t.peer();
      t.attach(p);
      await waitFor(() => viewOf(p.posted).length === 1, 'the message');
      expect(viewOf(p.posted)[0]?.attachment).toEqual({ mediaId: MEDIA_ID, name: 'cat.png', size: 2048, kind: 'image' });
    });
  });
});
