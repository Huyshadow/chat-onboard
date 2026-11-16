import { beforeEach, describe, expect, it } from 'vitest';
import { KR1, type AckFrame } from '../../helpers/reaction/contract';
import { addOp, clearOp } from '../../helpers/reaction/ops';
import { createSpecCore, type Actor, type SpecCore } from '../../helpers/reaction/spec-core';

const u1: Actor = { userId: 'u1', deviceId: 'd1' };
const u1b: Actor = { userId: 'u1', deviceId: 'd1b' };
const u2: Actor = { userId: 'u2', deviceId: 'd2' };
const outsider: Actor = { userId: 'u9', deviceId: 'd9' };

const ack = (r: ReturnType<SpecCore['apply']>): AckFrame => {
  if (r.reply.type !== 'ACK') throw new Error(`expected ACK, got ${JSON.stringify(r.reply)}`);
  return r.reply;
};

describe('createSpecCore (MR-1 rules)', () => {
  let core: SpecCore;

  beforeEach(() => {
    core = createSpecCore(['love@1', 'fire@1']);
    core.addMember('c1', 'u1');
    core.addMember('c1', 'u2');
    core.seedMessages('c1', 5);
  });

  it('seeds message_created events by the first member', () => {
    expect(core.highWater('c1')).toBe(5);
    expect(core.eventsAfter(u1, 'c1', 0, 5, 10).map((e) => [e.kind, e.message_seq, e.actor_user_id])).toEqual(
      [1, 2, 3, 4, 5].map((s) => ['message_created', String(s), 'u1']),
    );
  });

  it('adds taps per member and per react; ACK and event carry the absolute count and the message revision', () => {
    const first = core.apply(u1, addOp('a', 'love@1', 2), 0);
    expect(ack(first)).toMatchObject({ outcome: 'APPLIED', event_seq: '6', react_key: 'love', count: '2', revision: '1' });
    expect(first.event).toMatchObject({ kind: 'reaction_added', actor_user_id: 'u1', react_key: 'love', count: '2', revision: '1', is_noop: false });
    expect(ack(core.apply(u1, addOp('b', 'fire@1', 1), 0))).toMatchObject({ react_key: 'fire', count: '1', revision: '2' });
    expect(ack(core.apply(u2, addOp('c', 'love@1', 1), 0))).toMatchObject({ count: '1', revision: '3' });
    expect(ack(core.apply(u1, addOp('d', 'love@1', 5), 0))).toMatchObject({ count: '7', revision: '4' });
    expect(core.message(u2, 'c1', 1)).toEqual({
      rows: [
        { userId: 'u1', reactKey: 'love', count: 7 },
        { userId: 'u1', reactKey: 'fire', count: 1 },
        { userId: 'u2', reactKey: 'love', count: 1 },
      ],
      revision: 4,
    });
  });

  it('counts taps up to the cap; at the cap an add is a NOOP that keeps the revision but takes an event_seq', () => {
    core.apply(u1, addOp('a', 'love@1', KR1.tapCap - 3), 0);
    expect(ack(core.apply(u1, addOp('b', 'love@1', 5), 0))).toMatchObject({ outcome: 'APPLIED', count: String(KR1.tapCap), revision: '2', capped: true });
    const full = core.apply(u1, addOp('c', 'love@1', 1), 0);
    expect(ack(full)).toMatchObject({ outcome: 'NOOP', count: String(KR1.tapCap), revision: '2', capped: true });
    expect(full.event).toMatchObject({ event_seq: '8', is_noop: true });
    expect(core.inspect().usage.get('u1')?.get('love')).toBe(KR1.tapCap);
  });

  it('a clear removes all of the sender reacts and nobody else; nothing to clear is a NOOP', () => {
    core.apply(u1, addOp('a', 'love@1', 2), 0);
    core.apply(u1, addOp('b', 'fire@1', 1), 0);
    core.apply(u2, addOp('c', 'love@1', 1), 0);
    const cleared = core.apply(u1, clearOp('d'), 0);
    expect(ack(cleared)).toMatchObject({ outcome: 'APPLIED', react_key: null, count: '0', revision: '4' });
    expect(cleared.event).toMatchObject({ kind: 'reactions_cleared', actor_user_id: 'u1', revision: '4' });
    expect(core.message(u1, 'c1', 1)?.rows).toEqual([{ userId: 'u2', reactKey: 'love', count: 1 }]);
    expect(ack(core.apply(u1, clearOp('e'), 0))).toMatchObject({ outcome: 'NOOP', revision: '4' });
  });

  it('replays the first ACK for a resent op id, even after the counts moved on and after the sender left', () => {
    const first = ack(core.apply(u1, addOp('a', 'love@1', 2), 0));
    core.apply(u1, addOp('b', 'love@1', 3), 0);
    core.removeMember('c1', 'u1');
    const again = core.apply(u1, addOp('a', 'love@1', 2), 0);
    expect(again.reply).toEqual(first);
    expect(again.event).toBeUndefined();
    expect(core.inspect().ops.get('a')).toBe(1);
  });

  it('rejects ID_REUSE when the same op id carries another delta, react or kind; dedupe is per device', () => {
    core.apply(u1, addOp('a', 'love@1', 2), 0);
    expect(core.apply(u1, addOp('a', 'love@1', 3), 0).reply).toMatchObject({ type: 'REJECT', code: 'ID_REUSE' });
    expect(core.apply(u1, addOp('a', 'fire@1', 2), 0).reply).toMatchObject({ code: 'ID_REUSE' });
    expect(core.apply(u1, clearOp('a'), 0).reply).toMatchObject({ code: 'ID_REUSE' });
    expect(ack(core.apply(u1b, addOp('a', 'love@1', 2), 0))).toMatchObject({ count: '4' });
  });

  it('rejects non-members, unknown and recalled messages and unknown reacts, with no reaction data', () => {
    expect(core.apply(outsider, addOp('x', 'love@1'), 0).reply).toEqual({ schema_version: 1, type: 'REJECT', op_id: 'x', code: 'FORBIDDEN' });
    expect(core.apply(u1, addOp('y', 'love@1', 1, 9), 0).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(core.apply(u1, addOp('z', 'gone@1'), 0).reply).toMatchObject({ code: 'UNKNOWN_FRAME' });
    core.apply(u1, addOp('w', 'love@1', 1, 2), 0);
    core.recall('c1', 2);
    expect(core.message(u1, 'c1', 2)).toEqual({ rows: [], revision: 1 });
    expect(core.apply(u1, addOp('v', 'love@1', 1, 2), 0).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(core.apply(u1, clearOp('u', 2), 0).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });

  it('serves eventsAfter in order, bounded by through and limit, to members only', () => {
    core.apply(u1, addOp('a', 'love@1'), 0);
    expect(core.eventsAfter(u1, 'c1', 3, 6, 10).map((e) => e.event_seq)).toEqual(['4', '5', '6']);
    expect(core.eventsAfter(u1, 'c1', 0, 6, 2).map((e) => e.event_seq)).toEqual(['1', '2']);
    expect(core.eventsAfter(outsider, 'c1', 0, 6, 10)).toEqual([]);
  });

  it('logs every apply call in received with its outcome', () => {
    core.apply(u1, addOp('a', 'love@1'), 5);
    core.apply(outsider, addOp('b', 'love@1'), 6);
    expect(core.inspect().received.map((r) => [r.actor.deviceId, r.op.op_id, r.outcome, r.at])).toEqual([
      ['d1', 'a', 'APPLIED', 5],
      ['d9', 'b', 'FORBIDDEN', 6],
    ]);
  });
});
