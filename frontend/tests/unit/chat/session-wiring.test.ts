import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserUploadManager } from '../../../src/chat/adapters/media/browser-upload-manager';
import { createBrowserMediaClient, MediaError } from '../../../src/chat/adapters/media/media-api';
import type { UploadManager } from '../../../src/chat/adapters/media/upload-coordination';
import { uploadFile } from '../../../src/chat/adapters/media/uploader';
import type { ClientOptions } from '../../../src/chat/adapters/server/client-core';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { createBlobSourceRegistry, type BlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import type { ChatPersistence, PersistenceSnapshot } from '../../../src/chat/application/persistence';
import { createSessionResources, type AttachmentWiring, type SessionUploadDeps } from '../../../src/chat/session-wiring';
import { createLogger } from '../../../src/platform/logger';
import type { OutboxEntry } from '../../../src/shared/domain/chat-domain';
import { fakeZlM3 } from '../../helpers/fake-zl-m3';
import { fakeDifference, memorySync } from '../../helpers/memory-sync';
import type { HistoryPageIn } from '../../../src/chat/application/history-sync';

const IDENTITY = { user: 'bob', device: 'web', servers: [{ host: '127.0.0.1', port: 7001 }] };

function memoryStore(outbox: Map<string, OutboxEntry> = new Map()): ChatPersistence & ReturnType<typeof memorySync> {
  const initial: PersistenceSnapshot = { convs: new Map(), outbox, ids: { last: 0, recent: new Map() } };
  return {
    load: async () => initial,
    append: async (batch) => ({ ...batch, ok: true, committed: { ...batch.proposed } }),
    save: async () => ({ ok: true }),
    flush: async () => undefined,
    ...memorySync(),
  };
}

const uploading = (id: string, source: string, size: number): OutboxEntry => ({
  clientMsgId: id, convId: 1, body: '', ts: Number(id), state: 'uploading',
  attachment: { source, name: 'a.bin', size, mime: 'application/octet-stream' },
});

/** The browser's wiring as Task 5 builds it, with the media client handed in. */
function blobWiring(makeMedia: Parameters<typeof createBrowserUploadManager>[0]['makeMedia'], sources = createBlobSourceRegistry()): AttachmentWiring<BlobSourceRegistry> {
  return {
    sources: () => sources,
    inspect: () => async () => null,
    createUploads: ({ sources: registry, ...deps }: SessionUploadDeps<BlobSourceRegistry>) =>
      createBrowserUploadManager({ ...deps, resolveBlob: (source) => registry.resolve(source), makeMedia, upload: uploadFile }),
    mediaBase: (raw) => (raw === undefined ? null : '/api'),
  };
}

async function open(attachments: AttachmentWiring<BlobSourceRegistry>, outbox?: Map<string, OutboxEntry>) {
  let client!: ClientOptions;
  const sent: { type: number; payload: unknown }[] = [];
  const lines: string[] = [];
  const onSignedOut = vi.fn();
  const opener = createSessionResources({
    openStore: async () => memoryStore(outbox),
    createDifference: () => fakeDifference(),
    connect: () => { throw new Error('not dialed'); },
    getToken: async () => 'token',
    onSignedOut,
    createClient: (opts) => {
      client = opts;
      return { start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn(), send: (type, payload) => (sent.push({ type, payload }), true) };
    },
    attachments,
    log: createLogger([(l) => lines.push(l)]),
    post: () => undefined,
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: Date.now,
  });
  const resources = await opener(IDENTITY, () => true);
  resources.start();
  const online = (media?: string) => {
    client.onState('syncing', 'cs-1', media);
    client.engine.onConnected();
  };
  const settle = async () => { for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r)); };
  const ack = (clientMsgId: string, seq: number) =>
    client.engine.handle(FrameType.Ack, { client_msg_id: clientMsgId, server_msg_id: `srv-${seq}`, conv_id: 1, server_id: seq, ts: seq });
  return { resources, online, ack, sent, lines, onSignedOut, settle };
}

