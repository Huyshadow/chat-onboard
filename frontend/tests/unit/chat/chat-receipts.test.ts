// Message status (Zalo PC): DELIVERED goes out batched for the others' messages, and RECEIPT / the SYNC snapshot
// tell how far the others got.
import { describe, expect, it } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { DELIVERED_BATCH_MS } from '../../../src/chat/application/engine';

const msg = (conv_id: number, seq: number, sender = 'alice') => ({
  conv_id, server_id: seq, server_msg_id: `s-${conv_id}-${seq}`, sender, body: `m${seq}`, ts: 1_700_000_000_000 + seq,
});

function setup() {
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const changed: number[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const engine = createEngine({
    user: 'bob',
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
    send: (type, payload) => sent.push({ type, payload: payload as Record<string, unknown> }),
    persistMessage: () => undefined,
    persistState: () => undefined,
    changed: (c) => changed.push(c),
    phase: () => undefined,
  });
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
  };
  const online = () => {
    engine.onConnected();
    engine.handle(FrameType.InboxResult, { items: [] });
    sent.length = 0;
  };
  const delivered = () => sent.filter((s) => s.type === FrameType.Delivered).map((s) => s.payload);
  return { engine, sent, changed, timers, fire, online, delivered };
}

describe('DELIVERED', () => {
  it('a burst of the others\' messages sends one DELIVERED per conversation, up to the cursor, after the batch pause', () => {
    const t = setup();
    t.online();
    for (const seq of [1, 2, 3]) t.engine.handle(FrameType.Deliver, msg(1, seq));
    expect(t.delivered()).toEqual([]);
    expect(t.timers.map((x) => x.ms)).toEqual([DELIVERED_BATCH_MS]);
    t.fire();
    expect(t.delivered()).toEqual([{ conv_id: 1, up_to_seq: 3 }]);
  });

  it('waits out a gap: the SYNC that fills it ends with one DELIVERED past it', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    t.fire();
    expect(t.delivered()).toEqual([]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 1, messages: [msg(1, 2)] });
    t.fire();
    expect(t.delivered()).toEqual([{ conv_id: 1, up_to_seq: 3 }]);
  });

  it('my own messages (from my other device) owe nothing', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Deliver, msg(1, 1, 'bob'));
    t.fire();
    expect(t.delivered()).toEqual([]);
  });

  it('messages caught up by SYNC are told once the catch-up ends', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 }] });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1), msg(1, 2)] });
    t.fire();
    expect(t.delivered()).toEqual([{ conv_id: 1, up_to_seq: 2 }]);
  });

  it('a disconnect keeps what is owed for after the next catch-up', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.onDisconnected();
    t.fire();
    expect(t.delivered()).toEqual([]);
    t.online();
    t.fire();
    expect(t.delivered()).toEqual([{ conv_id: 1, up_to_seq: 1 }]);
  });
});

describe('receipts', () => {
  it('a RECEIPT from someone else sets how far the others got; read counts as delivered', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_seq: 2, read_seq: 0 });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 2, readSeq: 0 });
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'carol', delivered_seq: 0, read_seq: 4 });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 4, readSeq: 4 });
    expect(t.changed).toEqual([1, 1]);
  });

  it('a stale RECEIPT never takes a status back, and my own is not the others\'', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_seq: 5, read_seq: 5 });
    t.changed.length = 0;
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_seq: 3, read_seq: 1 });
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'bob', delivered_seq: 9, read_seq: 9 });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 5, readSeq: 5 });
    expect(t.changed).toEqual([]);
  });

  it('the first ask per connection SYNCs from the cursor, and its last page\'s snapshot answers it', () => {
    const t = setup();
    t.online();
    expect(t.engine.receipts(1)).toBeNull();
    expect(t.engine.receipts(1)).toBeNull();
    expect(t.sent).toEqual([{ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 0 } }]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [], receipts: [{ conv_id: 1, user: 'alice', delivered_seq: 0, read_seq: 0 }] });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 0, readSeq: 0 });
    expect(t.changed).toEqual([1]);
  });

  it('an answer with no snapshot means nobody has it yet: the status can say Sent', () => {
    const t = setup();
    t.online();
    t.engine.receipts(1);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [] });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 0, readSeq: 0 });
  });

  it('a page not from the cursor (a react reload from seq 0) does not answer the ask', () => {
    const t = setup();
    t.online();
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 2));
    t.engine.receipts(1);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1)] });
    expect(t.engine.receipts(1)).toBeNull();
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 2, messages: [] });
    expect(t.engine.receipts(1)).toEqual({ deliveredSeq: 0, readSeq: 0 });
  });

  it('does not ask while offline, and asks again after each catch-up for a conversation asked about before', () => {
    const t = setup();
    expect(t.engine.receipts(1)).toBeNull();
    expect(t.sent).toEqual([]);
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [] });
    expect(t.sent.at(-1)).toEqual({ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 0 } });
    t.engine.onDisconnected();
    t.sent.length = 0;
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [] });
    expect(t.sent.filter((s) => s.type === FrameType.Sync)).toEqual([{ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 0 } }]);
  });
});
