import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from '../../../src/chat/adapters/server/client';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { MediaError, type MediaClient } from '../../../src/chat/adapters/media/media-api';
import type { UploadOptions } from '../../../src/chat/adapters/media/uploader';
import type { FromChat } from '../../../src/chat/adapters/port/port-protocol';
import { createChatRuntime, MAX_UPLOAD_RETRIES, type ChatRuntimeDeps } from '../../../src/chat/runtime';
import type { ChatPersistence, OutboxEntry as ApplicationOutboxEntry, PersistenceSnapshot } from '../../../src/chat/application/persistence';
import type { AttachmentSourceRegistry } from '../../../src/chat/adapters/media/attachment-source-registry';
import { openPersistenceHarness as openDalStore } from '../../helpers/persistence-harness';
import { DAL_PORT_ID, fakeDalPort } from '../../helpers/fake-dal-port';
import { createLogger } from '../../../src/platform/logger';
import type { OutboxAttachment, StoredMessage } from '../../../src/shared/ipc/dal';

/** An unsent row as the DB process holds it: the attachment by path. */
type OutboxEntry = Omit<ApplicationOutboxEntry, 'attachment'> & { attachment?: OutboxAttachment };
import { attachmentKind, mimeForName } from '../../../src/shared/media';
import { fakeDifference, memorySync, pushOf } from '../../helpers/memory-sync';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
import { openDalLink } from '../../helpers/dal-link';
import { ackOne, sendItemsOf } from '../../helpers/send-batch';
import { createPortAsk } from '../../helpers/port-ask';

const MEDIA = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
const SHA = 'a'.repeat(64);
const CID = '99999999-0000-4000-8000-000000000001';
const file = { path: '/pics/cat.png', name: 'cat.png', size: 1234, mime: 'image/png' };

function engineSetup() {
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const persisted: StoredMessage[] = [];
  const engine = createEngine({
    user: 'bob',
    schedule: (fn, ms) => {
      if (ms !== 0) return () => undefined;
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    send: (type, payload) => sent.push({ type, payload: payload as Record<string, unknown> }),
    persistState: () => undefined,
    changed: () => undefined,
    phase: () => undefined,
    applyUpdates: async (page) => { persisted.push(...page.messages); },
    difference: () => fakeDifference(),
  });
  engine.onConnected();
  sent.length = 0;
  const sends = () => sendItemsOf(sent);
  const sendTurn = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { engine, sends, persisted, sendTurn };
}

describe('engine: attachments in the outbox', () => {
  it('sends later text while a photo uploads and puts the photo in a subsequent batch', async () => {
    const t = engineSetup();
    await t.engine.submit({ clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: file.path, name: file.name, size: file.size, mime: file.mime, sha256: SHA } });
    await t.engine.submit({ clientMsgId: 't', convId: 1, body: 'look', ts: 2 });
    await t.engine.submit({ clientMsgId: 'o', convId: 2, body: 'other conv', ts: 3 });
    expect(t.engine.outbox.get('p')!.state).toBe('uploading');
    await t.sendTurn();
    expect(t.sends().map((s) => s.client_msg_id)).toEqual(['t', 'o']);

    t.engine.handle(FrameType.AckBatch, ackOne(1, { client_msg_id: 't', server_msg_id: 'st', server_id: 1, ts: 9, pts: 1, pts_count: 1 }));
    void t.engine.uploaded('p', MEDIA);
    await t.sendTurn();
    expect(t.sends().at(-1)).toEqual({
      conv_id: 1, client_msg_id: 'p', body: '',
      attachment: { media_id: MEDIA, name: 'cat.png', size: 0, mime: '', sha256: '' },
    });
    t.engine.handle(FrameType.AckBatch, ackOne(1, { client_msg_id: 'p', server_msg_id: 'sp', server_id: 2, ts: 10, pts: 2, pts_count: 1 }));
    await flush();
    expect(t.persisted.at(-1)).toEqual({
      convId: 1, serverId: 2, serverMsgId: 'sp', sender: 'bob', body: '', ts: 10,
      attachment: { mediaId: MEDIA, name: 'cat.png', size: 1234, mime: 'image/png', sha256: SHA },
      clientMsgId: 'p',
    });
  });

  it('keeps a failed upload out of batches', async () => {
    const t = engineSetup();
    await t.engine.submit({ clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: file.path, name: file.name, size: file.size, mime: file.mime, sha256: SHA } });
    await t.engine.submit({ clientMsgId: 't', convId: 1, body: 'after', ts: 2 });
    void t.engine.uploadFailed('p');
    expect(t.engine.outbox.get('p')!.state).toBe('failed');
    await t.sendTurn();
    expect(t.sends().map((s) => s.client_msg_id)).toEqual(['t']);
  });

  it('ignores uploaded/uploadFailed for an entry that is not uploading', async () => {
    const t = engineSetup();
    await t.engine.submit({ clientMsgId: 't', convId: 1, body: 'x', ts: 1 });
    void t.engine.uploaded('t', MEDIA);
    void t.engine.uploadFailed('t');
    void t.engine.uploaded('missing', MEDIA);
    expect(t.engine.outbox.get('t')).toMatchObject({ state: 'pending' });
    expect(t.engine.outbox.get('t')).not.toHaveProperty('attachment');
  });

  it('stores the attachment the server pushes', async () => {
    const t = engineSetup();
    t.engine.handle(FrameType.MsgBatch, pushOf({
      conv_id: 1,
      server_id: 1,
      server_msg_id: 's1',
      sender: 'alice',
      body: '',
      ts: 5,
      attachment: { media_id: MEDIA, name: 'clip.mp4', size: 99, mime: 'video/mp4', sha256: SHA },
    }));
    await flush();
    expect(t.persisted[0]!.attachment).toEqual({ mediaId: MEDIA, name: 'clip.mp4', size: 99, mime: 'video/mp4', sha256: SHA });
  });
});

