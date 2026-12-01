import { describe, expect, it } from 'vitest';
import { makeChatHandlers, type ChatHandlerDeps } from '../../../src/main/adapters/ipc/handlers/chat';
import { MediaError } from '../../../src/chat/adapters/media/media-api';
import { createLogger } from '../../../src/platform/logger';

const errors: unknown[][] = [];
const log = { ...createLogger([]), error: (...args: unknown[]) => { errors.push(args); } } as ReturnType<typeof createLogger>;
const ctx = { correlationId: '99999999-0000-4000-8000-000000000002', senderId: 1, signal: new AbortController().signal, log };

function fixture() {
  const events: string[] = [];
  const requests: unknown[] = [];
  const state = {
    chat: { user: 'alice', server: 'localhost:7001', device: 'd1' } as { user: string; server: string; device: string } | null,
    picked: '/Users/a/Pictures/photo.png' as string | null,
    stat: { isFile: () => true, size: 1200 } as { isFile(): boolean; size: number } | 'throws',
    reply: { ok: true, data: { clientMsgId: '12345678-1234-4234-8234-123456789012' } } as unknown,
    destination: '/tmp/out.png' as string | null,
    media: { name: 'a\u202Egnp.exe', sha256: 'h', size: 3, fetchRange: async () => ({}), cache: { withFile: async (_k: unknown, _f: unknown, use: (p: string) => Promise<void>) => { events.push('lease'); await use('/cache/x'); events.push('release'); } } } as unknown,
    withFileError: null as Error | null,
    copyError: null as Error | null,
  };
  const media = state.media as { cache: { withFile: (...a: never[]) => Promise<void> } };
  const deps = {
    log, userDataDir: '/tmp/att', newDevice: () => 'd1',
    settings: { view: () => ({ settings: { chat: state.chat } }), setChat: async () => {} },
    keys: { load: async () => ({ status: 'ok', key: Buffer.alloc(32) }), reset: async () => '' },
    db: { open: async () => ({ ok: true }), state: () => 'open', onState: () => () => {}, clearDrafts: async () => ({ cleared: true }) },
    host: { configure: async () => {}, status: () => ({ state: 'off', node: null, pending: 0, mediaBase: null }), request: async (op: unknown) => { requests.push(op); return state.reply; } },
    ports: { openWindowLink: () => false, retargetDal: () => {} },
    files: {
      pickFile: async (prompt: { message: string }) => { events.push(`pick:${prompt.message}`); return state.picked; },
      pickSavePath: async (name: string, prompt: { message: string }) => { events.push(`save:${name}:${prompt.message}`); return state.destination; },
      stat: async () => { if (state.stat === 'throws') throw new Error('gone'); return state.stat; },
      copy: async (from: string, to: string) => { events.push(`copy:${from}:${to}`); if (state.copyError) throw state.copyError; },
    },
    media: { resolve: async () => { if (state.withFileError) { media.cache.withFile = (async () => { throw state.withFileError; }) as never; } return state.media; } },
  } as unknown as ChatHandlerDeps;
  return { deps, events, requests, state, handlers: makeChatHandlers(deps) };
}

const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e: { code?: string; message?: string }) => `${e.code}:${e.message}`);

describe('chat attachment handlers', () => {
  it('sends the picked file with its cleaned name, size and guessed type', async () => {
    const f = fixture();
    expect(await f.handlers.attach({ convId: 3, clientMsgId: 'rk', ts: 1, caption: 'hello' }, ctx)).toEqual({ clientMsgId: '12345678-1234-4234-8234-123456789012', queued: true });
    expect(f.events[0]).toBe('pick:Choose a file to send in conversation 3.');
    expect(f.requests).toEqual([{ op: 'attach', convId: 3, body: 'hello', clientMsgId: 'rk', ts: 1, file: { path: '/Users/a/Pictures/photo.png', name: 'photo.png', size: 1200, mime: 'image/png' } }]);
  });

  it('maps application failures to the channel errors, before any dialog when unconfigured', async () => {
    const f = fixture();
    f.state.chat = null;
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_CHAT_NOT_CONFIGURED:Chat is not set up');
    expect(f.events).toEqual([]);
    f.state.chat = { user: 'alice', server: 'localhost:7001', device: 'd1' };
    f.state.stat = 'throws';
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_ATTACHMENT_UNREADABLE:The file could not be read');
    f.state.stat = { isFile: () => true, size: 0 };
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_ATTACHMENT_UNREADABLE:The file could not be read');
    f.state.stat = { isFile: () => false, size: 5 };
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_ATTACHMENT_UNREADABLE:The file could not be read');
    f.state.stat = { isFile: () => true, size: 200 * 1024 * 1024 + 1 };
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_ATTACHMENT_TOO_LARGE:Files up to 200 MB can be sent');
    expect(f.requests).toEqual([]);
    f.state.picked = null;
    expect(await f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx)).toEqual({ clientMsgId: null, queued: false });
  });

  it('refuses a chat reply that does not match the schema', async () => {
    const f = fixture();
    f.state.reply = { ok: true, data: { clientMsgId: 42 } };
    expect(await code(f.handlers.attach({ convId: 1, clientMsgId: 'k', ts: 1 }, ctx))).toBe('E_CHAT_UNAVAILABLE:Chat answered something unexpected');
  });

  it('saves under a cleaned default name and copies while the cache holds the file', async () => {
    const f = fixture();
    expect(await f.handlers.saveAttachment({ mediaId: 'm' }, ctx)).toEqual({ saved: true });
    expect(f.events).toEqual(['save:agnp.exe:Choose where to save agnp.exe.', 'lease', 'copy:/cache/x:/tmp/out.png', 'release']);
  });

  it('a cancelled save dialog exports nothing', async () => {
    const f = fixture();
    f.state.destination = null;
    expect(await f.handlers.saveAttachment({ mediaId: 'm' }, ctx)).toEqual({ saved: false });
    expect(f.events.some((e) => e.startsWith('lease'))).toBe(false);
  });

  it('tells not-found, download and copy failures apart', async () => {
    const f = fixture();
    f.state.withFileError = new MediaError('not_found', 404);
    expect(await code(f.handlers.saveAttachment({ mediaId: 'm' }, ctx))).toBe('E_NOT_FOUND:That file is not available');
    f.state.withFileError = new Error('network');
    expect(await code(f.handlers.saveAttachment({ mediaId: 'm' }, ctx))).toBe('E_MEDIA_UNAVAILABLE:The file could not be downloaded');
    const g = fixture();
    g.state.copyError = new Error('disk full');
    expect(await code(g.handlers.saveAttachment({ mediaId: 'm' }, ctx))).toBe('E_MEDIA_UNAVAILABLE:The file could not be saved');
    expect(errors.some((e) => e[0] === 'chat.save_attachment_failed')).toBe(true);
  });
});
