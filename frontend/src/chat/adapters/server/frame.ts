// Wire format shared with SRC/backend internal/proto/frame.go: [u32 BE length][1-byte type][JSON],
// where length = 1 + len(JSON) and must be in 1..MAX_FRAME.

export const MAX_FRAME = 1 << 20;

export const FrameType = {
  Hello: 1,
  HelloOK: 2,
  Ping: 3,
  Pong: 4,
  Send: 5,
  Ack: 6,
  Deliver: 7,
  Read: 8,
  Sync: 9,
  SyncResult: 10,
  Inbox: 11,
  InboxResult: 12,
  Error: 13,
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

export function encodeFrame(type: FrameType, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length + 1 > MAX_FRAME) throw new FrameError('frame too large');
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(body.length + 1, 0);
  out[4] = type;
  body.copy(out, 5);
  return out;
}

/**
 * Turns a TCP byte stream back into frames. Any error leaves the stream unsynchronised (we no longer
 * know where the next frame starts), so the caller must drop the connection, not skip and continue.
 * Bytes are copied into one growable buffer: a frame trickled a byte at a time costs at most MAX_FRAME,
 * not a Buffer object per write.
 */
export class FrameDecoder {
  private buf = Buffer.alloc(0);
  private start = 0;
  private end = 0;

  push(chunk: Buffer): Frame[] {
    this.append(chunk);
    const frames: Frame[] = [];
    for (;;) {
      if (this.end - this.start < 4) break;
      const length = this.buf.readUInt32BE(this.start);
      // Checked from the header alone: a hostile length must not make us wait for, or allocate, a GiB.
      if (length === 0 || length > MAX_FRAME) throw new FrameError(`bad frame length ${length}`);
      if (this.end - this.start < 4 + length) break;
      const type = this.buf[this.start + 4]!;
      let payload: unknown;
      try {
        payload = JSON.parse(this.buf.toString('utf8', this.start + 5, this.start + 4 + length));
      } catch {
        throw new FrameError('frame body is not JSON');
      }
      this.start += 4 + length;
      frames.push({ type, payload });
    }
    if (this.start === this.end) {
      this.start = this.end = 0;
      // A one-off large frame should not pin its buffer for the life of the connection.
      if (this.buf.length > 64 * 1024) this.buf = Buffer.alloc(0);
    }
    return frames;
  }

  private append(chunk: Buffer) {
    if (this.end + chunk.length > this.buf.length) {
      const live = this.end - this.start;
      const needed = live + chunk.length;
      if (needed <= this.buf.length && this.start > 0) {
        this.buf.copy(this.buf, 0, this.start, this.end);
      } else {
        const next = Buffer.allocUnsafe(Math.max(needed, this.buf.length * 2, 4_096));
        this.buf.copy(next, 0, this.start, this.end);
        this.buf = next;
      }
      this.start = 0;
      this.end = live;
    }
    chunk.copy(this.buf, this.end);
    this.end += chunk.length;
  }
}
