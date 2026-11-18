import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createChatMedia, type ChatMediaDeps } from '../../../src/main/adapters/chat/chat-media';
import { createLogger } from '../../../src/platform/logger';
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
