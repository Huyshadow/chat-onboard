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
    expect(PROTOCOL_VERSION).toBe(11);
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

describe('v11 REACT frames', () => {
  const ops = [
    { client_react_id: 'r1', msg: 3, op: 'add' as const, emoji: 'heart', effect: 'big' as const },
    { client_react_id: 'r2', msg: 3, op: 'clear' as const, emoji: 'heart', amount: 3 },
  ];

  it('numbers REACT 30, REACT_ACK_BATCH 31 and REACT_SIGNAL 33; 32 (REACT_READ) is reserved', () => {
    expect(FrameType.React).toBe(30);
    expect(FrameType.ReactAckBatch).toBe(31);
    expect(FrameType.ReactSignal).toBe(33);
    expect(Object.values(FrameType)).not.toContain(32);
  });

  it('the update log has no react kinds any more: a react update parses as an update with nothing in it', () => {
    const parsed = parseInbound(FrameType.MsgBatch, { updates: [update(4, { kind: 'react', react: { server_id: 4, rev: 7, rows: [] } })] });
    expect(parsed).not.toBe('invalid');
    expect(eventFromFrame(...frame(FrameType.MsgBatch, { updates: [update(4, { kind: 'react', react: { server_id: 4, rev: 7, rows: [] } })] }))).toEqual({
      type: 'msgBatch', updates: [{ pts: 4, ptsCount: 1, kind: 'react', convId: 1, serverId: 4 }],
    });
  });

  it('engine sends the Page\'s REACT batch as one REACT frame {conv, ops}, order, ids and content kept', () => {
    const sent: [number, unknown][] = [];
    const engine = createEngine({ user: 'bob', send: (t, p) => { sent.push([t, p]); }, persistState: () => undefined, changed: () => undefined, phase: () => undefined, applyUpdates: async () => undefined, difference: () => null });
    expect(engine.sendReacts(1, ops)).toBe(false); // no socket: the lane resends
    engine.onConnected();
    expect(engine.sendReacts(1, ops)).toBe(true);
    expect(sent).toEqual([[FrameType.React, { conv: 1, ops }]]);
  });

  it('REACT_ACK_BATCH OK becomes a reactAck with a seq per op (camelCase) and the rejected ops unchanged; it has no counts', () => {
    const wire = {
      conv: 1, ids: ['r1', 'r2'], status: 'OK',
      seqs: [{ client_react_id: 'r1', seq: 98 }],
      rejected: [{ client_react_id: 'r2', code: 'unknown_message' }],
    };
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, wire))).toEqual({
      type: 'reactAck', ack: { conv: 1, ids: ['r1', 'r2'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 98 }], rejected: wire.rejected },
    });
  });

  it('REACT_ACK_BATCH parses with and without the optional server_ts, and with a field it does not know', () => {
    const base = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ client_react_id: 'r1', seq: 5 }] };
    const out = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 5 }] };
    // newer server, this client: server_ts is kept (the harness reads it).
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { ...base, server_ts: 1764633600000 }))).toEqual({ type: 'reactAck', ack: { ...out, server_ts: 1764633600000 } });
    // older server: no server_ts at all.
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, base))).toEqual({ type: 'reactAck', ack: out });
    // a field of a still newer server is ignored, not fatal: the schema is not strict (and an old `msgs` is just ignored).
    expect(parseInbound(FrameType.ReactAckBatch, { ...base, server_ts: 1, from_the_future: true, msgs: [] })).not.toBe('invalid');
  });

  it('a Go nil slice (omitted or null seqs) is read as empty', () => {
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'OK', seqs: null }))).toEqual({
      type: 'reactAck', ack: { conv: 1, ids: ['r1'], status: 'OK', seqs: [] },
    });
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'OK' }))).toEqual({
      type: 'reactAck', ack: { conv: 1, ids: ['r1'], status: 'OK', seqs: [] },
    });
  });

  it('RATE_LIMITED carries retry_after_ms, RETRY nothing; an unknown status or a missing retry_after_ms is invalid', () => {
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 1500 }))).toEqual({
      type: 'reactAck', ack: { conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 1500 },
    });
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'RETRY' }))).toEqual({
      type: 'reactAck', ack: { conv: 1, ids: ['r1'], status: 'RETRY' },
    });
    expect(parseInbound(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'RATE_LIMITED' })).toBe('invalid');
    expect(parseInbound(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'nope' })).toBe('invalid');
    expect(parseInbound(FrameType.ReactAckBatch, { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ client_react_id: 'r1', seq: 0 }] })).toBe('invalid');
  });

  it('REACT_SIGNAL becomes a reactSignal; an unknown effect reads as a click', () => {
    const wire = { type: 'REACT_SIGNAL', conv: 2, seq: 99, msgs: [{ msg: 5, by: 'alice', effect: 'big' }, { msg: 6, by: 'bob', effect: 'weird' }] };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, wire))).toEqual({
      type: 'reactSignal', signal: { type: 'REACT_SIGNAL', conv: 2, seq: 99, msgs: [{ msg: 5, by: 'alice', effect: 'big' }, { msg: 6, by: 'bob' }] },
    });
    expect(parseInbound(FrameType.ReactSignal, { type: 'REACT_SIGNAL', conv: 2, seq: 0, msgs: [{ msg: 5, by: 'alice' }] })).toBe('invalid');
    // The frame's seq is required: the receiver compares it with its per-chat cursor.
    expect(parseInbound(FrameType.ReactSignal, { type: 'REACT_SIGNAL', conv: 2, msgs: [{ msg: 5, by: 'alice' }] })).toBe('invalid');
  });

  it('REACT_SIGNAL items parse with and without the optional commit_ms, and with a field it does not know', () => {
    const withMs = { type: 'REACT_SIGNAL', conv: 2, seq: 98, msgs: [{ msg: 5, by: 'alice', commit_ms: 1764633600000 }] };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, withMs))).toEqual({ type: 'reactSignal', signal: withMs });
    const without = { type: 'REACT_SIGNAL', conv: 2, seq: 98, msgs: [{ msg: 5, by: 'alice' }] };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, without))).toEqual({ type: 'reactSignal', signal: without });
    expect(parseInbound(FrameType.ReactSignal, { ...without, msgs: [{ msg: 5, by: 'alice', from_the_future: 1 }] })).not.toBe('invalid');
  });

  it('REACT_SIGNAL keeps the frame\'s optional enqueued_ms and written_ms (the CS adds them; either may be absent)', () => {
    const both = { type: 'REACT_SIGNAL', conv: 2, seq: 3, msgs: [{ msg: 5, by: 'alice', commit_ms: 10 }], enqueued_ms: 11, written_ms: 12 };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, both))).toEqual({ type: 'reactSignal', signal: both });
    const one = { type: 'REACT_SIGNAL', conv: 2, seq: 3, msgs: [{ msg: 5, by: 'alice' }], enqueued_ms: 11 };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, one))).toEqual({ type: 'reactSignal', signal: one });
    // a bad value is dropped, never fatal
    const bad = { type: 'REACT_SIGNAL', conv: 2, seq: 3, msgs: [{ msg: 5, by: 'alice' }], written_ms: 'soon' };
    expect(eventFromFrame(...frame(FrameType.ReactSignal, bad))).toEqual({ type: 'reactSignal', signal: { type: 'REACT_SIGNAL', conv: 2, seq: 3, msgs: [{ msg: 5, by: 'alice' }] } });
  });

  it('REACT_ACK_BATCH keeps the optional ack_enqueued_ms, and parses without it', () => {
    const wire = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ client_react_id: 'r1', seq: 5 }] };
    const ack = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 5 }] };
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, { ...wire, server_ts: 9, ack_enqueued_ms: 8 }))).toEqual({ type: 'reactAck', ack: { ...ack, server_ts: 9, ack_enqueued_ms: 8 } });
    expect(eventFromFrame(...frame(FrameType.ReactAckBatch, wire))).toEqual({ type: 'reactAck', ack });
  });
});

