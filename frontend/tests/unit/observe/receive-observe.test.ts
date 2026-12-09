import { describe, expect, it } from 'vitest';
import { createReceiveProbe, LIVE_RECEIVE_MAX_MS } from '../../../src/chat/application/observe/receive-observe';

function rig() {
  const rows: { event: string; [k: string]: unknown }[] = [];
  let now = 1_800_000_000_000;
  let fire: (() => void) | null = null;
  const probe = createReceiveProbe({
    observe: { emit: (event, fields) => rows.push({ event, ...fields }) },
    me: () => 'alice',
    now: () => now,
    setTimer: (fn) => { fire = fn; return () => undefined; },
  });
  return { probe, rows, fire: () => fire?.(), at: (n: number) => { now = n; }, now: () => now };
}
const msg = (serverId: number, sender: string, ts: number) => ({ convId: 3, serverId, message: { sender, ts, serverId } });

describe('ui.recv', () => {
  it('one row per message another member sent: msg_id and receive_ms, no body; my own echo is skipped', () => {
    const t = rig();
    t.probe.received([msg(10, 'bob', t.now() - 42), msg(11, 'alice', t.now() - 5), { convId: 3, serverId: 12 }]);
    expect(t.rows).toEqual([{ event: 'ui.recv', conv_id: 3, msg_id: 10, receive_ms: 42 }]);
  });

  it('a second later, one perf.sample with receive_p95 of the live ones; a catch-up message is marked and left out', () => {
    const t = rig();
    const n = t.now();
    t.probe.received([msg(1, 'bob', n - 10), msg(2, 'bob', n - 30), msg(3, 'bob', n - LIVE_RECEIVE_MAX_MS - 1)]);
    expect(t.rows.filter((r) => r.event === 'ui.recv').map((r) => r.catch_up)).toEqual([undefined, undefined, true]);
    t.fire();
    expect(t.rows.filter((r) => r.event === 'perf.sample')).toEqual([{ event: 'perf.sample', receive_p95: 30 }]);
  });

  it('nothing received, nothing emitted', () => {
    const t = rig();
    t.probe.received([]);
    t.fire();
    expect(t.rows).toEqual([]);
  });
});