describe('dal store: attachments', () => {
  it('round-trips an uploading entry and an attachment line', async () => {
    const link = openDalLink();
    try {
      const store = await openDalStore(link.client, createLogger([]));
      const entry: ApplicationOutboxEntry = { clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { source: store.sources.register(file.path), name: file.name, size: file.size, mime: file.mime, sha256: SHA } };
      store.outbox.set('p', entry);
      store.convs.set(1, { cursor: 1, lastSeq: 1, readSeq: 0 });
      const line: StoredMessage = { convId: 1, serverId: 1, serverMsgId: 's', sender: 'alice', body: '', ts: 2, attachment: { mediaId: MEDIA, name: 'a.png', size: 5, mime: 'image/png', sha256: SHA } };
      await store.applyUpdates({ messages: [line], syncedIds: new Map([[1, 1]]), pts: 1 });
      void store.saveState();
      await store.flush();
      const reopened = await openDalStore(link.client, createLogger([]));
      expect(reopened.outbox.get('p')?.attachment && reopened.sources.resolve(reopened.outbox.get('p')!.attachment!.source)).toBe(file.path);
      expect(reopened.convs.get(1)!.cursor).toBe(1);
      expect(link.databases[0]!.mediaInfo(MEDIA)).toEqual(line.attachment);
    } finally {
      link.close();
    }
  });
});

describe('MIME from the extension', () => {
  it.each([
    ['cat.PNG', 'image/png'],
    ['a.b.jpeg', 'image/jpeg'],
    ['clip.mp4', 'video/mp4'],
    ['page.html', 'application/octet-stream'],
    ['vector.svg', 'application/octet-stream'],
    ['.png', 'application/octet-stream'],
    ['noext', 'application/octet-stream'],
  ])('%s → %s', (name, mime) => {
    expect(mimeForName(name)).toBe(mime);
  });

  it('only the inline allowlist renders; everything else is a file', () => {
    expect(attachmentKind('image/png')).toBe('image');
    expect(attachmentKind('video/webm')).toBe('video');
    expect(attachmentKind('image/svg+xml')).toBe('file');
    expect(attachmentKind('application/pdf')).toBe('file');
  });
});

