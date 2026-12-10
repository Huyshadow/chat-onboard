// Message status (Zalo PC): DELIVERED goes out batched for the others' messages, up to the committed synced_id, and
// RECEIPT / the receipts on a getDifference page tell how far the others got.
import { describe, expect, it } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { IDLE_DIFFERENCE_MS } from '../../../src/chat/application/engine/engine-helpers';
import { DELIVERED_BATCH_MS } from '../../../src/shared/limits';
import type { DifferencePageIn } from '../../../src/chat/application/engine/chat-engine';
import { fakeDifference, pushOf } from '../../helpers/memory-sync';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const msg = (conv_id: number, seq: number, sender = 'alice') => ({
  conv_id, server_id: seq, server_msg_id: `s-${conv_id}-${seq}`, sender, body: `m${seq}`, ts: 1_700_000_000_000 + seq,
});

function setup(pages: DifferencePageIn[] = []) {
  const difference = fakeDifference(pages);
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const changed: number[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const engine = createEngine({
    user: 'bob',
    schedule: (fn, ms) => {
      if (ms === IDLE_DIFFERENCE_MS) return () => undefined;
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
    send: (type, payload) => sent.push({ type, payload: payload as Record<string, unknown> }),
    persistState: () => undefined,
    changed: (c) => changed.push(c),
    phase: () => undefined,
    applyUpdates: async () => undefined,
    difference: () => difference,
  });
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
  };
  const online = async () => {
    engine.onConnected();
    await flush();
    sent.length = 0;
  };
  const delivered = () => sent.filter((s) => s.type === FrameType.Delivered).map((s) => s.payload);
  return { engine, sent, changed, timers, fire, online, delivered };
}

describe('DELIVERED', () => {
  it('a burst of the others\' messages sends one DELIVERED per conversation, up to last_msg_id, after the batch pause', async () => {
    const t = setup();
    await t.online();
    for (const seq of [1, 2, 3]) t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, seq)));
    await flush();
    expect(t.delivered()).toEqual([]);
    expect(t.timers.map((x) => x.ms)).toEqual([DELIVERED_BATCH_MS]);
    t.fire();
    expect(t.delivered()).toEqual([{ items: [{ conv_id: 1, up_to: 3 }] }]);
  });

  it('holds DELIVERED while a gap is open: the update that fills it ends with one DELIVERED past it', async () => {
    const t = setup();
    await t.online();
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 1)));
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 3)));
    await flush();
    for (const x of t.timers) if (x.ms !== DELIVERED_BATCH_MS) x.cancelled = true; // the gap timer is the queue's
    t.fire();
    // 3 is saved above the hole at 2: nothing is delivered while the gap is open.
    expect(t.delivered()).toEqual([]);
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 2)));
    await flush();
    t.fire();
    expect(t.delivered()).toEqual([{ items: [{ conv_id: 1, up_to: 3 }] }]);
  });

  it('my own messages (from my other device) owe nothing', async () => {
    const t = setup();
    await t.online();
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 1, 'bob')));
    await flush();
    t.fire();
    expect(t.delivered()).toEqual([]);
  });

  it('messages caught up by getDifference are told once their page is saved', async () => {
    const message = (seq: number) => ({ convId: 1, serverId: seq, serverMsgId: `s${seq}`, sender: 'alice', body: 'x', ts: seq });
    const t = setup([{ updates: [1, 2].map((seq) => ({ pts: seq, ptsCount: 1, kind: 'message', convId: 1, serverId: seq, message: message(seq) })), pts: 2, more: false, receipts: [] }]);
    t.engine.onConnected();
    await flush();
    t.fire();
    expect(t.delivered()).toEqual([{ items: [{ conv_id: 1, up_to: 2 }] }]);
  });

  it('a disconnect keeps what is owed for the next connect', async () => {
    const t = setup();
    await t.online();
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 1)));
    await flush();
    t.engine.onDisconnected();
    t.fire();
    expect(t.delivered()).toEqual([]);
    // The next connect's catch-up ends: DELIVERED for every chat goes in one call, at once (§6.4).
    t.engine.onConnected();
    await flush();
    t.fire();
    expect(t.delivered()).toEqual([{ items: [{ conv_id: 1, up_to: 1 }] }]);
  });
});

describe('receipts', () => {
  it('a RECEIPT from someone else sets how far the others got; read counts as delivered', async () => {
    const t = setup();
    await t.online();
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_id: 2, read_id: 0, read_at: 0 });
    expect(t.engine.receipts(1)).toEqual({ members: [{ userId: 'alice', deliveredId: 2, readId: 0, readAt: null }] });
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'carol', delivered_id: 0, read_id: 4, read_at: 0 });
    expect(t.engine.receipts(1)).toEqual({ members: [{ userId: 'alice', deliveredId: 2, readId: 0, readAt: null }, { userId: 'carol', deliveredId: 4, readId: 4, readAt: null }] });
    expect(t.changed).toEqual([1, 1]);
  });

  it('a stale RECEIPT never takes a status back, and my own is not the others\'', async () => {
    const t = setup();
    await t.online();
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_id: 5, read_id: 5, read_at: 0 });
    t.changed.length = 0;
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'alice', delivered_id: 3, read_id: 1, read_at: 0 });
    t.engine.handle(FrameType.Receipt, { conv_id: 1, user: 'bob', delivered_id: 9, read_id: 9, read_at: 0 });
    expect(t.engine.receipts(1)).toEqual({ members: [{ userId: 'alice', deliveredId: 5, readId: 5, readAt: null }] });
    expect(t.changed).toEqual([]);
  });

});