describe('HELLO v11 handshake', () => {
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

  it('says HELLO with v11 and the client pts read at each dial', async () => {
    let pts = 41;
    const t = fixture(() => pts);
    try {
      await t.settle();
      t.sockets[0]!.socket.emit('connect');
      expect(hello(t.sockets[0]!.written)).toEqual({ type: FrameType.Hello, payload: { v: 11, user: 'bob', device: 'pc', token: 'tok', pts: 41 } });
      t.sockets[0]!.socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
      pts = 57;
      t.sockets[0]!.socket.emit('close');
      for (let i = 0; i < 100 && t.sockets.length < 2; i++) await vi.advanceTimersByTimeAsync(100);
      t.sockets[1]!.socket.emit('connect');
      expect(hello(t.sockets[1]!.written)?.payload).toMatchObject({ v: 11, pts: 57 });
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

describe('protocol v10: REACT_READ is gone', () => {
  it('READ_ACK is only my READ\'s answer now', () => {
    expect(eventFromFrame(...frame(FrameType.ReadAck, { conv_id: 1, up_to: 4, pts: 9, pts_count: 1 }))).toEqual({ type: 'readAck', convId: 1, upTo: 4, pts: 9, ptsCount: 1 });
  });

  it('the engine has no way to mark reactions read: nothing is sent as REACT or REACT_READ', () => {
    const sent: [number, unknown][] = [];
    const engine = createEngine({
      user: 'bob', send: (type, payload) => { sent.push([type, payload]); }, persistState: () => Promise.resolve(true), changed: () => undefined, phase: () => undefined,
      applyUpdates: () => Promise.resolve(), difference: () => null,
    });
    engine.onConnected();
    expect('reactRead' in engine).toBe(false);
    return new Promise<void>((resolve) => setTimeout(() => {
      expect(sent.filter(([t]) => t === 30 || t === 32)).toEqual([]);
      resolve();
    }, 150));
  });
});

// Keeps the InboundFrame import honest: MSG_BATCH and SYNC_NEEDED are part of the inbound union.
const _typed: InboundFrame[] = [[FrameType.SyncNeeded, { pts: 1 }]];
void _typed;
