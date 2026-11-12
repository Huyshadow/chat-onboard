import net from 'node:net';
import { encodeFrame, FrameDecoder, FrameType } from '../../src/chat/adapters/server/frame';
import { listen } from './listen';

/** A tiny stand-in for backend's CS: HELLO → HELLO_OK, INBOX, SYNC and SEND from fixed data. */
/** Behaves like backend's CS where it matters: dedupe by client_msg_id, null for empty lists, a
 * ref only on SEND errors, and `failNext` to answer one request with ERROR{retry}. */
type WireAttachment = { media_id: string; name: string; size: number; mime: string; sha256: string };
type FakeMessage = { seq: number; body: string; id?: string; sender?: string; attachment?: WireAttachment };

/** media: the HELLO_OK media URL. record: the media service's own record, which a SEND's attachment is filled from (ZL-M3 decision 9).
 * clock: the server's time for live ACK/DELIVER ts, as backend stamps them (epoch ms); without it ts = seq. */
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
  // Unique across conversations, as backend's UUIDs are: the browser store indexes server_msg_id as unique.
  const serverMsgId = (conv: number, seq: number) => `s${conv}.${seq}`;
  const failNext = new Set<'sync' | 'inbox' | 'send'>();
  const sockets = new Set<net.Socket>();
  const received: { type: number; payload: Record<string, unknown> }[] = [];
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
          reply(FrameType.HelloOK, opts.media ? { node, media: opts.media } : { node });
        }
        if (f.type === FrameType.Ping) reply(FrameType.Pong, {});
        const fail = (kind: 'sync' | 'inbox' | 'send', ref?: string) => {
          if (!failNext.delete(kind)) return false;
          reply(FrameType.Error, ref ? { code: 'retry', ref } : { code: 'retry' });
          return true;
        };
        if (f.type === FrameType.Inbox && !fail('inbox')) {
          const items = [...history].map(([conv_id, ms]) => ({ conv_id, last_seq: ms.at(-1)?.seq ?? 0, read_seq: 0, unread: ms.length }));
          reply(FrameType.InboxResult, { items: items.length > 0 ? items : null });
        }
        if (f.type === FrameType.Sync && !fail('sync')) {
          const conv = p.conv_id as number;
          const from = p.from_seq as number;
          const ms = (history.get(conv) ?? []).filter((m) => m.seq > from).slice(0, 200);
          reply(FrameType.SyncResult, {
            conv_id: conv,
            from_seq: from,
            messages:
              ms.length === 0
                ? null
                : ms.map((m) => ({ conv_id: conv, seq: m.seq, server_msg_id: serverMsgId(conv, m.seq), sender: m.sender ?? 'alice', body: m.body, ts: m.seq, ...(m.attachment && { attachment: m.attachment }) })),
          });
        }
        if (f.type === FrameType.Send && !fail('send', p.client_msg_id as string)) {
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
          if (!existing) list.push({ seq, body: p.body as string, id: p.client_msg_id as string, sender: user, ...(attachment && { attachment }) });
          history.set(conv, list);
          reply(FrameType.Ack, { client_msg_id: p.client_msg_id, server_msg_id: serverMsgId(conv, seq), conv_id: conv, seq, ts: liveTs(seq) });
          if (opts.fanout && !existing) {
            const delivery = encodeFrame(FrameType.Deliver, { conv_id: conv, seq, server_msg_id: serverMsgId(conv, seq), sender: user, body: p.body, ts: liveTs(seq), ...(attachment && { attachment }) });
            for (const peer of sockets) if (peer !== sock) peer.write(delivery);
          }
        }
      }
    });
  });
  return {
    received,
    failNext,
    async listen(port = 0) {
      await listen(server, port);
      return (server.address() as net.AddressInfo).port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    push(conv: number, seq: number, body: string) {
      const frame = encodeFrame(FrameType.Deliver, { conv_id: conv, seq, server_msg_id: serverMsgId(conv, seq), sender: 'alice', body, ts: liveTs(seq) });
      for (const s of sockets) s.write(frame);
    },
  };
}