function memoryStore(outbox: OutboxEntry[] = [], sources?: AttachmentSourceRegistry): ChatPersistence & ReturnType<typeof memorySync> {
  const snapshot: PersistenceSnapshot = {
    convs: new Map(),
    outbox: new Map(outbox.map((entry) => [entry.clientMsgId, {
      clientMsgId: entry.clientMsgId,
      convId: entry.convId,
      body: entry.body,
      ts: entry.ts,
      state: entry.state,
      ...(entry.attachment && { attachment: { source: sources?.register(entry.attachment.path) ?? entry.attachment.path, name: entry.attachment.name, size: entry.attachment.size, mime: entry.attachment.mime, ...(entry.attachment.sha256 && { sha256: entry.attachment.sha256 }), ...(entry.attachment.mediaId && { mediaId: entry.attachment.mediaId }) } }),
    }])),
    ids: { last: 0, recent: new Map() },
  };
  return {
    load: async () => snapshot,
    append: async (batch) => ({ ...batch, ok: true, committed: { ...batch.proposed } }),
    save: async () => ({ ok: true }),
    flush: async () => undefined,
    ...memorySync(),
  };
}

const KEY = '99999999-0000-4000-8000-0000000000aa';
// The first id the runtime mints while the test clock reads 0: one above the empty high-water mark.
const MINTED = '1';

function runtimeSetup(opts: { outbox?: OutboxEntry[]; deps?: Partial<ChatRuntimeDeps> } = {}) {
  const posts: FromChat[] = [];
  const lines: string[] = [];
  let client!: ClientOptions;
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  const uploads: { opts: UploadOptions; resolve(v: { mediaId: string }): void; reject(e: unknown): void }[] = [];
  const mediaClients: unknown[] = [];
  let clock = 0;
  const deps: ChatRuntimeDeps = {
    post: (m) => posts.push(m),
    log: createLogger([(l) => lines.push(l)]),
    openStore: async (_dal, sources) => memoryStore(opts.outbox, sources),
    createDifference: () => fakeDifference(),
    createClient: (o) => {
      client = o;
      return { start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn(), send: (type, payload) => (sent.push({ type, payload: payload as Record<string, unknown> }), true) };
    },
    createMediaClient: (o) => (mediaClients.push(o), {} as MediaClient),
    upload: (o) => new Promise((resolve, reject) => uploads.push({ opts: o, resolve, reject })),
    hashFile: async () => SHA,
    statFile: async () => ({ isFile: () => true, size: file.size }),
    schedule: (fn, ms) => {
      if (ms === 0) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      }
      const t = { fn, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    now: () => clock,
    ...opts.deps,
  };
  const runtime = createChatRuntime(deps);
  const ask = createPortAsk(runtime, posts, CID);
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  // null: a server whose HELLO_OK names no media service.
  const start = async (media: string | null = 'http://127.0.0.1:8001') => {
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] } });
    await settle();
    client.onState('syncing', 'cs-1', media ?? undefined);
    client.engine.onConnected();
    await settle();
  };
  let n = 0;
  const attach = async (patch: Record<string, unknown> = {}) => {
    const requestId = `r${++n}`;
    runtime.handle({ type: 'request', correlationId: CID, requestId, op: { op: 'attach', convId: 1, body: '', requestKey: KEY, file, ...patch } });
    await settle();
    return posts.find((p) => p.type === 'reply' && p.requestId === requestId);
  };
  const sends = () => sendItemsOf(sent);
  const events = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).map((l) => l.event);
  const tick = (ms: number) => (clock += ms);
  const fire = async () => {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
    await settle();
  };
  return { runtime, ask, posts, uploads, mediaClients, attach, start, settle, sends, events, tick, fire, client: () => client };
}

