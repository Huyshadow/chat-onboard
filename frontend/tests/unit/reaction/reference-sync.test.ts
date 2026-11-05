import { describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { KR1, type FrameChange, type FrameSelectOp, type ServerEvent, type ServerFrame, type WireOp } from '../../helpers/reaction/contract';
import { createReferenceClient } from '../../helpers/reaction/reference-client';
import { createReferenceStore, messageKey, type MessageState, type ReferenceStore } from '../../helpers/reaction/reference-store';
import type { Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer, type SpecServer } from '../../helpers/reaction/spec-server';

const CATALOG = ['love@1', 'fire@1', 'clap@1'];
const PAGE = 50;
const BACKLOG = 1000;
const SENTINEL = Number.MAX_SAFE_INTEGER;
const devA: Actor = { userId: 'u1', deviceId: 'd1' };
const devB: Actor = { userId: 'u2', deviceId: 'd2' };
const peer: Actor = { userId: 'u3', deviceId: 'd9' };

type Clock = ReturnType<typeof createFakeScheduler>;
type Client = ReturnType<typeof createReferenceClient>;

function createServer(seed: number, clock: Clock, messages: number, jitterMs: number = KR1.latencyJitterMs): SpecServer {
  const server = createSpecServer({
    random: rng(seed),
    schedule: clock.schedule,
    now: clock.now,
    oneWayMs: KR1.latencyOneWayMs,
    jitterMs,
    catalog: CATALOG,
  });
  for (const user of ['u1', 'u2', 'u3']) server.core.addMember('c1', user);
  server.core.seedMessages('c1', messages);
  return server;
}

/** Records what reaches one device's live link (with the virtual time) and lets the test inject frames. */
function intercept(server: SpecServer, clock: Clock, deviceId: string) {
  const ctl = { seen: [] as { at: number; frame: ServerFrame }[], deliver: (_f: ServerFrame) => {} };
  const connect = server.connect;
  server.connect = (actor, onFrame, onClose) => {
    if (actor.deviceId !== deviceId) return connect(actor, onFrame, onClose);
    ctl.deliver = (f) => onFrame(structuredClone(f));
    return connect(
      actor,
      (f) => {
        ctl.seen.push({ at: clock.now(), frame: f });
        onFrame(f);
      },
      onClose,
    );
  };
  return ctl;
}

function countConnects(server: SpecServer, deviceId: string): () => number {
  let n = 0;
  const connect = server.connect;
  server.connect = (actor, onFrame, onClose) => {
    if (actor.deviceId === deviceId) n += 1;
    return connect(actor, onFrame, onClose);
  };
  return () => n;
}

interface PageCall {
  deviceId: string;
  after: number;
  through: number;
  limit: number;
  sentAt: number;
  // Filled when the reply arrives.
  reply?: { at: number; ok: boolean; highWater?: number; seqs?: number[] };
}

function spyPages(server: SpecServer, clock: Clock): PageCall[] {
  const calls: PageCall[] = [];
  const fetchEvents = server.fetchEvents;
  server.fetchEvents = (actor, req, cb) => {
    const call: PageCall = { deviceId: actor.deviceId, after: req.after, through: req.through, limit: req.limit, sentAt: clock.now() };
    calls.push(call);
    fetchEvents(actor, req, (r) => {
      call.reply = r.ok
        ? { at: clock.now(), ok: true, highWater: r.highWater, seqs: r.events.map((e) => Number(e.event_seq)) }
        : { at: clock.now(), ok: false };
      cb(r);
    });
  };
  return calls;
}

/** Successful applyEvents calls, as the event_seqs they carried, in call order. */
function spyApplied(store: ReferenceStore): number[] {
  const applied: number[] = [];
  const apply = store.applyEvents;
  store.applyEvents = (convId, events, nextCursor, reconcileOpIds, fetched) => {
    const ok = apply(convId, events, nextCursor, reconcileOpIds, fetched);
    if (ok) for (const e of events) applied.push(Number(e.event_seq));
    return ok;
  };
  return applied;
}

function countsBySeq(applied: number[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const seq of applied) counts.set(seq, (counts.get(seq) ?? 0) + 1);
  return counts;
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

function select(opId: string, seq: number, frameId: string, base: number): FrameSelectOp {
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

function frameOn(server: SpecServer, seq: number): MessageState {
  return server.core.inspect().frames.get(messageKey('c1', seq)) ?? { frameId: null, revision: 0 };
}

/** Commits n peer frame changes round-robin over `messages` straight into the core (no live fan-out). */
function peerChanges(server: SpecServer, clock: Clock, n: number, messages: number[], tag = 'p'): ServerEvent[] {
  const out: ServerEvent[] = [];
  for (let i = 0; i < n; i += 1) {
    const seq = messages[i % messages.length] as number;
    const { revision } = frameOn(server, seq);
    // The frame at revision r is CATALOG[(r - 1) % 3], so CATALOG[r % 3] is always a change.
    const { event } = server.core.apply(peer, select(`${tag}-${i}`, seq, CATALOG[revision % CATALOG.length] as string, revision), clock.now());
    if (event) out.push(event);
  }
  return out;
}

function expectViewsMatchServer(client: Client, server: SpecServer, seqs: number[]) {
  for (const seq of seqs) expect(client.frameOf('c1', seq)).toEqual({ ...frameOn(server, seq), status: 'confirmed' });
}

async function settle(...clients: Client[]) {
  for (const c of clients) await c.quiesce();
}

async function setup(o: { seed?: number; messages?: number; withA?: boolean; jitterMs?: number } = {}) {
  const seed = o.seed ?? 1;
  const messages = o.messages ?? 10;
  const clock = createFakeScheduler();
  const server = createServer(seed, clock, messages, o.jitterMs);
  const toB = intercept(server, clock, devB.deviceId);
  const connectsB = countConnects(server, devB.deviceId);
  const pages = spyPages(server, clock);
  const storeB = createReferenceStore();
  const appliedB = spyApplied(storeB);
  const b = createReferenceClient({ actor: devB, server, store: storeB, clock, random: rng(seed + 2000), convIds: ['c1'] });
  const a =
    o.withA === false
      ? null
      : createReferenceClient({ actor: devA, server, store: createReferenceStore(), clock, random: rng(seed + 1000), convIds: ['c1'] });
  await a?.ready();
  await b.ready();
  await settle(...(a ? [a, b] : [b]));
  return { clock, server, toB, connectsB, pages, storeB, appliedB, b, a: a as Client };
}

const pagesOf = (pages: PageCall[], deviceId: string, from = 0) => pages.slice(from).filter((p) => p.deviceId === deviceId);

describe('reference client reconnect and catch-up', () => {
  it('offline B catches up on 50 peer changes: views equal the server, cursor at high-water, nothing plays', async () => {
    const { server, toB, b, a } = await setup({ messages: KR1.offlinePeerChanges });
    await b.setOnline(false);
    const liveBefore = toB.seen.length;
    const seen: FrameChange[] = [];
    b.onFrameChange((c) => seen.push(c));
    const messages = range(1, KR1.offlinePeerChanges);
    for (const seq of messages) a.select('c1', seq, CATALOG[seq % CATALOG.length] as string);
    await settle(a, b);
    // The closed link delivers nothing live, and B's views have not moved.
    expect(toB.seen.length).toBe(liveBefore);
    expect(seen).toEqual([]);
    expect(b.stats().eventCursor).toBe(KR1.offlinePeerChanges);

    await b.setOnline(true);
    await settle(a, b);
    expectViewsMatchServer(b, server, messages);
    expect(b.stats()).toMatchObject({ eventCursor: server.core.highWater('c1'), playCalls: 0, outboxSize: 0 });
    expect(seen.length).toBe(KR1.offlinePeerChanges);
  });

  it('5 local selects made offline survive reload(), stay offline until setOnline(true), then commit once with their op ids', async () => {
    const { server, connectsB, storeB, b } = await setup({ withA: false });
    await b.setOnline(false);
    const messages = range(1, KR1.offlineLocalOps);
    for (const seq of messages) b.select('c1', seq, 'love@1');
    const queued = storeB.snapshot().ops.map((o) => o.op);
    expect(queued.length).toBe(KR1.offlineLocalOps);
    expect(b.stats().wireFrames).toBe(0);

    const connects = connectsB();
    await b.reload();
    await b.quiesce();
    // Reload while offline restores the queue but does not connect.
    expect(connectsB()).toBe(connects);
    expect(b.stats()).toMatchObject({ wireFrames: 0, outboxSize: KR1.offlineLocalOps });
    for (const seq of messages) expect(b.frameOf('c1', seq)).toEqual({ frameId: 'love@1', revision: 0, status: 'pending' });
    expect(server.core.inspect().received).toEqual([]);

    await b.setOnline(true);
    await b.quiesce();
    expect(connectsB()).toBe(connects + 1);
    const sent: WireOp[] = server.core.inspect().received.filter((r) => r.actor.deviceId === devB.deviceId).map((r) => r.op);
    expect(sent.sort((x, y) => x.op_id.localeCompare(y.op_id))).toEqual(queued.sort((x, y) => x.op_id.localeCompare(y.op_id)));
    for (const op of queued) expect(server.core.inspect().ops.get(op.op_id)).toBe(1);
    for (const seq of messages) expect(b.frameOf('c1', seq)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(b.stats()).toMatchObject({ outboxSize: 0, eventCursor: server.core.highWater('c1') });
  });

  it('Review Focus 3: a failed second page pauses at a contiguous cursor, then resumes on its own with no gap or duplicate', async () => {
    const { clock, server, connectsB, pages, storeB, appliedB, b } = await setup({ withA: false });
    const start = b.stats().eventCursor;
    await b.setOnline(false);
    peerChanges(server, clock, BACKLOG, range(1, 10));
    const high = server.core.highWater('c1');
    expect(high).toBe(start + BACKLOG);

    const from = pages.length;
    server.failFetch(2);
    await b.setOnline(true);
    const connects = connectsB();
    const run = () => pagesOf(pages, devB.deviceId, from);
    for (let t = 0; t < 1000 && run()[1]?.reply === undefined; t += 1) clock.advance(1);
    expect(run().map((p) => p.reply?.ok)).toEqual([true, false]);
    expect(b.stats().eventCursor).toBe(start + PAGE);
    expect(storeB.snapshot().cursors.get('c1')).toBe(start + PAGE);
    expect(appliedB.filter((s) => s > start)).toEqual(range(start + 1, start + PAGE));

    // The link is still up: after a backoff (300 ms +/- 20%) the catch-up re-runs from the cursor with a fresh H.
    const failedAt = run()[1]?.reply?.at as number;
    await b.quiesce();
    expect(connectsB()).toBe(connects);
    const resumed = run().slice(2);
    expect(resumed[0]).toMatchObject({ after: start + PAGE, through: SENTINEL });
    expect((resumed[0]?.sentAt as number) - failedAt).toBeGreaterThanOrEqual(240);
    expect(b.stats().eventCursor).toBe(high);
    expect(appliedB.filter((s) => s > start)).toEqual(range(start + 1, high));
    expect([...countsBySeq(appliedB).values()].every((n) => n === 1)).toBe(true);
    expectViewsMatchServer(b, server, range(1, 10));
  });

  it('Review Focus 4: a second remove commits a NOOP; replayed on a fresh device the message stays frameless at its revision', async () => {
    const { clock, server, a } = await setup();
    a.select('c1', 3, 'love@1');
    await a.quiesce();
    a.remove('c1', 3);
    await a.quiesce();
    a.remove('c1', 3);
    await a.quiesce();
    const events = server.core.inspect().events.filter((e) => e.message_seq === '3');
    expect(events.map((e) => [e.kind, e.frame_asset_id, e.frame_revision, e.is_noop])).toEqual([
      ['message_created', null, '0', false],
      ['frame_selected', 'love@1', '1', false],
      ['frame_removed', null, '2', false],
      ['frame_removed', null, '2', true],
    ]);
    const noop = events[3] as ServerEvent;

    const fresh: Actor = { userId: 'u2', deviceId: 'd5' };
    const store = createReferenceStore();
    const applied = spyApplied(store);
    const c = createReferenceClient({ actor: fresh, server, store, clock, random: rng(55), convIds: ['c1'] });
    const seen: FrameChange['view'][] = [];
    c.onFrameChange((ch) => {
      if (ch.messageSeq === 3) seen.push(ch.view);
    });
    await c.ready();
    await c.quiesce();
    expect(applied).toContain(Number(noop.event_seq));
    expect(c.stats().eventCursor).toBe(server.core.highWater('c1'));
    expect(c.frameOf('c1', 3)).toEqual({ frameId: null, revision: 2, status: 'confirmed' });
    expect(store.snapshot().messages.get('c1:3')).toEqual({ frameId: null, revision: 2 });
    // The NOOP changes nothing: no view change after the effective remove, and no play.
    expect(seen).toEqual([
      { frameId: null, revision: 0, status: 'confirmed' },
      { frameId: 'love@1', revision: 1, status: 'confirmed' },
      { frameId: null, revision: 2, status: 'confirmed' },
    ]);
    expect(c.stats().playCalls).toBe(0);
  });

  it('Review Focus 5: during a 1,000-event catch-up with live selects, pages stop at the fixed H and buffered events drain once', async () => {
    const { clock, server, toB, pages, appliedB, b, a } = await setup();
    const start = b.stats().eventCursor;
    await b.setOnline(false);
    peerChanges(server, clock, BACKLOG, range(1, 5));

    const from = pages.length;
    await b.setOnline(true);
    const catchUp = () => pagesOf(pages, devB.deviceId, from);
    const caughtUp = () => {
      const run = catchUp();
      const last = run[run.length - 1];
      return run.length > 0 && last?.reply !== undefined && last.after + PAGE >= (run[0]?.reply?.highWater ?? Infinity);
    };
    // H is fixed by the first page reply; from then on A keeps selecting on messages 6..10 while B pages.
    for (let t = 0; t < 1000 && catchUp()[0]?.reply === undefined; t += 1) clock.advance(1);
    for (let i = 0; !caughtUp() && i < 2000; i += 1) {
      a.select('c1', 6 + (i % 5), CATALOG[i % CATALOG.length] as string);
      clock.advance(50);
    }
    expect(caughtUp()).toBe(true);
    const run = catchUp();
    const endedAt = run[run.length - 1]?.reply?.at as number;
    await settle(a, b);

    const h = catchUp()[0]?.reply?.highWater as number;
    expect(h).toBe(start + BACKLOG);
    // The catch-up's pages are those below H. A later request (after >= H) is a separate gap fill when
    // jitter lets a live event overtake its predecessor; it opens a new catch-up with a fresh H.
    const requests = catchUp().filter((p) => p.after < h);
    expect(requests[0]?.through).toBe(SENTINEL);
    expect(requests.slice(1).map((p) => p.through)).toEqual(Array(requests.length - 1).fill(h));
    expect(requests.length).toBe(BACKLOG / PAGE);
    expect(requests.every((p) => p.limit === PAGE)).toBe(true);
    expect(catchUp().slice(requests.length).every((p) => p.after >= h && p.through === SENTINEL)).toBe(true);

    // Live events past H reached B before its catch-up ended: they waited in the buffer.
    const liveAboveH = toB.seen.filter((s) => s.frame.type === 'EVENT' && Number(s.frame.event_seq) > h && s.at <= endedAt);
    expect(liveAboveH.length).toBeGreaterThan(0);

    const high = server.core.highWater('c1');
    expect(high).toBeGreaterThan(h);
    expect(appliedB.filter((s) => s > start)).toEqual(range(start + 1, high));
    expect([...countsBySeq(appliedB).values()].every((n) => n === 1)).toBe(true);
    expect(b.stats()).toMatchObject({ eventCursor: high, playCalls: 0 });
    expectViewsMatchServer(b, server, range(1, 10));
  });

  it('a full buffer of live events is not dropped when catch-up pages fill the gap at C+1', async () => {
    const { clock, server, toB, pages, appliedB, b } = await setup({ withA: false });
    const start = b.stats().eventCursor;
    await b.setOnline(false);
    peerChanges(server, clock, BACKLOG, range(1, 5));
    const from = pages.length;
    await b.setOnline(true);
    const run = () => pagesOf(pages, devB.deviceId, from);
    for (let t = 0; t < 1000 && run()[0]?.reply === undefined; t += 1) clock.advance(1);
    const h = run()[0]?.reply?.highWater as number;
    expect(h).toBe(start + BACKLOG);
    expect(run().length).toBe(2);

    // 1,000 live events past H (exactly the buffer bound) arrive while the backlog is still being paged.
    for (const e of peerChanges(server, clock, 1000, range(6, 10), 'live')) toB.deliver(e);
    await b.quiesce();

    // Every page stayed inside the backlog: no live event was dropped and refetched.
    expect(run().every((p) => p.after < h)).toBe(true);
    expect(run().length).toBe(BACKLOG / PAGE);
    const high = server.core.highWater('c1');
    expect(high).toBe(h + 1000);
    expect(appliedB.filter((s) => s > start)).toEqual(range(start + 1, high));
    expect(b.stats().eventCursor).toBe(high);
  });

  it('merges a fetched uncached message into the view under its own key, with the event that needed it', async () => {
    const clock = createFakeScheduler();
    const server = createServer(1, clock, 10);
    const messages = new Map<string, MessageState>();
    for (let seq = 1; seq <= 10; seq += 1) if (seq !== 5) messages.set(messageKey('c1', seq), { frameId: null, revision: 0 });
    const store = createReferenceStore({ cursors: new Map([['c1', 10]]), messages });
    const b = createReferenceClient({ actor: devB, server, store, clock, random: rng(7), convIds: ['c1'] });
    await b.ready();
    await b.quiesce();
    await b.setOnline(false);
    peerChanges(server, clock, 2, [5]);
    const seen: { view: FrameChange['view']; cursor: number | undefined; row: MessageState | undefined }[] = [];
    b.onFrameChange((c) => {
      if (c.messageSeq === 5) seen.push({ view: c.view, cursor: store.snapshot().cursors.get('c1'), row: store.snapshot().messages.get('c1:5') });
    });
    await b.setOnline(true);
    await b.quiesce();
    // Shown at event 11 already (the fetched row is newer than the event), equal to the stored row.
    const top = frameOn(server, 5);
    expect(top.revision).toBe(2);
    expect(seen).toEqual([{ view: { ...top, status: 'confirmed' }, cursor: 11, row: top }]);
    expect(b.frameOf('c1', 5)).toEqual({ ...top, status: 'confirmed' });
  });

  it('pauses instead of re-requesting a page that makes no progress, retrying with backoff until it does', async () => {
    const { clock, server, connectsB, pages, b } = await setup({ withA: false });
    const start = b.stats().eventCursor;
    await b.setOnline(false);
    peerChanges(server, clock, 10, range(1, 10));
    // A faulty reply: no events although its high-water mark says more exist.
    let lie = true;
    const fetchEvents = server.fetchEvents;
    server.fetchEvents = (actor, req, cb) => fetchEvents(actor, req, (r) => cb(lie && r.ok ? { ...r, events: [] } : r));

    const from = pages.length;
    await b.setOnline(true);
    const connects = connectsB();
    clock.advance(5000);
    // Retries back off (300, 600, 1200, 2400 ms, +/- 20%) instead of re-requesting after every reply.
    const tries = pagesOf(pages, devB.deviceId, from);
    expect(tries.length).toBeGreaterThanOrEqual(3);
    expect(tries.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < tries.length; i += 1) {
      const gap = (tries[i]?.sentAt as number) - (tries[i - 1]?.reply?.at as number);
      expect(gap).toBeGreaterThanOrEqual(300 * 2 ** (i - 1) * 0.8);
    }
    expect(b.stats().eventCursor).toBe(start);

    lie = false;
    await b.quiesce();
    expect(connectsB()).toBe(connects);
    expect(b.stats().eventCursor).toBe(server.core.highWater('c1'));
    expectViewsMatchServer(b, server, range(1, 10));
  });

  it('a page built before a live event B already holds is stale, not stuck: B keeps applying live events', async () => {
    // No jitter, so the test controls when the server builds the page (one way = 50 ms).
    const { clock, server, toB, pages, b } = await setup({ withA: false, jitterMs: 0 });
    const start = b.stats().eventCursor;
    const from = pages.length;
    await b.setOnline(false);
    await b.setOnline(true);
    clock.advance(60); // the server has built an empty page with highWater = start
    const [first, second] = peerChanges(server, clock, 2, [1, 2]) as [ServerEvent, ServerEvent];
    toB.deliver(second); // jitter: the later live event arrives first
    clock.advance(60); // the stale, empty reply arrives
    expect(pagesOf(pages, devB.deviceId, from)[0]?.reply).toMatchObject({ ok: true, highWater: start, seqs: [] });
    toB.deliver(first);
    // Not paused: both apply at once, in order.
    const high = server.core.highWater('c1');
    expect(high).toBe(start + 2);
    expect(b.stats().eventCursor).toBe(high);
    await b.quiesce();
    expect(b.stats().eventCursor).toBe(high);
    expectViewsMatchServer(b, server, [1, 2]);
  });

  it('reconnects on its own after a server-side disconnect and converges without setOnline', async () => {
    const { clock, server, connectsB, b, a } = await setup();
    const connects = connectsB();
    // Every delivery drawn while the op is applied closes its link: A's ACK and both devices' events.
    server.faults.disconnectRate = 1;
    a.select('c1', 1, 'love@1');
    for (let t = 0; t < 1000 && server.core.inspect().received.length === 0; t += 1) clock.advance(1);
    server.faults.disconnectRate = 0;
    await settle(a, b);

    expect(connectsB()).toBe(connects + 1);
    const top = frameOn(server, 1);
    expect(top).toEqual({ frameId: 'love@1', revision: 1 });
    for (const c of [a, b]) {
      expect(c.frameOf('c1', 1)).toEqual({ ...top, status: 'confirmed' });
      expect(c.stats()).toMatchObject({ eventCursor: server.core.highWater('c1'), outboxSize: 0, playCalls: 0 });
    }
    expect([...server.core.inspect().ops.values()]).toEqual([1]);
  });
});
