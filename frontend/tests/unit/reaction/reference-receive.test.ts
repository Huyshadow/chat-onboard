import { describe, expect, it } from 'vitest';
import { createFrameEngine, type FrameServer } from '../../../src/chat/application/frames';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import type { AckFrame, ServerEvent, ServerFrame, WireOp } from '../../helpers/reaction/contract';
import { addOp, clearOp } from '../../helpers/reaction/ops';
import { createReferenceClient } from '../../helpers/reaction/reference-client';
import { createReferenceStore } from '../../helpers/reaction/reference-store';
import { reactKeyOfId, type Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer } from '../../helpers/reaction/spec-server';

const CATALOG = ['love@1', 'fire@1'];
const me: Actor = { userId: 'tom', deviceId: 'pc' };
const huy: Actor = { userId: 'huy', deviceId: 'phone' };
const reactKeyOf = (id: string) => (CATALOG.includes(id) ? reactKeyOfId(id) : null);

async function withSpecServer(seed = 1) {
  const clock = createFakeScheduler();
  const server = createSpecServer({ random: rng(seed), schedule: clock.schedule, now: clock.now, oneWayMs: 50, jitterMs: 25, catalog: CATALOG });
  for (const u of ['tom', 'huy']) server.core.addMember('c1', u);
  server.core.seedMessages('c1', 5);
  const store = createReferenceStore();
  const make = () => createReferenceClient({ actor: me, server, store, clock, random: rng(seed + 7), convIds: ['c1'], reactKeyOf });
  const client = make();
  await client.ready();
  return { clock, server, store, client };
}

/**
 * A server the test drives by hand: it records what the client sends, and the test pushes frames and answers
 * fetches when it chooses. Exactly the orderings a real network can produce, without randomness.
 */
function stubServer(history: ServerEvent[], pruned = 0) {
  let push: ((f: ServerFrame) => void) | null = null;
  const sent: WireOp[] = [];
  const fetches: { after: number; through: number; reply: (events: ServerEvent[], highWater: number, prunedThrough?: number) => void }[] = [];
  const server: FrameServer = {
    connect(_actor, onFrame) {
      push = onFrame;
      return { send: (op) => void sent.push(op), close: () => void (push = null) };
    },
    fetchEvents(_actor, req, cb) {
      fetches.push({
        after: req.after, through: req.through,
        reply: (events, highWater, prunedThrough) => cb({ ok: true, events, highWater, ...(prunedThrough !== undefined && { prunedThrough }) }),
      });
    },
  };
  return {
    server,
    sent,
    fetches,
    history,
    push: (f: ServerFrame) => push?.(f),
    /** Answers the oldest open fetch from `history`, the events up to `pruned` gone as the RC-30 prune job leaves them. */
    answer() {
      const f = fetches.shift();
      if (!f) throw new Error('no fetch open');
      const high = history.length;
      const from = Math.max(f.after, pruned);
      f.reply(history.filter((e) => Number(e.event_seq) > from && Number(e.event_seq) <= Math.min(f.through, high)), high, f.after < pruned ? pruned : undefined);
    },
  };
}

const created = (seq: number): ServerEvent => ({
  schema_version: 1, type: 'EVENT', conversation_id: 'c1', event_seq: String(seq), kind: 'message_created', message_seq: String(seq),
  actor_user_id: 'huy', actor_device_id: 'phone', op_id: `m${seq}`, react_key: null, count: '0', revision: '0', is_noop: false,
});
const added = (eventSeq: number, who: Actor, key: string, count: number, rev: number, opId = `op${eventSeq}`): ServerEvent => ({
  schema_version: 1, type: 'EVENT', conversation_id: 'c1', event_seq: String(eventSeq), kind: 'reaction_added', message_seq: '1',
  actor_user_id: who.userId, actor_device_id: who.deviceId, op_id: opId, react_key: key, count: String(count), revision: String(rev), is_noop: false,
});
const cleared = (eventSeq: number, who: Actor, rev: number): ServerEvent => ({
  ...added(eventSeq, who, 'x', 0, rev), kind: 'reactions_cleared', react_key: null, count: '0',
});
const ackOf = (op: WireOp, eventSeq: number, key: string | null, count: number, rev: number): AckFrame => ({
  schema_version: 1, type: 'ACK', op_id: op.op_id, outcome: 'APPLIED', conversation_id: 'c1', message_seq: op.message_seq,
  event_seq: String(eventSeq), react_key: key, count: String(count), revision: String(rev),
});

