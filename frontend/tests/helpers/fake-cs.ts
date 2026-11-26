import net from 'node:net';
import { encodeFrame, FrameDecoder, FrameType } from '../../src/chat/adapters/server/frame';
import { messageFromWire, updateFromWire } from '../../src/chat/adapters/server/engine';
import type { DifferencePort } from '../../src/chat/application/chat-engine';
import type { HistoryPageIn } from '../../src/chat/application/history-sync';
import type { WireUpdate } from '../../src/chat/adapters/server/protocol';
import { listen } from './listen';

/**
 * A tiny stand-in for backend's CS at protocol v5: HELLO → HELLO_OK, SEND → ACK with the sender's pts, and pushes as
 * MSG_BATCH. Catch-up is getDifference, which the real client calls over HTTP; here `difference` answers it in process
 * from the same update log. Like backend's CS where it matters: dedupe by client_msg_id, a ref only on SEND errors,
 * and `failNext` to answer one request with a retryable failure.
 *
 * Simplifications: one update log shared by every user (all of them are members of every conversation), and pts 0
 * gets the log from the start instead of a too_far snapshot (Task 9).
 */
type WireAttachment = { media_id: string; name: string; size: number; mime: string; sha256: string };
/** ts: the message's server time (epoch ms); without it ts = seq. */
type FakeMessage = { seq: number; body: string; id?: string; sender?: string; ts?: number; attachment?: WireAttachment };

/** media: the HELLO_OK media URL. record: the media service's own record, which a SEND's attachment is filled from (ZL-M3 decision 9).
 * clock: the server's time for live ACK/MSG_BATCH ts, as backend stamps them (epoch ms); without it ts = seq. */
