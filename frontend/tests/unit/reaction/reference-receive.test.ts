import { describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import type { FrameChange, FrameSelectOp, ServerEvent, ServerFrame } from '../../helpers/reaction/contract';
import { createReferenceClient } from '../../helpers/reaction/reference-client';
import { createReferenceStore, messageKey, type MessageState, type ReferenceStore } from '../../helpers/reaction/reference-store';
import type { Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer, type SpecServer } from '../../helpers/reaction/spec-server';

const CATALOG = ['love@1', 'fire@1', 'clap@1'];
const SEEDED = 10;
const devA: Actor = { userId: 'u1', deviceId: 'd1' };
const devB: Actor = { userId: 'u2', deviceId: 'd2' };
// Same user as A, second device.
const devA2: Actor = { userId: 'u1', deviceId: 'd3' };
const peer: Actor = { userId: 'u3', deviceId: 'd9' };

type Client = ReturnType<typeof createReferenceClient>;

function createServer(seed: number, clock: ReturnType<typeof createFakeScheduler>): SpecServer {
  const server = createSpecServer({
    random: rng(seed),
    schedule: clock.schedule,
    now: clock.now,
    oneWayMs: 50,
    jitterMs: 25,
    catalog: CATALOG,
  });
  for (const user of ['u1', 'u2', 'u3']) server.core.addMember('c1', user);
  server.core.seedMessages('c1', SEEDED);
  return server;
}

/** Sits between the server and one device's link: records what reaches it and can hold frames back. */
function intercept(server: SpecServer, deviceId: string) {
  const ctl = {
    hold: (_f: ServerFrame) => false,
    held: [] as ServerFrame[],
    seen: [] as ServerFrame[],
    deliver: (_f: ServerFrame) => {},
  };
  const connect = server.connect;
  server.connect = (actor, onFrame, onClose) => {
    if (actor.deviceId !== deviceId) return connect(actor, onFrame, onClose);
    ctl.deliver = (f) => onFrame(structuredClone(f));
    return connect(
      actor,
      (f) => {
        ctl.seen.push(f);
        if (ctl.hold(f)) ctl.held.push(f);
        else onFrame(f);
      },
      onClose,
    );
  };
  return ctl;
}

interface ApplyCall {
  seqs: string[];
  nextCursor: number;
  reconcile: string[];
  ok: boolean;
}

function spyApply(store: ReferenceStore): ApplyCall[] {
  const calls: ApplyCall[] = [];
  const apply = store.applyEvents;
  store.applyEvents = (convId, events, nextCursor, reconcileOpIds, fetched) => {
    const ok = apply(convId, events, nextCursor, reconcileOpIds, fetched);
    calls.push({ seqs: events.map((e) => e.event_seq), nextCursor, reconcile: [...reconcileOpIds], ok });
    return ok;
  };
  return calls;
}

function spyFetchEvents(server: SpecServer): { deviceId: string; after: number }[] {
  const calls: { deviceId: string; after: number }[] = [];
  const fetchEvents = server.fetchEvents;
  server.fetchEvents = (actor, req, cb) => {
    calls.push({ deviceId: actor.deviceId, after: req.after });
    fetchEvents(actor, req, cb);
  };
  return calls;
}

function changesOf(client: Client, key = 'c1:1'): FrameChange['view'][] {
  const seen: FrameChange['view'][] = [];
  client.onFrameChange((c) => {
    if (messageKey(c.convId, c.messageSeq) === key) seen.push(c.view);
  });
  return seen;
}

function peerSelect(opId: string, seq: number, frameId: string, base: number): FrameSelectOp {
  return {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: String(seq),
    frame_asset_id: frameId,
    base_revision: String(base),
  };
}

async function settle(...clients: Client[]) {
  for (const c of clients) await c.quiesce();
}

async function setup(seed = 1) {
  const clock = createFakeScheduler();
  const server = createServer(seed, clock);
  const toA = intercept(server, devA.deviceId);
  const toB = intercept(server, devB.deviceId);
  const storeA = createReferenceStore();
  const storeB = createReferenceStore();
  const applyB = spyApply(storeB);
  const fetches = spyFetchEvents(server);
  const a = createReferenceClient({ actor: devA, server, store: storeA, clock, random: rng(seed + 1000), convIds: ['c1'] });
  const b = createReferenceClient({ actor: devB, server, store: storeB, clock, random: rng(seed + 2000), convIds: ['c1'] });
  await a.ready();
  await b.ready();
  await settle(a, b);
  return { clock, server, toA, toB, storeA, storeB, applyB, fetches, a, b };
}

const confirmedView = (s: MessageState) => ({ ...s, status: 'confirmed' });
const isEvent = (f: ServerFrame): f is ServerEvent => f.type === 'EVENT';

describe('reference client receive path', () => {
  it('catches up on ready: every seeded message is known and the cursor reaches the high-water mark', async () => {
    const { a, b, storeB } = await setup();
    for (const c of [a, b]) expect(c.stats().eventCursor).toBe(SEEDED);
    expect(storeB.snapshot().messages.size).toBe(SEEDED);
    expect(b.frameOf('c1', 3)).toEqual({ frameId: null, revision: 0, status: 'confirmed' });
  });

  it('ready() resolves only after the catch-up of every synced conversation, with no quiesce', async () => {
    const clock = createFakeScheduler();
    const server = createServer(1, clock);
    server.core.addMember('c2', 'u2');
    server.core.seedMessages('c2', 4);
    const store = createReferenceStore();
    const b = createReferenceClient({ actor: devB, server, store, clock, random: rng(3), convIds: ['c1', 'c2'] });
    await b.ready();
    expect(store.snapshot().cursors.get('c1')).toBe(SEEDED);
    expect(store.snapshot().cursors.get('c2')).toBe(4);
    expect(store.snapshot().messages.size).toBe(SEEDED + 4);
    // The minimum over the synced conversations.
    expect(b.stats().eventCursor).toBe(4);
  });

  it('ready() does not wait for a catch-up while the app is offline', async () => {
    const clock = createFakeScheduler();
    const server = createServer(1, clock);
    const store = createReferenceStore();
    const b = createReferenceClient({ actor: devB, server, store, clock, random: rng(3), convIds: ['c1'] });
    await b.setOnline(false);
    await b.ready();
    expect(b.stats().eventCursor).toBe(0);
    await b.setOnline(true);
    await b.quiesce();
    expect(b.stats().eventCursor).toBe(SEEDED);
  });

  it("shows a peer's select as confirmed at the new revision, fires onFrameChange once and plays nothing", async () => {
    const { a, b } = await setup();
    const seen = changesOf(b);
    a.select('c1', 1, 'love@1');
    await settle(a, b);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(seen).toEqual([{ frameId: 'love@1', revision: 1, status: 'confirmed' }]);
    expect(b.stats()).toMatchObject({ playCalls: 0, eventCursor: SEEDED + 1 });
    expect(a.stats()).toMatchObject({ playCalls: 0, eventCursor: SEEDED + 1 });
  });

  it('writes each event together with its cursor in one applyEvents call', async () => {
    const { a, b, applyB } = await setup();
    a.select('c1', 1, 'love@1');
    await settle(a, b);
    const expected = Array.from({ length: SEEDED + 1 }, (_, i) => ({
      seqs: [String(i + 1)],
      nextCursor: i + 1,
      reconcile: [],
      ok: true,
    }));
    expect(applyB).toEqual(expected);
  });

  it('a stale event at C+1 consumes its seq without changing the view; a duplicate changes nothing', async () => {
    const { a, b, toB, applyB } = await setup();
    // B's own two selects are ACKed while their events are held: B's view runs ahead of its cursor.
    toB.hold = isEvent;
    b.select('c1', 1, 'love@1');
    await settle(a, b);
    b.select('c1', 1, 'fire@1');
    await settle(a, b);
    toB.hold = () => false;
    const ahead = { frameId: 'fire@1', revision: 2, status: 'confirmed' };
    expect(b.frameOf('c1', 1)).toEqual(ahead);
    expect(b.stats().eventCursor).toBe(SEEDED);
    const [stale, current] = toB.held as [ServerEvent, ServerEvent];
    expect([stale.event_seq, stale.frame_revision]).toEqual(['11', '1']);

    const seen = changesOf(b);
    const before = applyB.length;
    toB.deliver(stale);
    expect(b.frameOf('c1', 1)).toEqual(ahead);
    expect(b.stats().eventCursor).toBe(SEEDED + 1);
    expect(applyB.slice(before)).toEqual([{ seqs: ['11'], nextCursor: 11, reconcile: [], ok: true }]);

    toB.deliver(current);
    expect(b.stats().eventCursor).toBe(SEEDED + 2);

    // Duplicates (seq <= C) are dropped before any write.
    toB.deliver(stale);
    toB.deliver(current);
    expect(b.frameOf('c1', 1)).toEqual(ahead);
    expect(b.stats().eventCursor).toBe(SEEDED + 2);
    expect(applyB.slice(before).map((c) => c.seqs)).toEqual([['11'], ['12']]);
    expect(seen).toEqual([]);
  });

  it('buffers C+2 when it arrives before C+1, fetches the gap, then applies both in order', async () => {
    const { clock, a, b, toB, applyB, fetches } = await setup();
    toB.hold = (f) => isEvent(f) && f.event_seq === '11';
    const fetchesBefore = fetches.length;
    const appliesBefore = applyB.length;
    a.select('c1', 1, 'love@1');
    a.select('c1', 2, 'fire@1');
    const reached = () => toB.seen.some((f) => isEvent(f) && f.event_seq === '12');
    for (let t = 0; t < 1000 && !reached(); t += 1) clock.advance(1);
    expect(reached()).toBe(true);

    const early = toB.seen.find((f) => isEvent(f) && f.event_seq === '12') as ServerEvent;
    expect(b.frameOf('c1', Number(early.message_seq))).toEqual({ frameId: null, revision: 0, status: 'confirmed' });
    expect(b.stats().eventCursor).toBe(SEEDED);
    expect(applyB.length).toBe(appliesBefore);
    expect(fetches.slice(fetchesBefore)).toContainEqual({ deviceId: devB.deviceId, after: SEEDED });

    await settle(a, b);
    expect(applyB.slice(appliesBefore).map((c) => [c.seqs, c.nextCursor])).toEqual([
      [['11'], 11],
      [['12'], 12],
    ]);
    expect(b.stats().eventCursor).toBe(SEEDED + 2);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(b.frameOf('c1', 2)).toEqual({ frameId: 'fire@1', revision: 1, status: 'confirmed' });

    // The held original arrives late: a duplicate.
    toB.deliver(toB.held[0] as ServerFrame);
    expect(applyB.length).toBe(appliesBefore + 2);
  });

  it('drops an overflowing gap buffer and still converges by refetching from the cursor', async () => {
    const { clock, server, a, b, toB, fetches } = await setup();
    const fetchesBefore = fetches.length;
    toB.hold = (f) => isEvent(f) && f.event_seq === '11';
    // 1,100 peer events after the missing one arrive live; the buffer is bounded below that.
    const link = server.connect(peer, () => {}, () => {});
    link.send(peerSelect('p-0', 1, 'love@1', 0));
    clock.advance(200);
    for (let i = 1; i <= 1100; i += 1) {
      const target = CATALOG[i % CATALOG.length] as string;
      server.core.apply(peer, peerSelect(`p-${i}`, 2, target, i - 1), clock.now());
    }
    // core.apply does not fan out: deliver them to B live, newest last.
    for (const e of server.core.inspect().events.slice(SEEDED + 1)) toB.deliver(e);
    await settle(a, b);
    expect(b.stats().eventCursor).toBe(server.core.highWater('c1'));
    const top = server.core.inspect().frames.get('c1:2') as MessageState;
    expect(b.frameOf('c1', 2)).toEqual(confirmedView(top));
    // The dropped events came back page by page; an unbounded buffer would have needed one page.
    const pagesB = fetches.slice(fetchesBefore).filter((f) => f.deviceId === devB.deviceId);
    expect(pagesB.length).toBeGreaterThanOrEqual(1000 / 50);
  });

  it("an own event that arrives before its ACK settles the op; the late ACK is ignored", async () => {
    const { a, b, toA, storeA } = await setup();
    toA.hold = (f) => f.type === 'ACK';
    const seen = changesOf(a);
    a.select('c1', 1, 'love@1');
    await settle(a, b);
    expect(a.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(a.stats()).toMatchObject({ outboxSize: 0, wireFrames: 1, eventCursor: SEEDED + 1 });
    expect(storeA.snapshot().messages.get('c1:1')).toEqual({ frameId: 'love@1', revision: 1 });

    toA.hold = () => false;
    expect(toA.held.map((f) => f.type)).toEqual(['ACK']);
    toA.deliver(toA.held[0] as ServerFrame);
    await settle(a, b);
    expect(seen).toEqual([
      { frameId: 'love@1', revision: 0, status: 'pending' },
      { frameId: 'love@1', revision: 1, status: 'confirmed' },
    ]);
  });

  it("never overwrites a pending local choice with a received event; the reply settles it", async () => {
    const { clock, server, a, b, toB } = await setup();
    a.select('c1', 1, 'love@1');
    for (let t = 0; t < 1000 && server.core.inspect().received.length === 0; t += 1) clock.advance(1);
    // A's op is committed but its event has not reached B yet; B taps against the old revision.
    toB.hold = (f) => !isEvent(f);
    b.select('c1', 1, 'fire@1');
    clock.advance(400);
    expect(b.stats().eventCursor).toBe(SEEDED + 1);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'fire@1', revision: 0, status: 'pending' });

    toB.hold = () => false;
    for (const f of toB.held.splice(0)) toB.deliver(f);
    await settle(a, b);
    // A owns the frame now, so B's tap is refused (owner rule) and B shows A's frame as failed.
    expect(server.core.inspect().received.map((r) => r.outcome)).toEqual(['APPLIED', 'FORBIDDEN']);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'failed' });
    expect(b.stats().outboxSize).toBe(1);
  });

  it('fetches an uncached message before applying its event and never downgrades it', async () => {
    const clock = createFakeScheduler();
    const server = createServer(1, clock);
    // A cached cursor at the seeded high-water mark, with message 5 evicted from the store.
    const messages = new Map<string, MessageState>();
    for (let seq = 1; seq <= SEEDED; seq += 1) if (seq !== 5) messages.set(messageKey('c1', seq), { frameId: null, revision: 0 });
    const store = createReferenceStore({ cursors: new Map([['c1', SEEDED]]), messages });
    const order: string[] = [];
    const fetchMessage = server.fetchMessage;
    server.fetchMessage = (actor, req, cb) => {
      order.push(`fetchMessage ${req.seq}`);
      fetchMessage(actor, req, cb);
    };
    const apply = store.applyEvents;
    store.applyEvents = (...args) => {
      order.push(`applyEvents ${args[1].map((e) => e.event_seq).join(',')}`);
      return apply(...args);
    };
    const b = createReferenceClient({ actor: devB, server, store, clock, random: rng(7), convIds: ['c1'] });
    await b.ready();
    await b.quiesce();
    expect(order).toEqual([]);

    await b.setOnline(false);
    server.core.apply(peer, peerSelect('p-1', 5, 'love@1', 0), clock.now());
    server.core.apply(peer, peerSelect('p-2', 5, 'fire@1', 1), clock.now());
    const seen = changesOf(b, 'c1:5');
    await b.setOnline(true);
    await b.quiesce();

    expect(order).toEqual(['fetchMessage 5', 'applyEvents 11', 'applyEvents 12']);
    expect(seen).toEqual([{ frameId: 'fire@1', revision: 2, status: 'confirmed' }]);
    expect(store.snapshot().messages.get('c1:5')).toEqual({ frameId: 'fire@1', revision: 2 });
    expect(b.stats().eventCursor).toBe(SEEDED + 2);
  });

  it('pauses the conversation when fetching an uncached message fails, and resumes on its own after a backoff', async () => {
    const clock = createFakeScheduler();
    const server = createServer(1, clock);
    const messages = new Map<string, MessageState>();
    for (let seq = 1; seq <= SEEDED; seq += 1) if (seq !== 5) messages.set(messageKey('c1', seq), { frameId: null, revision: 0 });
    const store = createReferenceStore({ cursors: new Map([['c1', SEEDED]]), messages });
    const applied = spyApply(store);
    const messageReplies: boolean[] = [];
    const fetchMessage = server.fetchMessage;
    server.fetchMessage = (actor, req, cb) =>
      fetchMessage(actor, req, (r) => {
        messageReplies.push(r.ok);
        cb(r);
      });
    const b = createReferenceClient({ actor: devB, server, store, clock, random: rng(7), convIds: ['c1'] });
    await b.ready();
    await b.quiesce();
    await b.setOnline(false);
    server.core.apply(peer, peerSelect('p-1', 5, 'love@1', 0), clock.now());
    server.core.apply(peer, peerSelect('p-2', 6, 'fire@1', 0), clock.now());

    await b.setOnline(true); // starts the catch-up fetch
    server.failFetch(1); // the next fetch is the message fetch
    for (let t = 0; t < 1000 && messageReplies.length === 0; t += 1) clock.advance(1);
    expect(messageReplies).toEqual([false]);
    expect(b.stats().eventCursor).toBe(SEEDED);
    expect(applied).toEqual([]);
    expect(b.frameOf('c1', 5)).toBeNull();
    expect(b.frameOf('c1', 6)).toEqual({ frameId: null, revision: 0, status: 'confirmed' });

    // The link is still up: the paused catch-up is re-run from the cursor without a reconnect.
    await b.quiesce();
    expect(messageReplies).toEqual([false, true]);
    expect(b.stats().eventCursor).toBe(SEEDED + 2);
    expect(b.frameOf('c1', 5)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(b.frameOf('c1', 6)).toEqual({ frameId: 'fire@1', revision: 1, status: 'confirmed' });
    expect(applied.map((c) => c.seqs)).toEqual([['11'], ['12']]);
  });

  it('a refused receiver write leaves cursor and view unchanged; once writes work again the event applies once', async () => {
    const { clock, a, b, storeB, applyB } = await setup();
    const seen = changesOf(b);
    const before = applyB.length;
    storeB.failWrites((k) => k === 'applyEvents');
    a.select('c1', 1, 'love@1');
    // B retries its paused catch-up with backoff while writes are refused, so neither can settle on the shared
    // clock yet: advance virtual time instead.
    clock.advance(3000);
    expect(applyB.length).toBeGreaterThan(before + 1);
    expect(b.stats().eventCursor).toBe(SEEDED);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: null, revision: 0, status: 'confirmed' });
    expect(storeB.snapshot().cursors.get('c1')).toBe(SEEDED);
    expect(seen).toEqual([]);

    storeB.failWrites(() => false);
    await settle(a, b);
    expect(b.stats().eventCursor).toBe(SEEDED + 1);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(applyB.slice(before).filter((c) => c.ok).map((c) => c.seqs)).toEqual([['11']]);
    expect(seen).toEqual([{ frameId: 'love@1', revision: 1, status: 'confirmed' }]);
  });

  it('two devices of one user select at the same instant: the CONFLICT loser retries on its own frame, both converge', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const clock = createFakeScheduler();
      const server = createServer(seed, clock);
      const one = createReferenceClient({ actor: devA, server, store: createReferenceStore(), clock, random: rng(seed + 100), convIds: ['c1'] });
      const two = createReferenceClient({ actor: devA2, server, store: createReferenceStore(), clock, random: rng(seed + 200), convIds: ['c1'] });
      await one.ready();
      await two.ready();
      await settle(one, two);
      const seenOne = changesOf(one);
      const seenTwo = changesOf(two);

      one.select('c1', 1, 'love@1');
      two.select('c1', 1, 'fire@1');
      await settle(one, two);

      // Same user, so the frame is the loser's own: its one retry on revision 1 applies and its choice wins.
      const received = server.core.inspect().received;
      expect(received.map((r) => r.outcome)).toEqual(['APPLIED', 'CONFLICT', 'APPLIED']);
      const loser = received[1]?.actor.deviceId === devA.deviceId ? 'love@1' : 'fire@1';
      const top = server.core.inspect().frames.get('c1:1') as MessageState;
      expect(top).toEqual({ frameId: loser, revision: 2 });
      for (const c of [one, two]) {
        expect(c.frameOf('c1', 1)).toEqual(confirmedView(top));
        expect(c.stats()).toMatchObject({ outboxSize: 0, eventCursor: SEEDED + 2, playCalls: 0 });
      }
      // Each device shows its own pending choice first and ends on the server's frame; the loser stays
      // pending through its retry and never shows the other device's frame over its own tap.
      for (const [seen, mine] of [[seenOne, 'love@1'], [seenTwo, 'fire@1']] as const) {
        expect(seen[0]).toEqual({ frameId: mine, revision: 0, status: 'pending' });
        expect(seen.at(-1)).toEqual(confirmedView(top));
        if (mine === loser) expect(seen.slice(0, -1).every((v) => v.frameId === mine && v.status === 'pending')).toBe(true);
      }
    }
  });

  it('rebuilds cursors from the store after a crash and resumes from them', async () => {
    const { a, b, applyB } = await setup();
    a.select('c1', 1, 'love@1');
    await settle(a, b);
    b.crashAndRestart();
    expect(b.stats().eventCursor).toBe(SEEDED + 1);
    expect(b.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    const before = applyB.length;
    a.select('c1', 2, 'fire@1');
    await settle(a, b);
    expect(applyB.slice(before).map((c) => c.seqs)).toEqual([['12']]);
    expect(b.stats().eventCursor).toBe(SEEDED + 2);
  });
});

