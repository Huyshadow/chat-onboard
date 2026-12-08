import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../../../src/chat/application/engine/backoff';
import { encodeFrame, FrameDecoder, FrameError, FrameType, MAX_FRAME } from '../../../src/chat/adapters/server/frame';

const hello = encodeFrame(FrameType.Hello, { v: 1, user: 'bob', device: 'pc' });

describe('encodeFrame', () => {
  it('writes [u32 BE length][type][JSON], length counting the type byte', () => {
    const body = Buffer.from(JSON.stringify({ v: 1, user: 'bob', device: 'pc' }));
    expect(new DataView(hello.buffer).getUint32(0)).toBe(body.length + 1);
    expect(hello[4]).toBe(1);
    expect(Array.from(hello.subarray(5))).toEqual(Array.from(body));
  });

  it('matches the Go type numbering', () => {
    expect(FrameType).toMatchObject({ Hello: 1, HelloOK: 2, Ping: 3, Pong: 4, Send: 5, Ack: 6, Deliver: 7, Read: 8, Sync: 9, SyncResult: 10, Inbox: 11, InboxResult: 12, Error: 13 });
  });

  it('refuses a frame over 1 MiB instead of sending something the server will reject', () => {
    expect(() => encodeFrame(FrameType.Send, { body: 'x'.repeat(MAX_FRAME) })).toThrow(FrameError);
  });
});

describe('FrameDecoder', () => {
  it('reassembles a frame split across chunks, byte by byte', () => {
    const decoder = new FrameDecoder();
    const out = [...hello].flatMap((byte) => decoder.push(Buffer.from([byte])));
    expect(out).toEqual([{ type: FrameType.Hello, payload: { v: 1, user: 'bob', device: 'pc' } }]);
  });

  it('returns every frame in one chunk, in order, and keeps a trailing partial', () => {
    const pong = encodeFrame(FrameType.Pong, {});
    const decoder = new FrameDecoder();
    const both = Buffer.concat([hello, pong, hello.subarray(0, 3)]);
    expect(decoder.push(both).map((f) => f.type)).toEqual([FrameType.Hello, FrameType.Pong]);
    expect(decoder.push(hello.subarray(3)).map((f) => f.type)).toEqual([FrameType.Hello]);
  });

  it.each([
    ['a zero length', 0],
    ['a length over 1 MiB', MAX_FRAME + 1],
    ['a 1 GiB length', 2 ** 30],
  ])('rejects %s from the header alone, before the body arrives', (_label, length) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    expect(() => new FrameDecoder().push(header)).toThrow(FrameError);
  });

  it('rejects a body that is not JSON', () => {
    const bad = Buffer.concat([Buffer.from([0, 0, 0, 3, 7]), Buffer.from('{x')]);
    expect(() => new FrameDecoder().push(bad)).toThrow(FrameError);
  });
});

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('frame codec golden bytes', () => {
  it('encodes a Ping to the exact wire bytes', () => {
    expect(Array.from(encodeFrame(FrameType.Ping, {}))).toEqual([0, 0, 0, 3, 3, 123, 125]);
  });

  it('encodes a non-ASCII Send to the exact wire bytes (UTF-8, length counts bytes)', () => {
    expect(toHex(encodeFrame(FrameType.Send, { body: 'Xin chào 👋' }))).toBe(
      '0000001a057b22626f6479223a2258696e206368c3a06f20f09f918b227d',
    );
  });

  const ping = encodeFrame(FrameType.Ping, {});
  const send = encodeFrame(FrameType.Send, { body: 'Xin chào 👋' });
  const expected = [
    { type: FrameType.Ping, payload: {} },
    { type: FrameType.Send, payload: { body: 'Xin chào 👋' } },
  ];

  it('decodes two frames delivered in one chunk', () => {
    expect(new FrameDecoder().push(Buffer.concat([ping, send]))).toEqual(expected);
  });

  it('decodes a frame fed one byte at a time', () => {
    const decoder = new FrameDecoder();
    const out = [...send].flatMap((byte) => decoder.push(Buffer.from([byte])));
    expect(out).toEqual([expected[1]]);
  });

  it('decodes a frame split after 3 bytes and the rest, alongside a merged neighbour', () => {
    const stream = Buffer.concat([ping, send]);
    const decoder = new FrameDecoder();
    const out = [...decoder.push(stream.subarray(0, 3)), ...decoder.push(stream.subarray(3))];
    expect(out).toEqual(expected);
  });
});

describe('backoffDelay', () => {
  it('doubles from 1 s and caps at 16 s, with full jitter below the cap', () => {
    const max = (attempt: number) => backoffDelay(attempt, () => 0.999999);
    expect([0, 1, 2, 3, 4, 5, 9].map((a) => Math.round(max(a) / 1000))).toEqual([1, 2, 4, 8, 16, 16, 16]);
    expect(backoffDelay(3, () => 0)).toBe(0);
  });
});

describe('FrameDecoder under arbitrary chunking (S8)', () => {
  it('yields the same frames however the stream is cut, including 1-byte trickles', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    const payloads = Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(Math.floor(rand() * 5_000)) }));
    const stream = Buffer.concat(payloads.map((p) => encodeFrame(FrameType.Deliver, p)));
    for (const maxCut of [1, 3, 64, 4_096, stream.length]) {
      const decoder = new FrameDecoder();
      const out: unknown[] = [];
      for (let at = 0; at < stream.length; ) {
        const n = Math.max(1, Math.min(maxCut, Math.ceil(rand() * maxCut)));
        out.push(...decoder.push(stream.subarray(at, at + n)).map((f) => f.payload));
        at += n;
      }
      expect(out).toEqual(payloads);
    }
  });

  it('a 1 MiB frame trickled a byte at a time decodes without holding a buffer per byte', () => {
    const payload = { body: 'y'.repeat(MAX_FRAME - 100) };
    const frame = encodeFrame(FrameType.Deliver, payload);
    const decoder = new FrameDecoder();
    const started = performance.now();
    let frames: unknown[] = [];
    for (let i = 0; i < frame.length; i++) frames = frames.concat(decoder.push(frame.subarray(i, i + 1)));
    expect(frames).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
