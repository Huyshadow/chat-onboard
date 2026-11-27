import { FrameType } from '../../src/chat/adapters/server/frame';
import { parseInbound, type WireMessage } from '../../src/chat/adapters/server/protocol';

/** The pre-v5 SYNC page size this model server still answers with (the reaction sims use it as is). */
const SYNC_PAGE_SIZE = 200;
import type { Engine } from '../../src/chat/adapters/server/engine';

// A model of backend's CS: a Log with holes, dedupe by client_msg_id, ERROR{retry} on SEND and SYNC, other users posting.

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

export interface ServerMsg extends WireMessage {
  clientMsgId?: string;
}

export function createServer(random: () => number, opts: { holeRate: number; sendRetryRate: number; syncErrorRate: number }) {
  const logs = new Map<number, ServerMsg[]>();
  const last = new Map<number, number>();
  const dedupe = new Map<string, ServerMsg>();
  const reads = new Map<number, number>();
  let toClient: [number, unknown][] = [];
  let connected = false;
  let ts = 1_700_000_000_000;
  const chaos = { ...opts };

  function append(conv: number, sender: string, body: string, clientMsgId?: string): ServerMsg {
    let seq = (last.get(conv) ?? 0) + 1;
    if (random() < chaos.holeRate) seq += 1 + Math.floor(random() * 3);
    last.set(conv, seq);
    const m: ServerMsg = { conv_id: conv, server_id: seq, server_msg_id: `s${conv}-${seq}`, sender, body, ts: ++ts, ...(clientMsgId && { clientMsgId }) };
    const list = logs.get(conv) ?? [];
    list.push(m);
    logs.set(conv, list);
    return m;
  }

  const wire = (m: ServerMsg): WireMessage => ({ conv_id: m.conv_id, server_id: m.server_id, server_msg_id: m.server_msg_id, sender: m.sender, body: m.body, ts: m.ts });

  function receive(type: FrameType, payload: Record<string, unknown>) {
    if (!connected) return;
    switch (type) {
      case FrameType.Inbox: {
        const items = [...last].map(([conv_id, last_seq]) => ({ conv_id, last_seq, read_seq: reads.get(conv_id) ?? 0, unread: 0 }));
        toClient.push([FrameType.InboxResult, { items: items.length ? items : null }]);
        return;
      }
      case FrameType.Sync: {
        if (random() < chaos.syncErrorRate) {
          toClient.push([FrameType.Error, { code: 'retry' }]);
          return;
        }
        const conv = payload.conv_id as number;
        const from = payload.from_seq as number;
        const page = (logs.get(conv) ?? []).filter((m) => m.server_id > from).slice(0, SYNC_PAGE_SIZE);
        toClient.push([FrameType.SyncResult, { conv_id: conv, from_seq: from, messages: page.length ? page.map(wire) : null }]);
        return;
      }
      case FrameType.Send: {
        const id = payload.client_msg_id as string;
        if (random() < chaos.sendRetryRate) {
          toClient.push([FrameType.Error, { code: 'retry', ref: id }]);
          return;
        }
        const conv = payload.conv_id as number;
        const m = dedupe.get(id) ?? append(conv, 'bob', payload.body as string, id);
        dedupe.set(id, m);
        toClient.push([FrameType.Ack, { client_msg_id: id, server_msg_id: m.server_msg_id, conv_id: conv, server_id: m.server_id, ts: m.ts }]);
        return;
      }
      case FrameType.Read: {
        const conv = payload.conv_id as number;
        reads.set(conv, Math.max(reads.get(conv) ?? 0, (payload.up_to ?? payload.up_to_seq) as number));
        return;
      }
    }
  }

  return {
    logs,
    last,
    chaos,
    receive,
    post(conv: number, body: string) {
      const m = append(conv, 'alice', body);
      if (connected) toClient.push([FrameType.Deliver, wire(m)]);
    },
    connect() {
      connected = true;
      toClient = [];
    },
    disconnect() {
      connected = false;
      toClient = [];
    },
    /** In order, as TCP would; the engine may send more while handling, which lands behind. */
    deliver(engine: Engine, max: number) {
      let n = 0;
      while (toClient.length > 0 && n < max) {
        const [type, payload] = toClient.shift()!;
        const parsed = parseInbound(type, payload);
        if (parsed === null || parsed === 'invalid') throw new Error(`server sent an unparseable frame ${type}`);
        engine.handle(...parsed);
        n++;
      }
      return n;
    },
    pendingFrames: () => toClient.length,
  };
}