describe('reference store receive additions', () => {
  it('starts from an initial snapshot (copied, not shared)', () => {
    const cursors = new Map([['c1', 4]]);
    const store = createReferenceStore({ cursors, messages: new Map([['c1:1', { frameId: 'love@1', revision: 2 }]]) });
    cursors.set('c1', 99);
    const snap = store.snapshot();
    expect(snap.cursors.get('c1')).toBe(4);
    expect(snap.messages.get('c1:1')).toEqual({ frameId: 'love@1', revision: 2 });
    expect(snap.ops).toEqual([]);
  });

  it('applyEvents merges fetched message state in the same write, never lowering a revision', () => {
    const store = createReferenceStore();
    const event: ServerEvent = {
      schema_version: 1,
      type: 'EVENT',
      conversation_id: 'c1',
      event_seq: '11',
      kind: 'frame_selected',
      message_seq: '5',
      actor_user_id: 'u3',
      actor_device_id: 'd9',
      op_id: 'p-1',
      frame_asset_id: 'love@1',
      frame_revision: '1',
      is_noop: false,
    };
    expect(store.applyEvents('c1', [event], 11, [], [{ messageSeq: 5, state: { frameId: 'fire@1', revision: 2 } }])).toBe(true);
    expect(store.snapshot().messages.get('c1:5')).toEqual({ frameId: 'fire@1', revision: 2 });
    expect(store.snapshot().cursors.get('c1')).toBe(11);
  });
});