async function stubbed(history: ServerEvent[], opts: { pruned?: number; onEventsPruned?: (convId: string) => void } = {}) {
  const clock = createFakeScheduler();
  const s = stubServer(history, opts.pruned);
  const store = createReferenceStore();
  const client = createFrameEngine({
    actor: me, server: s.server, store, clock, random: rng(3), convIds: ['c1'], reactKeyOf,
    ...(opts.onEventsPruned && { onEventsPruned: opts.onEventsPruned }),
  });
  const ready = client.ready();
  s.answer();
  await ready;
  return { clock, s, store, client };
}

describe('react engine receive path', () => {
  it('RC-30: events past the cursor were pruned: the cursor jumps past them, the rest apply, and the app is told to reload', async () => {
    const pruned: string[] = [];
    const history = [created(1), created(2), added(3, huy, 'love', 2, 1), added(4, huy, 'love', 3, 2), added(5, huy, 'love', 4, 3)];
    const { client } = await stubbed(history, { pruned: 4, onEventsPruned: (c) => pruned.push(c) });
    expect(pruned).toEqual(['c1']);
    expect(client.stats().eventCursor).toBe(5);
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'huy', reactKey: 'love', count: 4 }]);
  });

  it('RC-30: a cursor at or past the pruned mark is not behind it, and nothing is reloaded', async () => {
    const pruned: string[] = [];
    const { s, client } = await stubbed([created(1), created(2)], { onEventsPruned: (c) => pruned.push(c) });
    s.history.push(added(3, huy, 'love', 1, 1));
    s.push(added(3, huy, 'love', 1, 1));
    expect(client.stats().eventCursor).toBe(3);
    expect(pruned).toEqual([]);
  });

  it('catches up on ready: the cursor reaches the high-water mark', async () => {
    const { client } = await withSpecServer();
    expect(client.stats().eventCursor).toBe(5);
  });

  it("shows a peer's taps as their absolute count, confirmed, and plays nothing", async () => {
    const { client, server } = await withSpecServer();
    server.inject(huy, addOp('h1', 'love@1', 3));
    server.inject(huy, addOp('h2', 'love@1', 2));
    await client.quiesce();
    expect(client.reactsOf('c1', 1)).toEqual({ rows: [{ userId: 'huy', reactKey: 'love', count: 5 }], revision: 2, pending: false, failed: false, unplayed: null });
    expect(client.stats()).toMatchObject({ playCalls: 0, eventCursor: 7 });
  });

  it("15 Nov review: a peer's older event arriving after my newer ACK still shows (revisions compared per row)", async () => {
    const { s, client } = await stubbed([1, 2].map(created));
    client.tap('c1', 1, 'love@1');
    const op = s.sent[0] as WireOp;
    // Huy's add got revision 1 (event 3); mine got revision 2 (event 4). My ACK arrives first.
    s.history.push(added(3, huy, 'love', 1, 1), added(4, me, 'love', 1, 2, op.op_id));
    s.push(ackOf(op, 4, 'love', 1, 2));
    expect(client.stats().eventCursor).toBe(2); // the ACK is not the next event
    s.push(added(3, huy, 'love', 1, 1));
    s.push(added(4, me, 'love', 1, 2, op.op_id));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([
      { userId: 'huy', reactKey: 'love', count: 1 },
      { userId: 'tom', reactKey: 'love', count: 1 },
    ]);
    expect(client.stats().eventCursor).toBe(4);
  });

  it('an ACK that is not the next event leaves the cursor; the gap is fetched and then the cursor passes both', async () => {
    const { s, client } = await stubbed([1, 2].map(created));
    client.tap('c1', 1, 'love@1');
    const op = s.sent[0] as WireOp;
    s.history.push(added(3, huy, 'fire', 1, 1), added(4, me, 'love', 1, 2, op.op_id));
    s.push(ackOf(op, 4, 'love', 1, 2));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'tom', reactKey: 'love', count: 1 }]);
    expect(s.fetches).toHaveLength(1); // the hole at 3
    s.answer();
    expect(client.stats().eventCursor).toBe(4);
    expect(client.reactsOf('c1', 1)?.rows).toEqual([
      { userId: 'huy', reactKey: 'fire', count: 1 },
      { userId: 'tom', reactKey: 'love', count: 1 },
    ]);
  });

  it('a late add older than a clear does not bring the react back', async () => {
    const { s, client } = await stubbed([1, 2].map(created));
    // Huy: add (rev 1, event 3), clear (rev 2, event 4). Event 4 is seen first, event 3 later.
    s.history.push(added(3, huy, 'love', 2, 1), cleared(4, huy, 2));
    s.push(cleared(4, huy, 2));
    s.answer();
    expect(client.reactsOf('c1', 1)?.rows ?? []).toEqual([]);
    s.push(added(3, huy, 'love', 2, 1)); // a duplicate now
    expect(client.reactsOf('c1', 1)?.rows ?? []).toEqual([]);
    expect(client.stats().eventCursor).toBe(4);
  });

  it('duplicate and replayed events set the same count again, never add', async () => {
    const { s, client } = await stubbed([1].map(created));
    const e = added(2, huy, 'love', 3, 1);
    s.history.push(e);
    s.push(e);
    s.push(e);
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'huy', reactKey: 'love', count: 3 }]);
  });

  it('a history set fills a message whose events this device never applied, and older events do not undo it', async () => {
    const { s, client } = await stubbed([1].map(created));
    client.observeMessage('c1', 1, [{ userId: 'huy', reactKey: 'love', count: 4 }], 5);
    expect(client.reactsOf('c1', 1)).toMatchObject({ rows: [{ userId: 'huy', reactKey: 'love', count: 4 }], revision: 5 });
    s.history.push(added(2, huy, 'love', 1, 3));
    s.push(added(2, huy, 'love', 1, 3));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'huy', reactKey: 'love', count: 4 }]);
  });

  it('a refused store write leaves cursor and view unchanged; once writes work the event applies once', async () => {
    const { client, server, store, clock } = await withSpecServer();
    store.failWrites(() => true);
    server.inject(huy, addOp('h1', 'love@1'));
    clock.advance(500);
    expect(client.stats().eventCursor).toBe(5);
    expect(client.reactsOf('c1', 1)).toBeNull();
    store.failWrites(() => false);
    await client.quiesce();
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'huy', reactKey: 'love', count: 1 }]);
    expect(store.snapshot().cursors.get('c1')).toBe(6);
  });

  it('offline: catches up on 50 peer changes with one cursor at the high-water mark, nothing plays', async () => {
    const { client, server } = await withSpecServer();
    await client.setOnline(false);
    for (let i = 0; i < 50; i += 1) server.inject(huy, i % 7 === 6 ? clearOp(`h${i}`, 1 + (i % 5)) : addOp(`h${i}`, i % 2 ? 'love@1' : 'fire@1', 1, 1 + (i % 5)));
    await client.setOnline(true);
    await client.quiesce();
    expect(client.stats()).toMatchObject({ eventCursor: server.core.highWater('c1'), playCalls: 0 });
    for (let seq = 1; seq <= 5; seq += 1) {
      const truth = server.core.message(me, 'c1', seq);
      expect(client.reactsOf('c1', seq)?.rows ?? []).toEqual(
        [...(truth?.rows ?? [])].sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1)),
      );
    }
  });

  it('rebuilds counts and cursors from the store after a crash', async () => {
    const { client, server } = await withSpecServer();
    server.inject(huy, addOp('h1', 'love@1', 2));
    await client.quiesce();
    client.crashAndRestart();
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'huy', reactKey: 'love', count: 2 }]);
    expect(client.stats().eventCursor).toBe(6);
  });

  it('reconnects on its own after a server-side disconnect and converges', async () => {
    const { client, server } = await withSpecServer();
    server.faults.disconnectRate = 1;
    client.tap('c1', 1, 'love@1');
    server.inject(huy, addOp('h1', 'fire@1'));
    server.faults.disconnectRate = 0;
    await client.quiesce();
    expect(client.reactsOf('c1', 1)?.rows).toEqual([
      { userId: 'huy', reactKey: 'fire', count: 1 },
      { userId: 'tom', reactKey: 'love', count: 1 },
    ]);
  });
});