describe('runtime: attach and upload', () => {
  it('retries recording a completed upload without uploading the file again', async () => {
    let failSave = false;
    const store = memoryStore();
    store.save = async () => { if (failSave) { failSave = false; return { ok: false }; } return { ok: true }; };
    const t = runtimeSetup({ deps: { openStore: async () => store } });
    await t.start();
    await t.attach();
    failSave = true;
    t.uploads[0]!.resolve({ mediaId: MEDIA });
    await t.settle();
    expect(t.sends()).toEqual([]);
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
    await t.fire();
    expect(t.uploads).toHaveLength(1);
    expect(t.sends().at(-1)).toMatchObject({ attachment: { media_id: MEDIA } });
  });

  it('retries recording an exhausted upload failure without another network attempt', async () => {
    let failSave = false;
    const store = memoryStore();
    store.save = async () => { if (failSave) { failSave = false; return { ok: false }; } return { ok: true }; };
    const t = runtimeSetup({ deps: { openStore: async () => store } });
    await t.start();
    await t.attach();
    for (let retry = 0; retry < MAX_UPLOAD_RETRIES; retry++) {
      t.uploads.at(-1)!.reject(new MediaError('unavailable', 503));
      await t.settle();
      await t.fire();
    }
    failSave = true;
    t.uploads.at(-1)!.reject(new MediaError('unavailable', 503));
    await t.settle();
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
    t.client().onState('offline', null);
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:8001');
    await t.settle();
    expect(t.uploads).toHaveLength(5);
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('failed');
  });

  it('retains source tokens through pending persistence and releases them after shutdown drains', async () => {
    let sources!: AttachmentSourceRegistry;
    let finish!: (result: { ok: true }) => void;
    let captured!: PersistenceSnapshot;
    const gate = new Promise<{ ok: true }>((resolve) => { finish = resolve; });
    const pending: OutboxEntry = { clientMsgId: '10', convId: 1, body: '', ts: 1, state: 'uploading', attachment: file };
    const t = runtimeSetup({ deps: { openStore: async (_dal, registry) => {
      sources = registry;
      const store = memoryStore([pending], registry);
      store.save = async (snapshot) => { captured = snapshot; return gate; };
      return store;
    } } });
    await t.start();
    const token = captured.outbox.get('10')!.attachment!.source;
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    expect(sources.resolve(token)).toBe('/pics/cat.png');
    expect(t.posts).not.toContainEqual({ type: 'stopped' });
    finish({ ok: true });
    await t.settle();
    expect(t.posts).toContainEqual({ type: 'stopped' });
    expect(sources.resolve(token)).toBeNull();
    expect(t.client().engine.outbox.get('10')!.attachment!.sha256).toBeUndefined();
    expect(t.uploads).toEqual([]);
  });

  it('stops during hashing without waiting or recording its late result', async () => {
    let finish!: (hash: string) => void;
    const t = runtimeSetup({ deps: { hashFile: () => new Promise((resolve) => { finish = resolve; }) } });
    await t.start();
    await t.attach();
    t.runtime.handle({ type: 'stop' });
    await t.settle();
    expect(t.posts).toContainEqual({ type: 'stopped' });
    const postCount = t.posts.length;
    finish(SHA);
    await t.settle();
    expect(t.posts).toHaveLength(postCount);
    expect(t.uploads).toEqual([]);
    expect(t.client().engine.outbox.get(MINTED)!.attachment!.sha256).toBeUndefined();
  });

  it('does not upload after reconnect while the hash save is pending and fails', async () => {
    let finish!: (value: { ok: false }) => void;
    const gate = new Promise<{ ok: false }>((resolve) => { finish = resolve; });
    const pending: OutboxEntry = { clientMsgId: '10', convId: 1, body: '', ts: 1, state: 'uploading', attachment: file };
    const t = runtimeSetup({ deps: { openStore: async (_dal, sources) => { const store = memoryStore([pending], sources); store.save = async () => gate; return store; } } });
    await t.start();
    t.client().onState('offline', null, undefined);
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:8001');
    await t.settle();
    expect(t.uploads).toHaveLength(0);
    finish({ ok: false });
    await t.settle();
    expect(t.uploads).toHaveLength(0);
  });
  it('starts a pending attachment when a same-key retry confirms a previously failed save', async () => {
    let failNextSave = false;
    const store = memoryStore();
    const save = store.save.bind(store);
    store.save = async (snapshot) => {
      if (failNextSave) {
        failNextSave = false;
        return { ok: false };
      }
      return save(snapshot);
    };
    const t = runtimeSetup({ deps: { openStore: async () => store } });
    await t.start();

    failNextSave = true;
    expect(await t.attach()).toMatchObject({ ok: false, code: 'E_CHAT_UNAVAILABLE' });
    expect(t.uploads).toHaveLength(0);
    expect(await t.attach()).toMatchObject({ ok: true, data: { clientMsgId: MINTED } });
    expect(t.uploads).toHaveLength(1);
  });

  it('uploads with the chat identity, then sends the reference over the socket', async () => {
    const t = runtimeSetup();
    await t.start();
    expect(await t.attach()).toEqual({ type: 'reply', requestId: 'r1', ok: true, data: { clientMsgId: MINTED } });
    expect(t.mediaClients[0]).toMatchObject({ base: 'http://127.0.0.1:8001', user: 'bob', device: 'pc' });
    expect(t.uploads[0]!.opts.file).toEqual({ size: 1234, sha256: SHA, mime: 'image/png', name: 'cat.png' });
    expect(t.sends()).toEqual([]);
    t.uploads[0]!.resolve({ mediaId: MEDIA });
    await t.settle();
    expect(t.sends()).toEqual([{ conv_id: 1, client_msg_id: MINTED, body: '', attachment: { media_id: MEDIA, name: 'cat.png', size: 0, mime: '', sha256: '' } }]);
  });

  it('answers E_MEDIA_UNAVAILABLE when connected to a server with no usable media URL', async () => {
    const t = runtimeSetup();
    await t.start('http://10.0.0.5:8001');
    expect(await t.attach()).toMatchObject({ ok: false, code: 'E_MEDIA_UNAVAILABLE' });
    expect(t.uploads).toHaveLength(0);
  });

  it('answers E_ATTACHMENT_UNREADABLE when the file is not the one main stat-ed', async () => {
    const t = runtimeSetup({ deps: { statFile: async () => ({ isFile: () => true, size: 1 }) } });
    await t.start();
    expect(await t.attach()).toMatchObject({ ok: false, code: 'E_ATTACHMENT_UNREADABLE' });
  });

  it('mints no id for a refused attach, so retrying the same request key queues the file', async () => {
    let size = 1;
    const t = runtimeSetup({ deps: { statFile: async () => ({ isFile: () => true, size }) } });
    await t.start();
    expect(await t.attach()).toMatchObject({ ok: false, code: 'E_ATTACHMENT_UNREADABLE' });
    size = file.size;
    expect(await t.attach()).toMatchObject({ ok: true, data: { clientMsgId: MINTED } });
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
  });

  it('throttles progress to one event per 100 ms, but always reports the last chunk', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    const progress = t.uploads[0]!.opts.onProgress!;
    progress(0, 4);
    progress(1, 4);
    t.tick(100);
    progress(2, 4);
    progress(3, 4);
    progress(4, 4);
    expect(t.posts.filter((p) => p.type === 'uploadProgress').map((p) => (p as { done: number }).done)).toEqual([2, 4]);
  });

  it('waits out an unreachable media service and tries again', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    t.uploads[0]!.reject(new MediaError('unavailable', 503));
    await t.settle();
    expect(t.events()).toContain('chat.upload_retry');
    await t.fire();
    expect(t.uploads).toHaveLength(2);
  });

  it.each([
    ['not ours', new MediaError('not_found', 404)],
    ['too large', new MediaError('too_large', 413)],
    ['refused after every round', new MediaError('rejected', 422)],
    ['a file read error', new Error('file shrank while uploading')],
  ])('fails the entry for %s', async (_, err) => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    t.uploads[0]!.reject(err);
    await t.settle();
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('failed');
  });

  it('aborts uploads when the socket drops and resumes them on the next HELLO_OK', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    const first = t.uploads[0]!.opts.signal!;
    t.client().onState('offline', null);
    expect(first.aborted).toBe(true);
    t.uploads[0]!.reject(new Error('upload aborted'));
    await t.settle();
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
    t.client().onState('syncing', 'cs-2', 'http://[::1]:8002');
    await t.settle();
    expect(t.uploads).toHaveLength(2);
    expect(t.mediaClients[1]).toMatchObject({ base: 'http://[::1]:8002' });
  });

  it('resumes an upload persisted before a restart, re-hashing the file first', async () => {
    const hashFile = vi.fn(async () => SHA);
    const entry: OutboxEntry = { clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { ...file, sha256: SHA } };
    const t = runtimeSetup({ outbox: [entry], deps: { hashFile } });
    await t.start();
    expect(hashFile).toHaveBeenCalledWith('/pics/cat.png');
    expect(t.uploads).toHaveLength(1);
  });

  it('fails a resumed upload whose file changed or vanished', async () => {
    const entry = (): OutboxEntry => ({ clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { ...file, sha256: SHA } });
    const changed = runtimeSetup({ outbox: [entry()], deps: { hashFile: async () => 'b'.repeat(64) } });
    await changed.start();
    expect(changed.client().engine.outbox.get('p')!.state).toBe('failed');
    expect(changed.uploads).toHaveLength(0);

    const gone = runtimeSetup({ outbox: [entry()], deps: { statFile: () => Promise.reject(new Error('ENOENT')) } });
    await gone.start();
    expect(gone.client().engine.outbox.get('p')!.state).toBe('failed');
  });

  it('counts uploading messages as pending in the status', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    expect(t.posts.filter((p) => p.type === 'status').at(-1)).toMatchObject({ pending: 1 });
  });
});