export function fakeServer(
  node: string,
  history: Map<number, FakeMessage[]>,
  opts: {
    createServer?(handler: (socket: net.Socket) => void): net.Server;
    media?: string;
    record?(mediaId: string): { size: number; mime: string; sha256: string } | null;
    onAttachment?(mediaId: string): void;
    clock?(): number;
    fanout?: boolean;
  } = {},
) {
  const liveTs = (seq: number) => (opts.clock ? opts.clock() : seq);
  const failNext = new Set<'difference' | 'send'>();
  const sockets = new Set<net.Socket>();
  const received: { type: number; payload: Record<string, unknown> }[] = [];
  const asked: number[] = [];
  const historyAsked: [number, number | undefined][] = [];
  const wire = (conv: number, m: FakeMessage, ts = m.ts ?? m.seq) => ({
    conv_id: conv, server_id: m.seq, server_msg_id: `s${m.seq}`, sender: m.sender ?? 'alice', body: m.body, ts, ...(m.attachment && { attachment: m.attachment }),
  });
  // The update log: the preloaded history first (by conversation, then seq), then every new message.
  const log: WireUpdate[] = [];
  const append = (conv: number, message: ReturnType<typeof wire>) => {
    const update = { pts: log.length + 1, pts_count: 1, kind: 'message', conv_id: conv, server_id: message.server_id, message };
    log.push(update);
    return update;
  };
  for (const [conv, ms] of [...history].sort(([a], [b]) => a - b)) for (const m of ms) append(conv, wire(conv, m));

  /** GET /history: up to 50 below `before` (the newest when omitted), oldest first. */
  const historyPage = (conv: number, before?: number): HistoryPageIn => {
    historyAsked.push([conv, before]);
    const rows = [...(history.get(conv) ?? [])].sort((a, b) => a.seq - b.seq).filter((m) => before === undefined || m.seq < before).slice(-50);
    return { messages: rows.map((m) => messageFromWire(wire(conv, m), conv)), reactions: [], receipts: [] };
  };

  const difference: DifferencePort & { history(convId: number, before?: number): Promise<HistoryPageIn> } = {
    async history(conv, before) {
      return historyPage(conv, before);
    },
    async getDifference(pts) {
      asked.push(pts);
      if (failNext.delete('difference')) throw Object.assign(new Error('difference unavailable'), { kind: 'unavailable', retryable: true });
      const updates = log.filter((u) => u.pts > pts).slice(0, 1000);
      const last = updates.at(-1)?.pts;
      return { updates: updates.map(updateFromWire), pts: last ?? Math.max(pts, log.length), more: last !== undefined && last < log.length, receipts: [] };
    },
    reset() {},
  };

  const server = (opts.createServer ?? net.createServer)((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    let user = 'bob';
    const decoder = new FrameDecoder();
    sock.on('data', (chunk) => {
      for (const f of decoder.push(chunk)) {
        const p = f.payload as Record<string, unknown>;
        received.push({ type: f.type, payload: p });
        const reply = (t: FrameType, body: unknown) => sock.write(encodeFrame(t, body));
        if (f.type === FrameType.Hello) {
          if (opts.fanout && typeof p.user === 'string') user = p.user;
          reply(FrameType.HelloOK, opts.media ? { node, media: opts.media, server_ts: Date.now() } : { node, server_ts: Date.now() });
        }
        if (f.type === FrameType.Ping) reply(FrameType.Pong, {});
        if (f.type === FrameType.Send) {
          if (failNext.delete('send')) {
            reply(FrameType.Error, { code: 'retry', ref: p.client_msg_id });
            continue;
          }
          const conv = p.conv_id as number;
          const list = history.get(conv) ?? [];
          const existing = list.find((m) => m.id === p.client_msg_id);
          const seq = existing?.seq ?? (list.at(-1)?.seq ?? 0) + 1;
          const ref = p.attachment as { media_id: string; name: string } | undefined;
          const rec = ref ? opts.record?.(ref.media_id) : undefined;
          if (ref && !rec) {
            reply(FrameType.Error, { code: 'bad_request', ref: p.client_msg_id });
            continue;
          }
          if (ref) opts.onAttachment?.(ref.media_id);
          const attachment = ref && rec ? { media_id: ref.media_id, name: ref.name, ...rec } : undefined;
          const message: FakeMessage = { seq, body: p.body as string, id: p.client_msg_id as string, sender: user, ...(attachment && { attachment }) };
          let update = existing ? log.find((u) => u.conv_id === conv && u.server_id === seq) : undefined;
          if (!existing) {
            list.push(message);
            update = append(conv, wire(conv, message, liveTs(seq)));
          }
          history.set(conv, list);
          reply(FrameType.Ack, {
            client_msg_id: p.client_msg_id, server_msg_id: `s${seq}`, conv_id: conv, server_id: seq, ts: liveTs(seq),
            ...(update && { pts: update.pts, pts_count: update.pts_count }),
          });
          if (opts.fanout && !existing && update) {
            const push = encodeFrame(FrameType.MsgBatch, { updates: [update] });
            for (const peer of sockets) if (peer !== sock) peer.write(push);
          }
        }
      }
    });
  });
  return {
    received,
    failNext,
    /** The getDifference calls, by the pts they asked from. */
    asked,
    /** The history calls: [conv_id, before]. */
    historyAsked,
    difference,
    async listen(port = 0) {
      await listen(server, port);
      return (server.address() as net.AddressInfo).port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    /** A new message from alice, pushed live in a MSG_BATCH (and kept in the log for getDifference). */
    push(conv: number, seq: number, body: string) {
      const message: FakeMessage = { seq, body, sender: 'alice' };
      const list = history.get(conv) ?? [];
      list.push(message);
      history.set(conv, list);
      const update = append(conv, wire(conv, message, liveTs(seq)));
      const frame = encodeFrame(FrameType.MsgBatch, { updates: [update] });
      for (const s of sockets) s.write(frame);
    },
    /** Puts a message in the log without pushing it: getDifference brings it. */
    hold(conv: number, seq: number, body: string) {
      const message: FakeMessage = { seq, body, sender: 'alice' };
      const list = history.get(conv) ?? [];
      list.push(message);
      history.set(conv, list);
      append(conv, wire(conv, message, liveTs(seq)));
    },
  };
}

