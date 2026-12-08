import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from '../../../src/chat/adapters/server/client';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { mediaBaseUrl } from '../../../src/chat/adapters/media/base-url';
import { parseInbound } from '../../../src/chat/adapters/server/protocol';
import { createChatRuntime } from '../../../src/chat/runtime';
import type { ChatPersistence } from '../../../src/chat/application/engine/persistence';
import { DAL_PORT_ID, fakeDalPort } from '../../helpers/fake-dal-port';
import { createLogger } from '../../../src/platform/logger';
import { MAX_UPLOAD_BYTES } from '../../../src/shared/media';
import { fakeDifference, memorySync } from '../../helpers/memory-sync';

const MEDIA_ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
const SHA = 'a'.repeat(64);
const attachment = { media_id: MEDIA_ID, name: 'cat.png', size: 1234, mime: 'image/png', sha256: SHA };
const message = { conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'alice', sender_device: 'phone', body: '', ts: 10 };

/** v5: a message arrives inside a MSG_BATCH update (or a getDifference page, the same shape). */
function pushed(m: Record<string, unknown>): Record<string, unknown> | null | 'invalid' {
  const f = parseInbound(FrameType.MsgBatch, { updates: [{ pts: 1, pts_count: 1, kind: 'message', conv_id: 1, server_id: 1, message: m }] });
  if (f === null || f === 'invalid') return f;
  return (f[1] as { updates: { message: Record<string, unknown> }[] }).updates[0]!.message;
}

describe('media base URL policy', () => {
  it.each([
    ['http://127.0.0.1:8001', 'http://127.0.0.1:8001'],
    ['http://127.0.0.1:8001/', 'http://127.0.0.1:8001'],
    ['http://[::1]:8001', 'http://[::1]:8001'],
    ['http://127.0.0.1:65535', 'http://127.0.0.1:65535'],
  ])('accepts %s', (raw, expected) => {
    expect(mediaBaseUrl(raw)).toBe(expected);
  });

  it.each([
    'http://localhost:8001',
    'https://127.0.0.1:8001',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:08001',
    'http://127.0.0.2:8001',
    'http://10.0.0.5:8001',
    'http://127.0.0.1:8001/media',
    'http://127.0.0.1:8001?x=1',
    'http://127.0.0.1:8001#x',
    'http://user@127.0.0.1:8001',
    'http://127.0.0.1:8001@evil.example:80',
    'http://[::ffff:127.0.0.1]:8001',
    'HTTP://127.0.0.1:8001',
    ' http://127.0.0.1:8001',
    '',
  ])('refuses %j', (raw) => {
    expect(mediaBaseUrl(raw)).toBeNull();
  });

  it('is off when the server offers none', () => {
    expect(mediaBaseUrl(undefined)).toBeNull();
  });
});

describe('protocol: ZL-M3 fields', () => {
  it('reads HELLO_OK with and without a media URL', () => {
    expect(parseInbound(FrameType.HelloOK, { node: 'cs-1', media: 'http://127.0.0.1:8001', server_ts: 1 })).toEqual([FrameType.HelloOK, { node: 'cs-1', media: 'http://127.0.0.1:8001', server_ts: 1 }]);
    expect(parseInbound(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 })).toEqual([FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }]);
  });

  it('reads an attachment on a pushed message, with an empty body', () => {
    expect(pushed({ ...message, attachment })).toEqual({ ...message, attachment });
    expect(pushed({ ...message, server_id: 2, body: 'hi' })).toMatchObject({ body: 'hi' });
  });

  it('treats a null attachment as none', () => {
    expect(pushed({ ...message, body: 'hi', attachment: null })).not.toBe('invalid');
  });

  it.each([
    ['a media id that is not a uuid', { media_id: '../../etc/passwd' }],
    ['a sha256 that is not lowercase hex', { sha256: 'A'.repeat(64) }],
    ['a size over the upload cap', { size: MAX_UPLOAD_BYTES + 1 }],
    ['a zero size', { size: 0 }],
    ['a name over 255', { name: 'x'.repeat(256) }],
  ])('refuses %s', (_, patch) => {
    expect(pushed({ ...message, attachment: { ...attachment, ...patch } })).toBe('invalid');
  });
});

describe('chat runtime: media base URL from HELLO_OK', () => {
  function setup() {
    const lines: string[] = [];
    let client!: ClientOptions;
    const runtime = createChatRuntime({
      post: () => undefined,
      log: createLogger([(l) => lines.push(l)]),
      openStore: async () => ({
        load: async () => ({ convs: new Map(), outbox: new Map(), ids: { last: 0, recent: new Map() } }),
        append: async (batch) => ({ ...batch, ok: true, committed: { ...batch.proposed } }),
        save: async () => ({ ok: true }),
        flush: async () => undefined,
        ...memorySync(),
      }) satisfies ChatPersistence,
      createDifference: () => fakeDifference(),
      createClient: (opts) => {
        client = opts;
        return { start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn(), send: () => true };
      },
    });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] } });
    const refusals = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'chat.media_base_refused');
    return { client: () => client, refusals, settle: () => new Promise((r) => setTimeout(r, 0)) };
  }

  it('logs a refused media URL and keeps chat running', async () => {
    const t = setup();
    await t.settle();
    t.client().onState('syncing', 'cs-1', 'http://10.0.0.5:8001');
    expect(t.refusals()).toEqual([expect.objectContaining({ level: 'warn', media: 'http://10.0.0.5:8001' })]);
  });

  it('logs nothing for a loopback URL or for a server that offers none', async () => {
    const t = setup();
    await t.settle();
    t.client().onState('syncing', 'cs-1', 'http://127.0.0.1:8001');
    t.client().onState('offline', null);
    t.client().onState('syncing', 'cs-2');
    expect(t.refusals()).toEqual([]);
  });
});

describe('wire bounds (S2, S7)', () => {
  const deliver = (over: Record<string, unknown>) => ({ conv_id: 1, server_id: 1, server_msg_id: 's1', sender: 'alice', body: 'hi', ts: 5, ...over });

  it('cuts a body past the server cap instead of refusing the frame', () => {
    const parsed = pushed(deliver({ body: 'y'.repeat(5_000) }));
    expect(parsed !== null && parsed !== 'invalid' && (parsed.body as string).length).toBe(4_000);
  });

  it.each([1e300, -1, 1.5, Number.MAX_SAFE_INTEGER + 2])('reads a timestamp of %d as unknown (0)', (ts) => {
    const parsed = pushed(deliver({ ts }));
    expect(parsed !== null && parsed !== 'invalid' && parsed.ts).toBe(0);
    const ack = parseInbound(FrameType.AckBatch, { conv_id: 1, items: [{ client_msg_id: 'c', status: 'ok', server_msg_id: 's', server_id: 1, ts }] });
    expect(ack !== null && ack !== 'invalid' && ack[0] === FrameType.AckBatch && ack[1].items?.[0]?.ts).toBe(0);
  });
});
