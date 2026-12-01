import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatClient } from '../../../src/chat/adapters/server/client';
import { createEngine, eventFromFrame } from '../../../src/chat/adapters/server/engine';
import { encodeFrame, FrameDecoder, FrameType } from '../../../src/chat/adapters/server/frame';
import { parseInbound, PROTOCOL_VERSION, type InboundFrame } from '../../../src/chat/adapters/server/protocol';

const update = (pts: number, extra: Record<string, unknown> = {}) => ({ pts, pts_count: 1, kind: 'message', conv_id: 1, server_id: pts, ...extra });
const frame = (type: number, payload: unknown) => {
  const parsed = parseInbound(type, payload);
  if (!parsed || parsed === 'invalid') throw new Error(`frame ${type} did not parse`);
  return parsed;
};

describe('protocol v6 frames', () => {
  it('zod rejects a MSG_BATCH update missing pts', () => {
    expect(parseInbound(FrameType.MsgBatch, { updates: [{ pts_count: 1, kind: 'message', conv_id: 1 }] })).toBe('invalid');
    expect(parseInbound(FrameType.MsgBatch, { updates: [update(4)] })).not.toBe('invalid');
  });

  it('numbers MSG_BATCH 25 and SYNC_NEEDED 26, as the server does', () => {
    expect(FrameType.MsgBatch).toBe(25);
    expect(FrameType.SyncNeeded).toBe(26);
    expect(PROTOCOL_VERSION).toBe(9);
  });

  it('MSG_BATCH → msgBatch with the queue\'s Update shape', () => {
    const message = { conv_id: 1, server_id: 4, server_msg_id: 'm-4', sender: 'alice', sender_device: 'pc', body: 'hi', ts: 10 };
    expect(eventFromFrame(...frame(FrameType.MsgBatch, { updates: [update(4, { message }), update(5, { kind: 'read', server_id: undefined })] }))).toEqual({
      type: 'msgBatch',
      updates: [
        { pts: 4, ptsCount: 1, kind: 'message', convId: 1, serverId: 4, message: { convId: 1, serverId: 4, serverMsgId: 'm-4', sender: 'alice', senderDeviceId: 'pc', body: 'hi', ts: 10 } },
        { pts: 5, ptsCount: 1, kind: 'read', convId: 1 },
      ],
    });
  });

  it('READ_ACK is frame 29 and needs conv_id, up_to, pts and pts_count', () => {
    expect(FrameType.ReadAck).toBe(29);
    expect(parseInbound(FrameType.ReadAck, { conv_id: 1, up_to: 4, pts: 9, pts_count: 1 })).toEqual([FrameType.ReadAck, { conv_id: 1, up_to: 4, pts: 9, pts_count: 1 }]);
    expect(parseInbound(FrameType.ReadAck, { conv_id: 1, up_to: 4 })).toBe('invalid');
    expect(eventFromFrame(...frame(FrameType.ReadAck, { conv_id: 1, up_to: 4, pts: 9, pts_count: 1 }))).toEqual({ type: 'readAck', convId: 1, upTo: 4, pts: 9, ptsCount: 1 });
  });

  it('RECEIPT carries read_at (0 reads as never said); a read update carries up_to and read_at', () => {
    expect(eventFromFrame(...frame(FrameType.Receipt, { conv_id: 1, user: 'bob', delivered_id: 5, read_id: 3, read_at: 1_700_000_000_123 })))
      .toEqual({ type: 'receipt', convId: 1, user: 'bob', deliveredId: 5, readId: 3, readAt: 1_700_000_000_123 });
    expect(eventFromFrame(...frame(FrameType.Receipt, { conv_id: 1, user: 'bob', delivered_id: 5, read_id: 0, read_at: 0 })))
      .toMatchObject({ readAt: null });
    expect(parseInbound(FrameType.Receipt, { conv_id: 1, user: 'bob', delivered_seq: 5, read_seq: 3 })).toBe('invalid');
    expect(eventFromFrame(...frame(FrameType.MsgBatch, { updates: [update(5, { kind: 'read', server_id: undefined, read: { up_to: 4, read_at: 77 } })] })))
      .toEqual({ type: 'msgBatch', updates: [{ pts: 5, ptsCount: 1, kind: 'read', convId: 1, read: { upTo: 4, readAt: 77 } }] });
  });

  it('SYNC_NEEDED → syncNeeded with its pts', () => {
    expect(eventFromFrame(...frame(FrameType.SyncNeeded, { pts: 812 }))).toEqual({ type: 'syncNeeded', pts: 812 });
    expect(parseInbound(FrameType.SyncNeeded, {})).toBe('invalid');
  });

  it('uses the Go frame IDs for batched sends and their acknowledgements', () => {
    expect(FrameType.SendBatch).toBe(27);
    expect(FrameType.AckBatch).toBe(28);
  });

  it('reads the Go ACK_BATCH fixture with ordered saved, duplicate, and rejected items', () => {
    const ack = { conv_id: 7, items: [
      { client_msg_id: 'c-1', status: 'ok', server_msg_id: 's-1', server_id: 1, ts: 1762230000123, pts: 41, pts_count: 1 },
      { client_msg_id: 'c-2', status: 'dup', server_msg_id: 's-0', ts: 1762230000100, pts: 40, pts_count: 1 },
      { client_msg_id: 'c-4', status: 'rejected', code: 'id_reused' },
    ] };
    expect(parseInbound(FrameType.AckBatch, ack)).toEqual([FrameType.AckBatch, ack]);
  });

  it('rejects ACK_BATCH items missing a client_msg_id or a recognized verdict', () => {
    expect(parseInbound(FrameType.AckBatch, { conv_id: 7, items: [{ status: 'ok' }] })).toBe('invalid');
    expect(parseInbound(FrameType.AckBatch, { conv_id: 7, items: [{ client_msg_id: 'c-1', status: 'maybe' }] })).toBe('invalid');
  });

  it('accepts batch-wide retry and rate limiting without item verdicts', () => {
    for (const ack of [{ conv_id: 7, status: 'rate_limited', retry_after_ms: 50 }, { conv_id: 7, status: 'retry' }]) {
      expect(parseInbound(FrameType.AckBatch, ack)).toEqual([FrameType.AckBatch, ack]);
    }
  });

  it('reads HELLO_OK server_ts and last_client_msg_id (F3)', () => {
    expect(parseInbound(FrameType.HelloOK, { node: 'cs-1', server_ts: 1_700_000_000_000, last_client_msg_id: '1700000000123' }))
      .toEqual([FrameType.HelloOK, { node: 'cs-1', server_ts: 1_700_000_000_000, last_client_msg_id: '1700000000123' }]);
    // last_client_msg_id is omitted for a device that never sent; server_ts is always there.
    expect(parseInbound(FrameType.HelloOK, { node: 'cs-1', server_ts: 5 })).toEqual([FrameType.HelloOK, { node: 'cs-1', server_ts: 5 }]);
    expect(parseInbound(FrameType.HelloOK, { node: 'cs-1' })).toBe('invalid');
  });
});

