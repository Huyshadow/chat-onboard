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
