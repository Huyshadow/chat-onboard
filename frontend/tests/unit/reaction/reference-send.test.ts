import { describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { KR1, type FrameSelectOp, type ServerEvent, type WireOp } from '../../helpers/reaction/contract';
import { createReferenceClient } from '../../helpers/reaction/reference-client';
import { createReferenceStore, type OutboxOp } from '../../helpers/reaction/reference-store';
import type { Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer, type SpecServer } from '../../helpers/reaction/spec-server';
import { maxInRollingWindow } from '../../helpers/reaction/stats';

const CATALOG = ['love@1', 'fire@1', 'clap@1'];
const ONE_WAY_MS = 50;
const JITTER_MS = 25;
const me: Actor = { userId: 'u1', deviceId: 'd1' };
const peer: Actor = { userId: 'u2', deviceId: 'd2' };

async function setup(seed = 1) {
  const clock = createFakeScheduler();
  const server = createSpecServer({
    random: rng(seed),
    schedule: clock.schedule,
    now: clock.now,
    oneWayMs: ONE_WAY_MS,
    jitterMs: JITTER_MS,
    catalog: CATALOG,
  });
  server.core.addMember('c1', 'u1');
  server.core.addMember('c1', 'u2');
  server.core.seedMessages('c1', 10);
  const store = createReferenceStore();
  // The send path in isolation: no conversation is synced, so lost ACKs are repaired only by resends.
  const client = createReferenceClient({ actor: me, server, store, clock, random: rng(seed + 1000), convIds: [] });
  await client.ready();
  return { clock, server, store, client };
}

/** What reached the server from this test's device, in arrival order. */
function arrivals(server: SpecServer, deviceId = me.deviceId) {
  return server.core.inspect().received.filter((r) => r.actor.deviceId === deviceId);
}

function peerRemove(opId: string, base: number, seq = 1): WireOp {
  return {
    schema_version: 1,
    type: 'FRAME_REMOVE',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: String(seq),
    base_revision: String(base),
  };
}

function peerSelect(opId: string, frameId: string, base: number, seq = 1): FrameSelectOp {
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

describe('reference client send path', () => {
  it('shows the tap as pending synchronously, before any scheduler tick', async () => {
    const { clock, client } = await setup();
    const before = clock.now();
    client.select('c1', 1, 'love@1');
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 0, status: 'pending' });
    expect(clock.now()).toBe(before);
  });

  it('confirms the tap and empties the outbox after quiesce', async () => {
    const { client, server } = await setup();
    const changes: string[] = [];
    client.onFrameChange((c) => changes.push(`${c.convId}:${c.messageSeq}:${c.view.status}`));
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(client.stats()).toMatchObject({ outboxSize: 0, wireFrames: 1, playCalls: 0 });
    expect(server.core.inspect().frames.get('c1:1')).toEqual({ frameId: 'love@1', revision: 1 });
    expect(changes).toEqual(['c1:1:pending', 'c1:1:confirmed']);
  });

  it('commits the outbox row before sending: a refused write sends nothing and shows failed', async () => {
    const { client, server, store } = await setup();
    store.failWrites((k) => k === 'putOp');
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    expect(server.core.inspect().ops.size).toBe(0);
    expect(arrivals(server)).toHaveLength(0);
    expect(client.stats().wireFrames).toBe(0);
    expect(client.stats().outboxSize).toBe(0);
    expect(client.frameOf('c1', 1)?.status).toBe('failed');
  });

  it('marks the op SENDING only once it is transmitted', async () => {
    const { client, store } = await setup();
    await client.setOnline(false);
    client.select('c1', 1, 'love@1');
    expect(store.snapshot().ops.map((o) => o.status)).toEqual(['PENDING']);
    await client.setOnline(true);
    expect(store.snapshot().ops.map((o) => [o.status, o.attempts])).toEqual([['SENDING', 1]]);
    await client.quiesce();
    expect(client.frameOf('c1', 1)?.status).toBe('confirmed');
  });

  it('resends the exact stored op when ACKs are lost; the server commits it once', async () => {
    const { clock, client, server } = await setup();
    server.faults.dropAckRate = 1;
    client.select('c1', 1, 'love@1');
    for (let t = 0; t < 20_000 && client.stats().wireFrames < 3; t += 1) clock.advance(1);
    expect(client.stats().wireFrames).toBe(3);
    server.faults.dropAckRate = 0;
    await client.quiesce();

    const got = arrivals(server);
    expect(got).toHaveLength(3);
    const first = got[0]?.op as WireOp;
    for (const r of got) expect(r.op).toEqual(first);
    expect(server.core.inspect().ops.get(first.op_id)).toBe(1);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(client.stats().outboxSize).toBe(0);
  });

  it('quiesce rejects in bounded virtual time when the client can never settle', async () => {
    const { clock, client, server } = await setup();
    server.faults.dropAckRate = 1;
    client.select('c1', 1, 'love@1');
    const wallStart = performance.now();
    await expect(client.quiesce()).rejects.toThrow('did not settle');
    expect(performance.now() - wallStart).toBeLessThan(5000);
    expect(clock.now()).toBeGreaterThan(600_000);
    expect(clock.now()).toBeLessThan(700_000);
    expect(client.frameOf('c1', 1)?.status).toBe('pending');
  });

  it('backs off retries (doubling from 300 ms) and never resends faster than the throttle', async () => {
    const { clock, client, server } = await setup();
    server.faults.dropAckRate = 1;
    client.select('c1', 1, 'love@1');
    for (let t = 0; t < 20_000 && client.stats().wireFrames < 5; t += 1) clock.advance(1);
    server.faults.dropAckRate = 0;
    await client.quiesce();
    const times = arrivals(server).map((r) => r.at);
    expect(times).toHaveLength(5);
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(KR1.frameOpThrottleMs - 2 * JITTER_MS);
    // 300 ms doubling: the fourth retry waits 2.4 s +/- 20% (plus latency jitter).
    expect(gaps[3]).toBeGreaterThanOrEqual(2400 * 0.8 - 2 * JITTER_MS);
  });

  /** Peer sets and removes the frame on message 1: empty again, at revision base + 2, owned by nobody. */
  function peerChurn(server: SpecServer, tag: string, base: number) {
    server.core.apply(peer, peerSelect(`${tag}-s`, 'fire@1', base), 0);
    server.core.apply(peer, peerRemove(`${tag}-r`, base + 1), 0);
  }

  /** Steps virtual time until `n` ops from this device have reached the server. */
  function untilArrivals(clock: ReturnType<typeof createFakeScheduler>, server: SpecServer, n: number) {
    for (let t = 0; t < 10_000 && arrivals(server).length < n; t += 1) clock.advance(1);
    expect(arrivals(server)).toHaveLength(n);
  }

  it('retries a CONFLICT once, with a new op id on the server revision, and wins on an empty frame', async () => {
    const { client, server } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    const got = arrivals(server);
    expect(got.map((r) => r.outcome)).toEqual(['CONFLICT', 'APPLIED']);
    expect(got[1]?.op.op_id).not.toBe(got[0]?.op.op_id);
    expect(got[1]?.op).toMatchObject({ type: 'FRAME_SELECT', frame_asset_id: 'love@1', base_revision: '2' });
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 3, status: 'confirmed' });
    expect(client.stats().outboxSize).toBe(0);
  });

  it("shows the owner's frame as failed on FORBIDDEN, without a retry", async () => {
    const { client, server, store } = await setup();
    server.core.apply(peer, peerSelect('peer-1', 'fire@1', 0), 0);
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['FORBIDDEN']);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'fire@1', revision: 1, status: 'failed' });
    expect(store.snapshot().ops.map((o) => o.status)).toEqual(['FAILED']);
    expect(store.snapshot().messages.get('c1:1')).toEqual({ frameId: 'fire@1', revision: 1 });
  });

  it('gives up after a second CONFLICT and shows the server frame as failed', async () => {
    const { clock, client, server } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    untilArrivals(clock, server, 1);
    peerChurn(server, 'p2', 2); // moves the revision again before the retry lands
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['CONFLICT', 'CONFLICT']);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: null, revision: 4, status: 'failed' });
  });

  it('fails the retry with FORBIDDEN when another member took the frame meanwhile', async () => {
    const { clock, client, server } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    untilArrivals(clock, server, 1);
    server.core.apply(peer, peerSelect('p2', 'fire@1', 2), 0);
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['CONFLICT', 'FORBIDDEN']);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'fire@1', revision: 3, status: 'failed' });

    // A later tap still goes out; it is refused again while the peer owns the frame.
    client.select('c1', 1, 'clap@1');
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['CONFLICT', 'FORBIDDEN', 'FORBIDDEN']);
    expect(client.stats().outboxSize).toBe(1);
  });

  it('rebases (never fails) a tap queued behind a conflicted op: it is the retry', async () => {
    const { client, server, store } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    client.select('c1', 1, 'clap@1');
    await client.quiesce();
    const got = arrivals(server);
    expect(got.map((r) => r.outcome)).toEqual(['CONFLICT', 'APPLIED']);
    expect(got[1]?.op).toMatchObject({ frame_asset_id: 'clap@1', base_revision: '2' });
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'clap@1', revision: 3, status: 'confirmed' });
    expect(store.snapshot().ops).toEqual([]);
  });

  it('keeps the conflict retry across a crash and sends it, not a third op', async () => {
    const { clock, client, server, store } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    untilArrivals(clock, server, 1);
    for (let t = 0; t < 1000 && store.snapshot().ops[0]?.op.base_revision !== '2'; t += 1) clock.advance(1);
    const [retry] = store.snapshot().ops;
    expect(retry).toMatchObject({ status: 'PENDING', retried: true, op: { base_revision: '2' } });
    client.crashAndRestart();
    await client.quiesce();
    const got = arrivals(server);
    expect(got.map((r) => r.outcome)).toEqual(['CONFLICT', 'APPLIED']);
    expect(got[1]?.op.op_id).toBe(retry?.op.op_id);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 3, status: 'confirmed' });
  });

  it('when writing the retry is refused, resends the original op and retries from its new CONFLICT', async () => {
    const { clock, client, server, store } = await setup();
    peerChurn(server, 'p1', 0);
    client.select('c1', 1, 'love@1');
    store.failWrites((k) => k === 'settleOp');
    untilArrivals(clock, server, 1);
    clock.advance(200); // the CONFLICT arrives; swapping in the retry is refused, the head stays
    expect(store.snapshot().ops.map((o) => [o.status, o.op.base_revision])).toEqual([['SENDING', '0']]);
    store.failWrites(() => false);
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['CONFLICT', 'CONFLICT', 'APPLIED']);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 3, status: 'confirmed' });
  });

  it('after a crash, a later tap queued beside a FAILED op drops it before sending', async () => {
    const { clock, client, server, store } = await setup();
    client.select('c1', 1, 'nope@1');
    client.select('c1', 1, 'love@1');
    store.failWrites((k) => k === 'putOp');
    clock.advance(200); // UNKNOWN_FRAME arrives: head FAILED, dropping it for the queued tap is refused
    store.failWrites(() => false);
    client.select('c1', 1, 'clap@1'); // replaces the queued tap, not the FAILED op
    expect(store.snapshot().ops.map((o) => o.status)).toEqual(['FAILED', 'PENDING']);
    client.crashAndRestart();
    await client.quiesce();
    const expected = { frameId: 'clap@1', revision: 1, status: 'confirmed' };
    expect(client.frameOf('c1', 1)).toEqual(expected);
    expect(client.stats().outboxSize).toBe(0);
    await client.reload();
    await client.quiesce();
    expect(client.frameOf('c1', 1)).toEqual(expected);
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['UNKNOWN_FRAME', 'APPLIED']);
  });

  it('marks an op FAILED on a non-conflict REJECT and keeps it failed across a crash', async () => {
    const { client, server, store } = await setup();
    client.select('c1', 1, 'nope@1');
    await client.quiesce();
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['UNKNOWN_FRAME']);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: null, revision: 0, status: 'failed' });
    expect(store.snapshot().ops.map((o) => o.status)).toEqual(['FAILED']);
    client.crashAndRestart();
    await client.quiesce();
    expect(arrivals(server)).toHaveLength(1);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: null, revision: 0, status: 'failed' });
  });

  it('coalesces and throttles 20 taps/s on one message to <= 2 ops per rolling second; the last tap wins', async () => {
    const { clock, client, server } = await setup();
    const taps = Array.from({ length: 20 }, (_, i) => CATALOG[i % CATALOG.length] as string);
    for (const frameId of taps) {
      client.select('c1', 1, frameId);
      clock.advance(50);
    }
    await client.quiesce();

    const got = arrivals(server);
    const times = got.map((r) => r.at);
    expect(maxInRollingWindow(times, 1000)).toBeLessThanOrEqual(KR1.spamMaxReqPerSec);
    for (let i = 1; i < times.length; i += 1) {
      expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(KR1.frameOpThrottleMs - 2 * JITTER_MS);
    }
    expect(got.every((r) => r.outcome === 'APPLIED' || r.outcome === 'NOOP')).toBe(true);
    const last = taps[taps.length - 1];
    expect(server.core.inspect().frames.get('c1:1')?.frameId).toBe(last);
    expect(client.frameOf('c1', 1)).toMatchObject({ frameId: last, status: 'confirmed' });
    expect(client.stats().outboxSize).toBe(0);
  });

  it('throttles per message: taps on 5 messages within 50 ms all reach the server within one round trip', async () => {
    const { clock, client, server } = await setup();
    const tappedAt = new Map<string, number>();
    for (let seq = 1; seq <= 5; seq += 1) {
      tappedAt.set(String(seq), clock.now());
      client.select('c1', seq, 'love@1');
      clock.advance(10);
    }
    clock.advance(2 * (ONE_WAY_MS + JITTER_MS));
    const got = arrivals(server);
    expect(got.map((r) => r.op.message_seq).sort()).toEqual(['1', '2', '3', '4', '5']);
    for (const r of got) expect(r.at - (tappedAt.get(r.op.message_seq) as number)).toBeLessThanOrEqual(2 * (ONE_WAY_MS + JITTER_MS));
    await client.quiesce();
    for (let seq = 1; seq <= 5; seq += 1) expect(client.frameOf('c1', seq)?.status).toBe('confirmed');
  });

  it('reload while SENDING resends the same op_id and payload; the server commits it once', async () => {
    const { client, server, store } = await setup();
    client.select('c1', 1, 'love@1');
    const stored = store.snapshot().ops;
    expect(stored.map((o) => o.status)).toEqual(['SENDING']);
    expect(arrivals(server)).toHaveLength(0);

    await client.reload();
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 0, status: 'pending' });
    await client.quiesce();

    const got = arrivals(server);
    expect(got).toHaveLength(2);
    for (const r of got) expect(r.op).toEqual(stored[0]?.op);
    expect(server.core.inspect().ops.get(stored[0]?.op.op_id as string)).toBe(1);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'love@1', revision: 1, status: 'confirmed' });
    expect(client.stats().outboxSize).toBe(0);
  });

  it('crash with a queued dependent: resends the head unchanged, then finalizes and sends the dependent', async () => {
    const { client, server, store } = await setup();
    client.select('c1', 1, 'love@1');
    client.select('c1', 1, 'fire@1');
    expect(store.snapshot().ops.map((o) => [o.status, o.dependsOn === null])).toEqual([
      ['SENDING', true],
      ['PENDING', false],
    ]);
    client.crashAndRestart();
    expect(client.frameOf('c1', 1)).toMatchObject({ frameId: 'fire@1', status: 'pending' });
    await client.quiesce();
    expect(arrivals(server).every((r) => r.outcome === 'APPLIED' || r.outcome === 'NOOP')).toBe(true);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: 'fire@1', revision: 2, status: 'confirmed' });
    expect(client.stats().outboxSize).toBe(0);
  });

  it('remove sends FRAME_REMOVE against the confirmed revision', async () => {
    const { client, server } = await setup();
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    client.remove('c1', 1);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: null, revision: 1, status: 'pending' });
    await client.quiesce();
    expect(arrivals(server).map((r) => [r.op.type, r.op.base_revision])).toEqual([
      ['FRAME_SELECT', '0'],
      ['FRAME_REMOVE', '1'],
    ]);
    expect(client.frameOf('c1', 1)).toEqual({ frameId: null, revision: 2, status: 'confirmed' });
  });

  it('uses device-scoped op ids that survive a restart without reuse', async () => {
    const { client, server } = await setup();
    client.select('c1', 1, 'love@1');
    await client.quiesce();
    client.crashAndRestart();
    client.select('c1', 2, 'love@1');
    await client.quiesce();
    const ids = arrivals(server).map((r) => r.op.op_id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id.startsWith(`${me.deviceId}:`)).toBe(true);
  });
});