describe('review fixes: attach reply, stuck uploads, discard', () => {
  it('answers attach without hashing: the hash runs in the upload, off the request chain', async () => {
    let finishHash!: (sha: string) => void;
    const hashFile = vi.fn(() => new Promise<string>((r) => (finishHash = r)));
    const t = runtimeSetup({ deps: { hashFile } });
    await t.start();
    expect(await t.attach()).toMatchObject({ ok: true });
    // Another request is answered while the 200 MB hash is still running.
    t.ask('conv', { op: 'markRead', convId: 1 });
    await t.settle();
    expect(t.posts.find((p) => p.type === 'reply' && p.requestId === 'conv')).toMatchObject({ ok: true });
    expect(t.uploads).toHaveLength(0);
    finishHash(SHA);
    await t.settle();
    expect(t.uploads[0]!.opts.file.sha256).toBe(SHA);
    expect(t.client().engine.outbox.get(MINTED)!.attachment!.sha256).toBe(SHA);
  });

  it('a retry must hash to what the first attempt recorded', async () => {
    const hashes = [SHA, 'b'.repeat(64)];
    const t = runtimeSetup({ deps: { hashFile: async () => hashes.shift()! } });
    await t.start();
    await t.attach();
    t.uploads[0]!.reject(new MediaError('unavailable', 503));
    await t.settle();
    await t.fire();
    expect(t.uploads).toHaveLength(1);
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('failed');
  });

  it('fails waiting uploads when the server shares no files, so later text is not held behind them', async () => {
    const entry: OutboxEntry = { clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { ...file, sha256: SHA } };
    const text: OutboxEntry = { clientMsgId: 't', convId: 1, body: 'after', ts: 2, state: 'pending' };
    const t = runtimeSetup({ outbox: [entry, text] });
    await t.start(null);
    expect(t.client().engine.outbox.get('p')!.state).toBe('failed');
    expect(t.sends()).toEqual([{ conv_id: 1, client_msg_id: 't', body: 'after' }]);
  });

  it('gives up on an unreachable media service after the retry cap', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    for (let i = 0; i <= MAX_UPLOAD_RETRIES; i++) {
      t.uploads.at(-1)!.reject(new MediaError('unavailable', 503));
      await t.settle();
      await t.fire();
    }
    expect(t.uploads).toHaveLength(MAX_UPLOAD_RETRIES + 1);
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('failed');
  });

  it('upload fails 5 times → failed (G4: the first try + 4 retries)', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    for (let i = 0; i < 5; i++) {
      expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
      t.uploads.at(-1)!.reject(new MediaError('unavailable', 503));
      await t.settle();
      await t.fire();
    }
    expect(t.uploads).toHaveLength(5);
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('failed');
  });

  it('discards only a failed message', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    const discard = async (requestId: string) => {
      t.ask(requestId, { op: 'discard', clientMsgId: MINTED });
      await t.settle();
      return t.posts.find((p) => p.type === 'reply' && p.requestId === requestId);
    };
    expect(await discard('d1')).toMatchObject({ ok: true, data: { discarded: false } });
    t.uploads[0]!.reject(new MediaError('not_found', 404));
    await t.settle();
    expect(await discard('d2')).toMatchObject({ ok: true, data: { discarded: true } });
    expect(t.client().engine.outbox.has(MINTED)).toBe(false);
  });
});

