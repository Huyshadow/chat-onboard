// Wire format shared with SRC/backend internal/proto/frame.go: [u32 BE length][1-byte type][JSON],
// where length = 1 + len(JSON) and must be in 1..MAX_FRAME.

export const MAX_FRAME = 1 << 20;

export const FrameType = {
  Hello: 1,
  HelloOK: 2,
  Ping: 3,
  Pong: 4,
  // Reserved on the v6 wire (the server answers bad_request); kept so the numbers are never reused.
  Send: 5,
  Ack: 6,
  Deliver: 7,
  Read: 8,
  Sync: 9,
  SyncResult: 10,
  Inbox: 11,
  InboxResult: 12,
  Error: 13,
  // Receipts (ZL-M4), protocol v2+.
  Delivered: 14,
  Receipt: 15,
  // Multi-react (MR-1), protocol v4: 16-22 are reserved since v8 (the server answers them with bad_request; this client
  // never sends or reads them), kept so the numbers are never reused. 23 and 24 are the react catalogue.
  ReactAdd: 16,
  ReactClear: 17,
  ReactAck: 18,
  ReactReject: 19,
  Event: 20,
  EventSync: 21,
  EventSyncResult: 22,
  Reacts: 23,
  ReactsResult: 24,
  // v5 (v1/1, spec §6.1): pushes of my update log, and "pushes were dropped, call getDifference".
  MsgBatch: 25,
  SyncNeeded: 26,
  // v6: one conversation per batch, with an ordered verdict for each item.
  SendBatch: 27,
  AckBatch: 28,
  // v7 (v1/3): where my READ landed in my own log (pts), like an ACK.
  ReadAck: 29,
  // v8 (v1/4): one batch of taps of a chat, and one verdict per tap (or the whole batch rate_limited / retry).
  React: 30,
  ReactAckBatch: 31,
  // 32 (REACT_READ, v9) is reserved since v10: the server answers it with bad_request and this client never sends it.
  // v10: S to C push, "these messages' reactions changed" (no counts; the receiver pulls them by rev).
  ReactSignal: 33,
} as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

export interface Frame {
  type: number;
  payload: unknown;
}

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrameError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(type: FrameType, payload: unknown): Uint8Array {
  const body = encoder.encode(JSON.stringify(payload));
  if (body.length + 1 > MAX_FRAME) throw new FrameError('frame too large');
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, body.length + 1);
  out[4] = type;
  out.set(body, 5);
  return out;
}

/**
 * Turns a TCP byte stream back into frames. Any error leaves the stream unsynchronised (we no longer
 * know where the next frame starts), so the caller must drop the connection, not skip and continue.
 * Bytes are copied into one growable buffer: a frame trickled a byte at a time costs at most MAX_FRAME,
 * not a Uint8Array object per write.
 */
export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0);
  private view: DataView = new DataView(this.buf.buffer);
  private start = 0;
  private end = 0;

  push(chunk: Uint8Array): Frame[] {
    this.append(chunk);
    const frames: Frame[] = [];
    for (;;) {
      if (this.end - this.start < 4) break;
      const length = this.view.getUint32(this.start);
      // Checked from the header alone: a hostile length must not make us wait for, or allocate, a GiB.
      if (length === 0 || length > MAX_FRAME) throw new FrameError(`bad frame length ${length}`);
      if (this.end - this.start < 4 + length) break;
      const type = this.buf[this.start + 4]!;
      let payload: unknown;
      try {
        payload = JSON.parse(decoder.decode(this.buf.subarray(this.start + 5, this.start + 4 + length)));
      } catch {
        throw new FrameError('frame body is not JSON');
      }
      this.start += 4 + length;
      frames.push({ type, payload });
    }
    if (this.start === this.end) {
      this.start = this.end = 0;
      // A one-off large frame should not pin its buffer for the life of the connection.
      if (this.buf.length > 64 * 1024) this.replace(new Uint8Array(0));
    }
    return frames;
  }

  private append(chunk: Uint8Array) {
    if (this.end + chunk.length > this.buf.length) {
      const live = this.end - this.start;
      const needed = live + chunk.length;
      if (needed <= this.buf.length && this.start > 0) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        const next = new Uint8Array(Math.max(needed, this.buf.length * 2, 4_096));
        next.set(this.buf.subarray(this.start, this.end));
        this.replace(next);
      }
      this.start = 0;
      this.end = live;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
  }

  private replace(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer);
  }
}
