import { describe, expect, it } from 'vitest';
import { createPendingReacts, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import { createReactLane, REACT_FLUSH_MS } from '../../../src/renderer/features/chat/application/reactions/react-lane';
import { noopObserver, type ReactObserver } from '../../../src/shared/observe/event';
import { createLogger } from '../../../src/platform/logger';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The sender lane's action events: tap, coalesced, sent, acked. Everything is keyed by client_react_id (op_id) and, once the server
// commits, by (msg, rev).

const START = 1_800_000_000_000;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const memoryStorage = (): PendingReactsStorage => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

function rig(observe?: ReactObserver) {
  const clock = createFakeScheduler();
  const events: { event: string; [k: string]: unknown }[] = [];
  const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
  let n = 0;
  let accept = true;
  const sent: string[][] = [];
  const lane = createReactLane({
    device: 'd1',
    pending: createPendingReacts(memoryStorage(), 'k'),
    now: () => START + clock.now(),
    random: () => 0.5,
    setTimer: clock.schedule,
    transmit: (_conv, ops) => { sent.push(ops.map((o) => o.client_react_id)); return accept; },
    mine: () => new Set(),
    pull: async () => undefined,
    overlayChanged: () => undefined,
    newId: () => `r${++n}`,
    observe: observe ?? recorder,
  });
  return { lane, clock, events, sent, refuse: () => { accept = false; } };
}
const add = (serverId: number, emoji = '👍') => ({ conv: 1, serverId, op: 'add' as const, emoji });
const names = (events: { event: string }[]) => events.map((e) => e.event);

describe('lane events', () => {
  it('three taps in one flush window: 3 tap, 2 coalesced (into the first), 1 sent with n_ops 3; the ACK names the same ops and their seqs', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(50);
    t.lane.tap(add(100));
    t.lane.tap(add(100));
    expect(names(t.events)).toEqual(['react.tap', 'react.tap', 'react.coalesced', 'react.tap', 'react.coalesced']);
    expect(t.events[0]).toMatchObject({ op_id: 'r1', msg_id: 100, emoji_id: '👍', action: 'add', conv_id: 1, queue_depth: 1 });
    expect(t.events[1]).toMatchObject({ op_id: 'r2', queue_depth: 2 });
    expect(t.events[2]).toMatchObject({ op_id: 'r2', merged_into_op: 'r1', flush_ms: REACT_FLUSH_MS });
    expect(t.events[4]).toMatchObject({ op_id: 'r3', merged_into_op: 'r1' });
    t.clock.advance(REACT_FLUSH_MS);
    const sent = t.events.filter((e) => e.event === 'react.sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op_ids: ['r1', 'r2', 'r3'], n_ops: 3, attempt: 1, conv_id: 1 });
    expect(typeof sent[0]!.batch_id).toBe('string');
    t.lane.onAck({ conv: 1, ids: ['r1', 'r2', 'r3'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 4 }, { clientReactId: 'r2', seq: 5 }, { clientReactId: 'r3', seq: 6 }], server_ts: 1_800_000_000_123 });
    const acked = t.events.find((e) => e.event === 'react.acked')!;
    // `seqs` is each op's log seq; `revs` keeps the (msg, seq) pairs under the name the OKR ledger joins on.
    expect(acked).toMatchObject({ op_ids: ['r1', 'r2', 'r3'], status: 'OK', seqs: [['r1', 4], ['r2', 5], ['r3', 6]], revs: [[100, 4], [100, 5], [100, 6]], server_ts: 1_800_000_000_123, conv_id: 1 });
  });

  it('an op the merge drops before the flush is a react.merged_away, so the ledger does not count it lost', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(30);
    t.lane.tap({ conv: 1, serverId: 100, op: 'clear' });
    t.clock.advance(REACT_FLUSH_MS);
    // +👍 then clear: the + is folded into the clear (react-merge-ops), so only r2 leaves.
    expect(t.events.filter((e) => e.event === 'react.sent')[0]).toMatchObject({ op_ids: ['r2'] });
    expect(t.events.filter((e) => e.event === 'react.merged_away')).toEqual([{ event: 'react.merged_away', conv_id: 1, op_id: 'r1' }]);
  });

  it('a tap after the batch left is its own head, not coalesced', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.tap(add(100));
    expect(names(t.events).filter((n) => n === 'react.coalesced')).toEqual([]);
  });

  it('a resend of the same batch is a sent with the next attempt and the same batch_id', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.onAck({ conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 1000 });
    t.clock.advance(1000);
    const sent = t.events.filter((e) => e.event === 'react.sent');
    expect(sent.map((e) => e.attempt)).toEqual([1, 2]);
    expect(sent[1]!.batch_id).toBe(sent[0]!.batch_id);
    expect(t.events.find((e) => e.event === 'react.acked')).toMatchObject({ status: 'RATE_LIMITED', retry_after_ms: 1000 });
  });

  it('a batch the socket did not take is not reported as sent', () => {
    const t = rig();
    t.refuse();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    expect(names(t.events)).not.toContain('react.sent');
  });

  it('a tap on a message with no server_id yet has msg_id null', () => {
    const t = rig();
    t.lane.tap({ conv: 1, serverId: null, clientMsgId: 'c1', op: 'add', emoji: '👍' });
    expect(t.events[0]).toMatchObject({ event: 'react.tap', msg_id: null });
  });

  it('never carries message text: events name ids, the emoji key and counts only', () => {
    const t = rig();
    t.lane.tap(add(100));
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.onAck({ conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 1 }] });
    for (const e of t.events) expect(Object.keys(e)).not.toContain('body');
  });
});

describe('observation off', () => {
  it('with noopObserver (and with none) the logger gets no react. line', async () => {
    for (const observe of [noopObserver, undefined]) {
      const lines: string[] = [];
      const log = createLogger([(l) => lines.push(l)]);
      const clock = createFakeScheduler();
      let n = 0;
      const lane = createReactLane({
        device: 'd1',
        pending: createPendingReacts(memoryStorage(), 'k'), now: () => START + clock.now(), random: () => 0.5, setTimer: clock.schedule,
        transmit: () => { log.info('chat.transmit'); return true; }, mine: () => new Set(),
        pull: async () => undefined, overlayChanged: () => undefined, newId: () => `r${++n}`,
        ...(observe && { observe }),
      });
      lane.tap(add(100));
      lane.tap(add(100));
      clock.advance(REACT_FLUSH_MS);
      lane.onAck({ conv: 1, ids: ['r1', 'r2'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 1 }, { clientReactId: 'r2', seq: 2 }] });
      await flush();
      expect(lines.some((l) => l.includes('react.'))).toBe(false);
    }
  });
});