describe('session wiring with a platform attachment wiring', () => {
  it('media base comes from the wiring', async () => {
    const kick = vi.fn();
    const uploads: UploadManager = { kick, startOne: vi.fn(), abort: vi.fn(), stop: vi.fn(), failAll: vi.fn(), resetAttempts: vi.fn() };
    const t = await open({ ...blobWiring(() => { throw new Error('unused'); }), createUploads: () => uploads });
    t.online('http://example.com:1');
    expect(kick).toHaveBeenCalledWith('/api');
    expect(t.resources.mediaAvailable()).toBe(true);
  });

  it('a 401 from media fails the upload without retrying', async () => {
    const sources = createBlobSourceRegistry();
    const bytes = randomBytes(100);
    const source = sources.register(new Blob([bytes]));
    const outbox = new Map([['1', uploading('1', source, bytes.length)]]);
    const start = vi.fn(async () => { throw new MediaError('session_ended', 401); });
    const t = await open(blobWiring(() => ({ start, status: vi.fn(), putChunk: vi.fn(), complete: vi.fn() }), sources), outbox);
    t.online('http://127.0.0.1:9000');
    await t.settle();
    expect(start).toHaveBeenCalledTimes(1);
    expect(t.resources.engine.outbox.get('1')!.state).toBe('failed');
    expect(t.lines.join('\n')).toContain('"reason":"session_ended"');
    expect(t.lines.join('\n')).not.toContain('chat.upload_retry');
    expect(t.onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('two sends of one blob both finish', async () => {
    const fake = fakeZlM3(1024);
    // The bridge adds identity in production; the fake service wants it.
    const bridged: typeof fetch = (input, init) => fake.fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), 'X-Chat-User': 'bob', 'X-Chat-Device': 'web' } });
    const sources = createBlobSourceRegistry();
    const blob = new Blob([randomBytes(3 * 1024 + 7)]);
    const outbox = new Map([['1', uploading('1', sources.register(blob), blob.size)], ['2', uploading('2', sources.register(blob), blob.size)]]);
    const t = await open(blobWiring((opts) => createBrowserMediaClient({ ...opts, base: 'http://127.0.0.1:9000', fetch: bridged }), sources), outbox);
    t.online('http://127.0.0.1:9000');
    await t.settle();
    // One conversation sends in order: the second goes out once the first is acknowledged.
    const first = t.sent.find((s) => s.type === FrameType.Send)!.payload as { client_msg_id: string };
    t.ack(first.client_msg_id, 1);
    await t.settle();
    const sends = t.sent.filter((s) => s.type === FrameType.Send).map((s) => s.payload as { client_msg_id: string; attachment: { media_id: string } });
    expect(sends.map((s) => s.client_msg_id).sort()).toEqual(['1', '2']);
    expect(sends[0]!.attachment.media_id).toBe(sends[1]!.attachment.media_id);
    expect(fake.uploads.size).toBe(1);
    expect(t.onSignedOut).not.toHaveBeenCalled();
  });
});