describe('v1/4 REACT frames', () => {
  const react = { server_id: 4, rev: 7, rows: [{ user_id: 'alice', react_key: 'heart', count: '2' }] };

  it('zod rejects a react update without rev', () => {
    const { rev: _rev, ...noRev } = react;
    expect(parseInbound(FrameType.MsgBatch, { updates: [update(4, { kind: 'react', react: noRev })] })).toBe('invalid');
    expect(parseInbound(FrameType.MsgBatch, { updates: [update(4, { kind: 'react', react })] })).not.toBe('invalid');
  });

  it('engine sends the Page\'s REACT batch as one REACT frame, tap order and ids kept', () => {
    const sent: [number, unknown][] = [];
    const engine = createEngine({ user: 'bob', send: (t, p) => { sent.push([t, p]); }, persistState: () => undefined, changed: () => undefined, phase: () => undefined, applyUpdates: async () => undefined, difference: () => null });
    engine.onConnected();
    const items = [
      { clientReactId: 'r1', reactKey: 'heart', op: 'add' as const, effect: 'big' as const, serverId: 3 },
      { clientReactId: 'r2', reactKey: null, op: 'clear' as const, serverId: 3 },
    ];
    expect(engine.sendReacts(1, items)).toBe(true);
    expect(sent).toEqual([[FrameType.React, { conv_id: 1, items: [
      { client_react_id: 'r1', op: 'add', server_id: 3, react_key: 'heart', effect: 'big' },
      { client_react_id: 'r2', op: 'clear', server_id: 3 },
    ] }]]);
  });

  it('REACT_ACK_BATCH becomes a reactAck with every verdict unchanged', () => {
    const wire = { conv_id: 1, items: [{ client_react_id: 'r1', status: 'ok', rev: 7, pts: 9, pts_count: 1 }, { client_react_id: 'r2', status: 'rejected', code: 'recalled' }] };
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, wire))).toEqual({
      type: 'reactAck', convId: 1,
      items: [{ clientReactId: 'r1', status: 'ok', rev: 7 }, { clientReactId: 'r2', status: 'rejected', code: 'recalled' }],
    });
  });
});

