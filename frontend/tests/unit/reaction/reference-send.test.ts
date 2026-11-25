import { describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { KR1, type ReactAddOp } from '../../helpers/reaction/contract';
import { addOp } from '../../helpers/reaction/ops';
import { createReferenceClient } from '../../helpers/reaction/reference-client';
import { createReferenceStore } from '../../helpers/reaction/reference-store';
import { reactKeyOfId, type Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer, type SpecServer } from '../../helpers/reaction/spec-server';
import { maxInRollingWindow } from '../../helpers/reaction/stats';

const CATALOG = ['love@1', 'fire@1', 'clap@1'];
const me: Actor = { userId: 'u1', deviceId: 'd1' };
const peer: Actor = { userId: 'u2', deviceId: 'd2' };
const reactKeyOf = (id: string) => (CATALOG.includes(id) ? reactKeyOfId(id) : null);

async function setup(seed = 1, convIds = ['c1']) {
  const clock = createFakeScheduler();
  const server = createSpecServer({ random: rng(seed), schedule: clock.schedule, now: clock.now, oneWayMs: 50, jitterMs: 25, catalog: CATALOG });
  server.core.addMember('c1', 'u1');
  server.core.addMember('c1', 'u2');
  server.core.seedMessages('c1', 10);
  const store = createReferenceStore();
  const client = createReferenceClient({ actor: me, server, store, clock, random: rng(seed + 1000), convIds, reactKeyOf });
  await client.ready();
  return { clock, server, store, client };
}

/** What reached the server from this test's device, in arrival order. */
const arrivals = (server: SpecServer, deviceId = me.deviceId) => server.core.inspect().received.filter((r) => r.actor.deviceId === deviceId);
const rows = (client: ReturnType<typeof createReferenceClient>, seq = 1) => client.reactsOf('c1', seq)?.rows;

describe('react engine send path', () => {
  it('shows a tap as pending at once, then the server count once answered', async () => {
    const { client } = await setup();
    client.tap('c1', 1, 'love@1');
    expect(client.reactsOf('c1', 1)).toMatchObject({ rows: [{ userId: 'u1', reactKey: 'love', count: 1 }], pending: true });
    await client.quiesce();
    expect(client.reactsOf('c1', 1)).toEqual({ rows: [{ userId: 'u1', reactKey: 'love', count: 1 }], revision: 1, pending: false, failed: false, unplayed: null });
    expect(client.stats().outboxSize).toBe(0);
  });

  it('sums taps made while an op is in flight into the next op; nothing is lost or doubled', async () => {
    const { client, server } = await setup();
    for (let i = 0; i < 5; i += 1) client.tap('c1', 1, 'love@1');
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: 5 }]);
    await client.quiesce();
    expect(arrivals(server).map((r) => (r.op as ReactAddOp).delta)).toEqual(['1', '4']);
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: 5 }]);
  });

  it('20 taps/s for 10 s: at most 2 requests in any second, every tap is counted', async () => {
    const { client, server, clock } = await setup();
    for (let i = 0; i < KR1.spamTapsPerSec * KR1.spamSeconds; i += 1) {
      client.tap('c1', 1, 'love@1');
      clock.advance(1000 / KR1.spamTapsPerSec);
    }
    await client.quiesce();
    expect(maxInRollingWindow(arrivals(server).map((r) => r.at), 1000)).toBeLessThanOrEqual(KR1.spamMaxReqPerSec);
    const taps = KR1.spamTapsPerSec * KR1.spamSeconds;
    expect(client.reactsOf('c1', 1)).toMatchObject({ rows: [{ userId: 'u1', reactKey: 'love', count: taps }], pending: false });
    expect(server.core.inspect().usage.get('u1')?.get('love')).toBe(taps);
  });

  it('no cap, but one op carries at most maxDelta taps: a longer run of taps goes out in several ops', async () => {
    const { client, server } = await setup();
    const taps = 2 * KR1.maxDelta + 1;
    for (let i = 0; i < taps; i += 1) client.tap('c1', 1, 'love@1');
    await client.quiesce();
    const deltas = arrivals(server).map((r) => Number((r.op as ReactAddOp).delta));
    expect(Math.max(...deltas)).toBeLessThanOrEqual(KR1.maxDelta);
    expect(deltas.reduce((a, b) => a + b, 0)).toBe(taps);
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: taps }]);
  });

  it('throttles per message: taps on 5 messages all reach the server within one round trip; ops on one message stay 600 ms apart', async () => {
    const { client, server } = await setup();
    for (let seq = 1; seq <= 5; seq += 1) client.tap('c1', seq, 'love@1');
    client.tap('c1', 1, 'clap@1');
    client.tap('c1', 1, 'love@1');
    await client.quiesce();
    const got = arrivals(server);
    const firsts = [1, 2, 3, 4, 5].map((seq) => got.find((r) => r.op.message_seq === String(seq))!.at);
    expect(Math.max(...firsts) - Math.min(...firsts)).toBeLessThan(2 * 75);
    const onOne = got.filter((r) => r.op.message_seq === '1').map((r) => r.at);
    expect(onOne).toHaveLength(3);
    for (let i = 1; i < onOne.length; i += 1) expect((onOne[i] as number) - (onOne[i - 1] as number)).toBeGreaterThanOrEqual(KR1.frameOpThrottleMs - 2 * 75);
    expect(rows(client, 1)).toEqual([
      { userId: 'u1', reactKey: 'clap', count: 1 },
      { userId: 'u1', reactKey: 'love', count: 2 },
    ]);
  });

  it('resends the same op id when ACKs are lost; the server counts the taps once', async () => {
    const { client, server, clock } = await setup();
    server.faults.dropAckRate = 1;
    client.tap('c1', 1, 'love@1');
    client.tap('c1', 1, 'love@1');
    clock.advance(3000);
    server.faults.dropAckRate = 0;
    await client.quiesce();
    const ids = arrivals(server).map((r) => r.op.op_id);
    expect(ids.length).toBeGreaterThan(2);
    expect(new Set(ids).size).toBe(2);
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: 2 }]);
  });

  it('a clear drops unsent taps, waits for the op in flight, and removes only my reacts', async () => {
    const { client, server } = await setup();
    server.inject(peer, addOp('p1', 'love@1'));
    await client.quiesce();
    client.tap('c1', 1, 'love@1'); // in flight at once
    client.tap('c1', 1, 'fire@1'); // queued, dropped by the clear
    client.clear('c1', 1);
    expect(rows(client)).toEqual([{ userId: 'u2', reactKey: 'love', count: 1 }]);
    await client.quiesce();
    expect(arrivals(server).map((r) => r.op.type)).toEqual(['REACT_ADD', 'REACT_CLEAR']);
    expect(rows(client)).toEqual([{ userId: 'u2', reactKey: 'love', count: 1 }]);
  });

  it('a tap after a clear is sent after it and stays', async () => {
    const { client } = await setup();
    client.tap('c1', 1, 'love@1');
    await client.quiesce();
    client.clear('c1', 1);
    client.tap('c1', 1, 'fire@1');
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'fire', count: 1 }]);
    await client.quiesce();
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'fire', count: 1 }]);
  });

  it('a refused op drops its taps and marks the message failed until the next tap there', async () => {
    const { client, server } = await setup();
    server.core.recall('c1', 3);
    client.tap('c1', 3, 'love@1');
    await client.quiesce();
    expect(client.reactsOf('c1', 3)).toMatchObject({ rows: [], pending: false, failed: true });
    expect(arrivals(server).map((r) => r.outcome)).toEqual(['UNKNOWN_MESSAGE']);
  });

  it('ignores a react id the catalogue does not know', async () => {
    const { client, server } = await setup();
    client.tap('c1', 1, 'nope@1');
    await client.quiesce();
    expect(arrivals(server)).toEqual([]);
  });

  it('reload loses unanswered taps (kept in memory for 19 Nov) but keeps confirmed counts', async () => {
    const { client, server } = await setup();
    client.tap('c1', 1, 'love@1');
    await client.quiesce();
    await client.setOnline(false);
    client.tap('c1', 1, 'love@1');
    await client.reload();
    expect(client.stats().outboxSize).toBe(0);
    await client.setOnline(true);
    await client.quiesce();
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: 1 }]);
    expect(arrivals(server)).toHaveLength(1);
  });

  it('taps made offline are sent once back online', async () => {
    const { client, server } = await setup();
    await client.setOnline(false);
    client.tap('c1', 1, 'love@1');
    client.tap('c1', 1, 'love@1');
    expect(arrivals(server)).toHaveLength(0);
    await client.setOnline(true);
    await client.quiesce();
    expect(arrivals(server).map((r) => (r.op as ReactAddOp).delta)).toEqual(['2']);
    expect(rows(client)).toEqual([{ userId: 'u1', reactKey: 'love', count: 2 }]);
  });

  it('uses device-scoped op ids that are never reused across restarts', async () => {
    const { client, server } = await setup();
    for (let round = 0; round < 3; round += 1) {
      client.tap('c1', 1, 'love@1');
      await client.quiesce();
      client.crashAndRestart();
    }
    const ids = arrivals(server).map((r) => r.op.op_id);
    expect(ids.every((id) => id.startsWith('d1:'))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
