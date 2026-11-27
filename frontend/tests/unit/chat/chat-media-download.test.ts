import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createChatMedia, type ChatMediaDeps } from '../../../src/main/adapters/chat/chat-media';
import { createLogger } from '../../../src/platform/logger';
import { serveMedia } from '../../../src/main/adapters/media/media-protocol';
import type { MediaCache } from '../../../src/main/adapters/media/media-cache';

const MEDIA_ID = '99999999-0000-4000-8000-0000000000cc';
const CHAT_DIR = '/data/chat/bob';

describe('chat media downloads (main)', () => {
  it('reads ranges with a client that carries the device token, as uploads do', async () => {
    const createClient = vi.fn<NonNullable<ChatMediaDeps['createClient']>>(() => ({ getRange: async () => new Uint8Array([1]) }));
    const getToken = vi.fn(async () => 'access-7');
    const media = createChatMedia({
      log: createLogger([]),
      db: {
        openTarget: () => ({ file: path.join(CHAT_DIR, 'chat.db'), user: 'bob' }),
        mediaInfo: async () => ({ media_id: MEDIA_ID, name: 'a.png', size: 1, mime: 'image/png', sha256: 'a'.repeat(64) }) as never,
      },
      chat: { status: () => ({ mediaBase: 'http://127.0.0.1:8001' }) as never },
      identity: () => ({ chatDir: CHAT_DIR, user: 'bob', device: 'pc' }),
      getToken,
      createClient,
      createCache: () => ({}) as MediaCache,
    });
    const resolved = await media.resolve(MEDIA_ID);
    await resolved!.fetchRange(0, 1);
    const opts = createClient.mock.calls[0]![0];
    expect(opts).toMatchObject({ base: 'http://127.0.0.1:8001', user: 'bob', device: 'pc' });
    await expect(opts.token!()).resolves.toBe('access-7');
  });
});

it('serves a kept custom react PNG offline only for the matching desktop identity', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'chat-react-still-'));
  try {
    const stillDir = path.join(dir, 'react-stills');
    await mkdir(stillDir);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Wn2sAAAAASUVORK5CYII=', 'base64');
    await writeFile(path.join(stillDir, MEDIA_ID), png);
    let user = 'bob';
    const log = createLogger([]);
    const media = createChatMedia({
      log,
      db: {
        openTarget: () => ({ file: path.join(dir, 'chat.db'), user: 'bob' }),
        mediaInfo: async () => null,
      },
      chat: { status: () => ({ state: 'offline', node: null, pending: 0, mediaBase: null }) },
      identity: () => ({ chatDir: dir, user, device: 'pc' }),
      getToken: async () => { throw new Error('offline'); },
    });
    const request = new Request(`media://m/${MEDIA_ID}`);
    const serve = () => serveMedia({ log, resolve: media.resolve, resolveReactStill: media.resolveReactStill }, request);
    const response = await serve();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    user = 'alice';
    expect((await serve()).status).toBe(404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