describe('HELLO v9 handshake', () => {
  afterEach(() => vi.useRealTimers());

  function fixture(pts: () => number) {
    vi.useFakeTimers();
    const sockets: { socket: net.Socket; written: Uint8Array[] }[] = [];
    const engine = createEngine({ user: 'bob', send: () => undefined, persistState: () => undefined, changed: () => undefined, phase: () => undefined, applyUpdates: async () => undefined, difference: () => null });
    const onConnected = vi.spyOn(engine, 'onConnected');
    const client = createChatClient({
      servers: [{ host: '127.0.0.1', port: 7001 }], getToken: async () => 'tok', user: 'bob', device: 'pc', engine, pts,
      pingMs: 1_000_000,
      connect: () => {
        const socket = new net.Socket();
        const written: Uint8Array[] = [];
        vi.spyOn(socket, 'write').mockImplementation((chunk: unknown) => { written.push(chunk as Uint8Array); return true; });
        sockets.push({ socket, written });
        return socket;
      },
      onState: () => undefined,
    });
    client.start();
    return { client, sockets, onConnected, settle: () => vi.advanceTimersByTimeAsync(0) };
  }

  const hello = (written: Uint8Array[]) => new FrameDecoder().push(written[0]!)[0];

  it('says HELLO with v9 and the client pts read at each dial', async () => {
    let pts = 41;
    const t = fixture(() => pts);
    try {
      await t.settle();
      t.sockets[0]!.socket.emit('connect');
      expect(hello(t.sockets[0]!.written)).toEqual({ type: FrameType.Hello, payload: { v: 9, user: 'bob', device: 'pc', token: 'tok', pts: 41 } });
      t.sockets[0]!.socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
      pts = 57;
      t.sockets[0]!.socket.emit('close');
      for (let i = 0; i < 100 && t.sockets.length < 2; i++) await vi.advanceTimersByTimeAsync(100);
      t.sockets[1]!.socket.emit('connect');
      expect(hello(t.sockets[1]!.written)?.payload).toMatchObject({ v: 9, pts: 57 });
    } finally {
      t.client.stop();
    }
  });

  it('hands HELLO_OK server_ts and last_client_msg_id to the engine on connect', async () => {
    const t = fixture(() => 0);
    try {
      await t.settle();
      t.sockets[0]!.socket.emit('connect');
      t.sockets[0]!.socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1_700_000_000_000, last_client_msg_id: '1700000000999' }));
      expect(t.onConnected).toHaveBeenCalledWith({ serverTs: 1_700_000_000_000, lastClientMsgId: '1700000000999' });
    } finally {
      t.client.stop();
    }
  });

  it('omits lastClientMsgId for a device that never sent', async () => {
    const t = fixture(() => 0);
    try {
      await t.settle();
      t.sockets[0]!.socket.emit('connect');
      t.sockets[0]!.socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 7 }));
      expect(t.onConnected).toHaveBeenCalledWith({ serverTs: 7 });
    } finally {
      t.client.stop();
    }
  });
});

describe('protocol v9: REACT_READ (v1/5, spec 6.6)', () => {
  it('REACT_READ is frame 32, appended after REACT_ACK_BATCH', () => {
    expect(FrameType.ReactAckBatch).toBe(31);
    expect(FrameType.ReactRead).toBe(32);
  });

  it('a ReactRead command is sent as REACT_READ {items: [{conv_id, server_id, rev}]}', () => {
    const sent: [number, unknown][] = [];
    const engine = createEngine({
      user: 'bob', send: (type, payload) => { sent.push([type, payload]); }, persistState: () => Promise.resolve(true), changed: () => undefined, phase: () => undefined,
      applyUpdates: () => Promise.resolve(), difference: () => null,
    });
    engine.onConnected();
    void engine.reactRead(1, 4, 7);
    return new Promise<void>((resolve) => setTimeout(() => {
      expect(sent.filter(([t]) => t === FrameType.ReactRead)).toEqual([[FrameType.ReactRead, { items: [{ conv_id: 1, server_id: 4, rev: 7 }] }]]);
      resolve();
    }, 150));
  });

  it('READ_ACK with a react field is the answer to a REACT_READ: one item per message with its own pts', () => {
    const payload = { conv_id: 0, up_to: 0, pts: 0, pts_count: 0, react: { items: [{ conv_id: 1, server_id: 4, pts: 9, pts_count: 1 }, { conv_id: 2, server_id: 8, pts: 0, pts_count: 0 }] } };
    expect(eventFromFrame(...frame(FrameType.ReadAck, payload))).toEqual({
      type: 'reactReadAck', items: [{ convId: 1, serverId: 4, pts: 9, ptsCount: 1 }, { convId: 2, serverId: 8, pts: 0, ptsCount: 0 }],
    });
  });

  it('a plain READ_ACK is still my READ\'s answer', () => {
    expect(eventFromFrame(...frame(FrameType.ReadAck, { conv_id: 1, up_to: 4, pts: 9, pts_count: 1 }))).toEqual({ type: 'readAck', convId: 1, upTo: 4, pts: 9, ptsCount: 1 });
  });

  it('a react_read update carries the message and the rev I had seen', () => {
    const u = update(6, { kind: 'react_read', server_id: 4, react_read: { server_id: 4, rev: 7 } });
    expect(eventFromFrame(...frame(FrameType.MsgBatch, { updates: [u] }))).toEqual({
      type: 'msgBatch', updates: [{ pts: 6, ptsCount: 1, kind: 'react_read', convId: 1, serverId: 4, reactRead: { serverId: 4, rev: 7 } }],
    });
    expect(parseInbound(FrameType.MsgBatch, { updates: [update(6, { kind: 'react_read', react_read: { server_id: 0, rev: 7 } })] })).toBe('invalid');
  });
});

// Keeps the InboundFrame import honest: MSG_BATCH and SYNC_NEEDED are part of the inbound union.
const _typed: InboundFrame[] = [[FrameType.SyncNeeded, { pts: 1 }]];
void _typed;