describe('session wiring: too far behind (spec F6, §11 D2)', () => {
  function tooFarSession(heads: { convId: number; lastServerId: number; readId: number; lastTs?: number }[], history?: (convId: number, before?: number) => Promise<HistoryPageIn>) {
    let client!: ClientOptions;
    const store = memoryStore();
    const difference = fakeDifference([{ updates: [], pts: 120, more: false, receipts: [], tooFar: { pts: 120, convs: heads } }]);
    if (history) difference.history = history;
    const posts: unknown[] = [];
    const opener = createSessionResources({
      openStore: async () => store,
      createDifference: () => difference,
      connect: () => { throw new Error('not dialed'); },
      getToken: async () => 'token',
      createClient: (opts) => {
        client = opts;
        return { start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn(), send: () => true };
      },
      log: createLogger([]),
      post: (m) => posts.push(m),
      schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      now: Date.now,
    });
    return { store, difference, posts, opener, client: () => client };
  }
  const settle = async () => { for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r)); };

  it('new device (pts 0): too_far lists the chats and their newest 50 load without opening them', async () => {
    const heads = [{ convId: 1, lastServerId: 60, readId: 58 }];
    const t = tooFarSession(heads);
    const rows = Array.from({ length: 50 }, (_, i) => ({ convId: 1, serverId: 11 + i, serverMsgId: `s${11 + i}`, sender: 'alice', body: `m${11 + i}`, ts: 11 + i }));
    t.difference.historyPages.push({ messages: rows, reactions: [], receipts: [] });
    const resources = await t.opener(IDENTITY, () => true);
    resources.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    t.client().engine.onConnected();
    await settle();
    // The snapshot is saved in one transaction (pts may go down, the heads list the chats), then a new loop from it.
    expect(t.store.pages[0]).toMatchObject({ messages: [], pts: 120, snapshot: true, heads });
    expect(t.difference.asked).toEqual([0, 120]);
    expect(t.difference.resets).toBe(1);
    expect(t.posts).toContainEqual({ type: 'changed', convId: 1 });
    expect(t.posts.filter((p) => (p as { type: string }).type === 'status').at(-1)).toMatchObject({ state: 'online' });
    // Once caught up, the chat's newest 50 are asked and saved; history_from is the oldest.
    expect(t.difference.historyAsked).toEqual([[1, undefined]]);
    expect(t.store.historyPages.map((p) => p.historyFrom)).toEqual([11]);
    // Opening it later asks nothing more: history_from is set.
    expect(await resources.history?.(1, false)).toEqual({ loaded: 0, more: true });
    expect(t.difference.historyAsked).toEqual([[1, undefined]]);
    // G7: the history rows never went through applyUpdates (pts, synced_id).
    expect(t.store.pages.flatMap((p) => p.messages)).toEqual([]);
  });

  it('too_far ranks chats by their last message time, not by how many messages they have (server_id)', async () => {
    // Chat 1 is a long-dead busy group (5000 messages, a month old); 2 is yesterday's 1:1; 3 is an hour old.
    const heads = [
      { convId: 1, lastServerId: 5000, readId: 0, lastTs: 1_000 },
      { convId: 2, lastServerId: 3, readId: 0, lastTs: 2_000 },
      { convId: 3, lastServerId: 40, readId: 0, lastTs: 3_000 },
      ...Array.from({ length: 20 }, (_, i) => ({ convId: 10 + i, lastServerId: 100 + i, readId: 0, lastTs: 10_000 + i })),
    ];
    const asked: number[] = [];
    const t = tooFarSession(heads, async (convId) => {
      asked.push(convId);
      return { messages: [], reactions: [], receipts: [] };
    });
    const resources = await t.opener(IDENTITY, () => true);
    resources.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    t.client().engine.onConnected();
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    await settle();
    // The 20 newest by time are 10..29 (newest first); of the three older ones none makes the cut, the busy group least.
    expect(asked).toEqual(Array.from({ length: 20 }, (_, i) => 29 - i));
  });

  it('too_far prefetch order among older chats follows time: yesterday\'s 1:1 before the dead busy group', async () => {
    const heads = [
      { convId: 1, lastServerId: 5000, readId: 0, lastTs: 1_000 },
      { convId: 2, lastServerId: 3, readId: 0, lastTs: 2_000 },
    ];
    const asked: number[] = [];
    const t = tooFarSession(heads, async (convId) => {
      asked.push(convId);
      return { messages: [], reactions: [], receipts: [] };
    });
    const resources = await t.opener(IDENTITY, () => true);
    resources.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    t.client().engine.onConnected();
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    await settle();
    expect(asked).toEqual([2, 1]);
  });

  it('too_far prefetches the 20 most recent chats, 2 at a time, only after catch-up; the rest load when opened', async () => {
    const heads = Array.from({ length: 25 }, (_, i) => ({ convId: i + 1, lastServerId: (i + 1) * 10, readId: 0 }));
    const events: string[] = [];
    let inFlight = 0;
    let most = 0;
    const t = tooFarSession(heads, async (convId) => {
      events.push(`history ${convId}`);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return { messages: [{ convId, serverId: convId * 10, serverMsgId: `s${convId}`, sender: 'alice', body: `last of ${convId}`, ts: 1 }], reactions: [], receipts: [] };
    });
    const getDifference = t.difference.getDifference.bind(t.difference);
    t.difference.getDifference = (pts) => { events.push(`difference ${pts}`); return getDifference(pts); };
    const resources = await t.opener(IDENTITY, () => true);
    resources.start();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:9000');
    t.client().engine.onConnected();
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    await settle();
    // Catch-up first (the snapshot, then the loop from its pts); history never runs before or alongside it.
    expect(events.slice(0, 2)).toEqual(['difference 0', 'difference 120']);
    const asked = events.filter((e) => e.startsWith('history')).map((e) => Number(e.split(' ')[1]));
    // Newest head first, the 20 most recent only.
    expect(asked).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
    expect(most).toBe(2);
    expect(t.store.historyPages).toHaveLength(20);
    for (const convId of asked) expect(t.posts).toContainEqual({ type: 'changed', convId });
    // A chat past the 20 still loads its newest page when opened.
    expect(await resources.history?.(3, false)).toEqual({ loaded: 1, more: false });
  });
});
