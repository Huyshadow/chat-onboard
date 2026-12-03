import { describe, expect, it } from 'vitest';
import { createPendingReacts, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/pending-reacts';
import { createReactLane, REACT_FLUSH_MS, type ReactLaneDeps } from '../../../src/renderer/features/chat/application/react-lane';
import type { ReactObserver } from '../../../src/shared/observe/event';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The lane's observability gaps (protocol v11): the ACK's server stage (ack_enqueued_ms), one latency row per acked op, the transport and
// offline story (ws.connect / ws.disconnect / offline.enter / offline.exit / resend / replay) and react.refused. The v11 ACK carries seqs and
// no counts, so there is no counts hash or match to compare; the lane has no store write of its own, so it has no error row either.

const START = 1_800_000_000_000;
const MONO0 = 5_000; // performance.now() is not 0 at the first tap
const memoryStorage = (): PendingReactsStorage => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
type Seen = { event: string; [k: string]: unknown };

function rig(extra: Partial<ReactLaneDeps> = {}) {
  const clock = createFakeScheduler();
  const events: Seen[] = [];
  const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
  let n = 0;
  let accept = true;
  const paints: (() => void)[] = [];
  const lane = createReactLane({
    pending: createPendingReacts(memoryStorage(), 'k'),
    now: () => START + clock.now(),
    mono: () => MONO0 + clock.now(),
    random: () => 0.5,
    setTimer: clock.schedule,
    transmit: () => accept,
    mine: () => new Set(),
    pull: async () => undefined,
    overlayChanged: () => undefined,
    newId: () => `r${++n}`,
    observe: recorder,
    ...extra,
  });
  return { lane, clock, events, refuse: () => { accept = false; }, accept: () => { accept = true; }, paints, paint: () => { for (const p of paints.splice(0)) p(); } };
}
const add = (serverId: number, emoji = '👍') => ({ conv: 1, serverId, op: 'add' as const, emoji });
const find = (events: Seen[], name: string) => events.filter((e) => e.event === name);
const ok = (ids: string[], seq = 4) => ({ conv: 1, ids, status: 'OK' as const, seqs: ids.map((id, i) => ({ clientReactId: id, seq: seq + i })) });

describe('react.acked carries the server stage', () => {
  it('ack_enqueued_ms rides along when the server sent it', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck({ ...ok(['r1']), ack_enqueued_ms: START + 77 });
    expect(find(t.events, 'react.acked')[0]).toMatchObject({ ack_enqueued_ms: START + 77 });
  });

  it('a server that sends none leaves it out (never null)', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck(ok(['r1']));
    const e = find(t.events, 'react.acked')[0]!;
    expect(e.ack_enqueued_ms).toBeUndefined();
  });
});

describe('react.latency: one row per acked op', () => {
  it('stamps tap, enqueue, sent, ack, the optimistic paint and the ACK paint (performance.now ms)', async () => {
    const paints: (() => void)[] = [];
    const t = rig({ afterPaint: (cb) => { paints.push(cb); } });
    t.lane.tap(add(100)); // t_tap = MONO0
    t.lane.overlay(1, 100); // the page reads the overlay for its render
    t.clock.advance(8);
    for (const p of paints.splice(0)) p(); // the next paint: t_paint_optimistic = MONO0 + 8
    t.clock.advance(REACT_FLUSH_MS - 8); // flush at 500: enqueue and sent
    t.clock.advance(40);
    await t.lane.onAck(ok(['r1'])); // ack at 540
    t.clock.advance(20);
    t.lane.observed(1, 100, 4); // the page read rev 4 at 560
    t.clock.advance(10);
    for (const p of paints.splice(0)) p(); // painted at 570
    expect(find(t.events, 'react.latency')).toEqual([{
      event: 'react.latency', conv_id: 1, op_id: 'r1', msg_id: 100,
      t_tap: MONO0, t_enqueue: MONO0 + 500, t_sent: MONO0 + 500, t_ack: MONO0 + 540, t_paint_optimistic: MONO0 + 8, t_paint_ack: MONO0 + 570,
    }]);
  });

  it('a field the lane does not know is left out, not zero: no paint hook, no paint times', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck(ok(['r1']));
    t.lane.observed(1, 100, 4);
    const row = find(t.events, 'react.latency')[0]!;
    expect(row).toMatchObject({ op_id: 'r1', t_tap: MONO0, t_ack: MONO0 + REACT_FLUSH_MS });
    expect(Object.keys(row).filter((k) => row[k] === undefined || k.startsWith('t_paint'))).toEqual([]);
  });

  it('an op the ACK gives no seq (nothing to wait for) has its row at once, without an ACK paint', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck({ conv: 1, ids: ['r1'], status: 'OK', seqs: [] });
    const rows = find(t.events, 'react.latency');
    expect(rows).toHaveLength(1);
    expect('t_paint_ack' in rows[0]!).toBe(false);
  });

  it('an ACKed op nobody read back still gets its row when the overlay hold ends', async () => {
    const t = rig({ afterPaint: () => undefined });
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck(ok(['r1']));
    expect(find(t.events, 'react.latency')).toHaveLength(0);
    t.clock.advance(5_001);
    expect(find(t.events, 'react.latency')).toHaveLength(1);
    expect('t_paint_ack' in find(t.events, 'react.latency')[0]!).toBe(false);
  });

  it('one row per op, once: a second read of the same rev adds nothing', async () => {
    const t = rig({ afterPaint: (cb) => cb() });
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck(ok(['r1']));
    t.lane.observed(1, 100, 4);
    t.lane.observed(1, 100, 4);
    t.clock.advance(10_000);
    expect(find(t.events, 'react.latency')).toHaveLength(1);
  });

  it('an op merged away before it was sent has no row (it never had an ACK)', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(30);
    t.lane.tap({ conv: 1, serverId: 100, op: 'clear' });
    t.clock.advance(REACT_FLUSH_MS);
    expect(find(t.events, 'react.latency')).toEqual([]);
  });

  it('a rejected op is acked: it gets a row too', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck({ ...ok(['r1']), rejected: [{ client_react_id: 'r1', code: 'unknown_message' }] });
    expect(find(t.events, 'react.latency')).toHaveLength(1);
  });
});