describe('reference store', () => {
  const op = (opId: string, seq = 1): OutboxOp => ({
    op: peerSelect(opId, 'love@1', 0, seq),
    status: 'PENDING',
    attempts: 0,
    dependsOn: null,
  });
  const event = (seq: string, frameId: string | null, revision: number): ServerEvent => ({
    schema_version: 1,
    type: 'EVENT',
    conversation_id: 'c1',
    event_seq: seq,
    kind: frameId === null ? 'frame_removed' : 'frame_selected',
    message_seq: '1',
    actor_user_id: 'u2',
    actor_device_id: 'd2',
    op_id: `e${seq}`,
    frame_asset_id: frameId,
    frame_revision: String(revision),
    is_noop: false,
  });

  it('puts, swaps (replaces) and updates ops; snapshot returns copies', () => {
    const store = createReferenceStore();
    expect(store.putOp(op('a'))).toBe(true);
    expect(store.putOp(op('b'))).toBe(true);
    expect(store.putOp(op('c'), 'b')).toBe(true);
    expect(store.updateOp('a', { status: 'SENDING', attempts: 1 })).toBe(true);
    expect(store.updateOp('missing', { status: 'SENDING' })).toBe(false);
    const snap = store.snapshot();
    expect(snap.ops.map((o) => [o.op.op_id, o.status])).toEqual([
      ['a', 'SENDING'],
      ['c', 'PENDING'],
    ]);
    (snap.ops[0] as OutboxOp).status = 'FAILED';
    expect(store.snapshot().ops[0]?.status).toBe('SENDING');
  });

  it('settleOp merges message state without lowering the revision and deletes the op atomically', () => {
    const store = createReferenceStore();
    store.putOp(op('a'));
    store.putOp(op('b'));
    expect(store.settleOp('a', 'c1', 1, { frameId: 'fire@1', revision: 3 })).toBe(true);
    expect(store.settleOp('b', 'c1', 1, { frameId: 'love@1', revision: 2 })).toBe(true);
    const snap = store.snapshot();
    expect(snap.ops).toHaveLength(0);
    expect(snap.messages.get('c1:1')).toEqual({ frameId: 'fire@1', revision: 3 });
  });

  it('applyEvents commits message state, cursor and outbox removals together', () => {
    const store = createReferenceStore();
    store.putOp(op('a'));
    store.putOp(op('b'));
    expect(store.applyEvents('c1', [event('6', 'love@1', 1), event('7', null, 2)], 7, ['a'])).toBe(true);
    const snap = store.snapshot();
    expect(snap.messages.get('c1:1')).toEqual({ frameId: null, revision: 2 });
    expect(snap.cursors.get('c1')).toBe(7);
    expect(snap.ops.map((o) => o.op.op_id)).toEqual(['b']);
  });

  it('failWrites refuses matching writes without changing anything, until cleared', () => {
    const store = createReferenceStore();
    store.putOp(op('a'));
    const before = store.snapshot();
    store.failWrites(() => true);
    expect(store.putOp(op('b'), 'a')).toBe(false);
    expect(store.updateOp('a', { status: 'FAILED' })).toBe(false);
    expect(store.settleOp('a', 'c1', 1, { frameId: 'love@1', revision: 1 })).toBe(false);
    expect(store.applyEvents('c1', [event('6', 'love@1', 1)], 6, ['a'])).toBe(false);
    expect(store.snapshot()).toEqual(before);
    store.failWrites((k) => k === 'settleOp');
    expect(store.updateOp('a', { status: 'SENDING' })).toBe(true);
    store.failWrites(() => false);
    expect(store.settleOp('a', 'c1', 1, { frameId: 'love@1', revision: 1 })).toBe(true);
  });
});