describe('runtime: retry', () => {
  it('re-uploads a failed attachment from the start of its retry budget, and refuses anything not failed', async () => {
    const t = runtimeSetup();
    await t.start();
    await t.attach();
    const retry = async (requestId: string) => {
      t.ask(requestId, { op: 'retry', clientMsgId: MINTED });
      await t.settle();
      return t.posts.find((p) => p.type === 'reply' && p.requestId === requestId);
    };
    expect(await retry('retry-1')).toMatchObject({ data: { retried: false } });
    t.uploads[0]!.reject(new MediaError('not_found', 404));
    await t.settle();
    expect(await retry('retry-2')).toMatchObject({ data: { retried: true } });
    expect(t.client().engine.outbox.get(MINTED)!.state).toBe('uploading');
    expect(t.uploads).toHaveLength(2);
    t.uploads[1]!.resolve({ mediaId: MEDIA });
    await t.settle();
    expect(t.sends().at(-1)).toMatchObject({ client_msg_id: MINTED, attachment: { media_id: MEDIA } });
  });

  it('resends a failed text message', async () => {
    const t = engineSetup();
    await t.engine.submit({ clientMsgId: 't', convId: 1, body: 'hi', ts: 1 });
    await t.sendTurn();
    t.engine.handle(FrameType.AckBatch, ackOne(1, { client_msg_id: 't', code: 'bad_request' }, 'rejected'));
    expect(t.engine.outbox.get('t')!.state).toBe('failed');
    expect(t.engine.retry('t')).toBe(true);
    await t.sendTurn();
    expect(t.sends().filter((s) => s.client_msg_id === 't')).toHaveLength(2);
  });
});