describe('transport and offline', () => {
  it('a drop is ws.disconnect {reason} and offline.enter {queued_ops}; the way back is ws.connect, offline.exit {duration, queued_ops}, replay', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS); // r1 in flight
    t.lane.tap(add(101)); // r2 queued
    t.lane.onDisconnect('offline');
    expect(find(t.events, 'ws.disconnect')).toEqual([{ event: 'ws.disconnect', reason: 'offline' }]);
    expect(find(t.events, 'offline.enter')).toEqual([{ event: 'offline.enter', queued_ops: 2 }]);
    t.clock.advance(7_000);
    t.lane.tap(add(102)); // a tap while offline queues too
    await t.lane.onReconnect();
    expect(find(t.events, 'ws.connect')).toEqual([{ event: 'ws.connect', reason: 'reconnect' }]);
    expect(find(t.events, 'offline.exit')).toEqual([{ event: 'offline.exit', duration: 7_000, queued_ops: 3 }]);
    // the in-flight batch (1 op) goes out again; the 2 queued taps wait behind it (one batch in flight per chat)
    expect(find(t.events, 'replay')).toEqual([{ event: 'replay', n_ops: 1, outcome: 'sent' }]);
  });

  it('offline.enter is once per outage, however many drops are reported', () => {
    const t = rig();
    t.lane.onDisconnect('offline');
    t.lane.onDisconnect('offline');
    expect(find(t.events, 'offline.enter')).toHaveLength(1);
  });

  it('a first start is ws.connect app_start, and without a drop first there is no offline.exit', async () => {
    const t = rig();
    t.lane.tap(add(100));
    await t.lane.onAppStart();
    expect(find(t.events, 'ws.connect')).toEqual([{ event: 'ws.connect', reason: 'app_start' }]);
    expect(find(t.events, 'offline.exit')).toEqual([]);
  });

  it('a socket that refuses the replay: replay outcome refused', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.lane.onDisconnect('offline');
    t.refuse();
    await t.lane.onReconnect();
    expect(find(t.events, 'replay')).toEqual([{ event: 'replay', n_ops: 1, outcome: 'refused' }]);
  });

  it('nothing to flush: no replay row', async () => {
    const t = rig();
    t.lane.onDisconnect('offline');
    await t.lane.onReconnect();
    expect(find(t.events, 'replay')).toEqual([]);
  });

  it('every retry is a resend {op_id, attempt, backoff_ms}: the ACK timeout, then a RATE_LIMITED answer with the server\'s wait', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    t.clock.advance(5_000); // no ACK: backoff 1 s (random 0.5 = no jitter)
    expect(find(t.events, 'resend')).toEqual([{ event: 'resend', conv_id: 1, op_id: 'r1', attempt: 2, backoff_ms: 1_000 }]);
    t.clock.advance(1_000);
    await t.lane.onAck({ conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 1_500 });
    expect(find(t.events, 'resend')[1]).toEqual({ event: 'resend', conv_id: 1, op_id: 'r1', attempt: 3, backoff_ms: 1_500 });
  });

  it('a transmit the socket refused is a resend too (attempt 1: the first send never went)', () => {
    const t = rig();
    t.refuse();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    expect(find(t.events, 'resend')).toEqual([{ event: 'resend', conv_id: 1, op_id: 'r1', attempt: 1, backoff_ms: 1_000 }]);
  });
});

describe('react.refused', () => {
  it('a RATE_LIMITED ACK: the ops, the reason, the wait the server asked and how many ops the chat has queued', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.tap(add(100)); // queued behind the in-flight batch
    await t.lane.onAck({ conv: 1, ids: ['r1', 'r2'], status: 'RATE_LIMITED', retry_after_ms: 1_500 });
    expect(find(t.events, 'react.refused')).toEqual([{ event: 'react.refused', conv_id: 1, op_ids: ['r1', 'r2'], reason: 'RATE_LIMITED', retry_after_ms: 1_500, q: 3 }]);
  });

  it('an OK ACK refuses nothing', async () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    await t.lane.onAck(ok(['r1']));
    expect(find(t.events, 'react.refused')).toEqual([]);
  });
});