describe('runtime: retry on a server that shares no files (C5)', () => {
  it('keeps the attachment failed and answers retried: false, so the conversation is not held', async () => {
    const entry: OutboxEntry = { clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'failed', attachment: { ...file, sha256: SHA } };
    const t = runtimeSetup({ outbox: [entry] });
    await t.start(null);
    t.ask('r', { op: 'retry', clientMsgId: 'p' });
    await t.settle();
    expect(t.posts.find((p) => p.type === 'reply' && p.requestId === 'r')).toMatchObject({ ok: true, data: { retried: false } });
    expect(t.client().engine.outbox.get('p')!.state).toBe('failed');
    t.ask('s', { op: 'send', convId: 1, body: 'after', requestKey: '99999999-0000-4000-8000-0000000000bb' });
    await t.settle();
    expect(t.sends()).toContainEqual(expect.objectContaining({ body: 'after' }));
  });

  it('still retries a failed attachment that already uploaded: only the SEND is repeated', async () => {
    const entry: OutboxEntry = { clientMsgId: 'p', convId: 1, body: '', ts: 1, state: 'failed', attachment: { ...file, sha256: SHA, mediaId: MEDIA } };
    const t = runtimeSetup({ outbox: [entry] });
    await t.start(null);
    t.ask('r', { op: 'retry', clientMsgId: 'p' });
    await t.settle();
    expect(t.posts.find((p) => p.type === 'reply' && p.requestId === 'r')).toMatchObject({ data: { retried: true } });
  });
});

describe('runtime: an empty node name (C14)', () => {
  it('still takes the media base from HELLO_OK', async () => {
    const t = runtimeSetup();
    t.runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    t.runtime.handle({ type: 'start', identity: { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] } });
    await t.settle();
    t.client().onState('syncing', '', 'http://127.0.0.1:8001');
    t.client().engine.onConnected();
    await t.settle();
    expect(await t.attach()).toMatchObject({ ok: true });
    expect(t.uploads).toHaveLength(1);
  });
});
