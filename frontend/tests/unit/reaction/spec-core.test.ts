import { beforeEach, describe, expect, it } from 'vitest';
import type { FrameRemoveOp, FrameSelectOp } from '../../helpers/reaction/contract';
import { createSpecCore, type Actor, type SpecCore } from '../../helpers/reaction/spec-core';

const u1: Actor = { userId: 'u1', deviceId: 'd1' };
const u2: Actor = { userId: 'u2', deviceId: 'd2' };
const outsider: Actor = { userId: 'u9', deviceId: 'd9' };

function select(opId: string, frame: string, base: string, seq = '1'): FrameSelectOp {
  return {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: seq,
    frame_asset_id: frame,
    base_revision: base,
  };
}

function remove(opId: string, base: string, seq = '1'): FrameRemoveOp {
  return {
    schema_version: 1,
    type: 'FRAME_REMOVE',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: seq,
    base_revision: base,
  };
}

describe('createSpecCore', () => {
  let core: SpecCore;

  beforeEach(() => {
    core = createSpecCore(['love@1', 'fire@1']);
    core.addMember('c1', 'u1');
    core.addMember('c1', 'u2');
    core.seedMessages('c1', 5);
  });

  it('reports membership per conversation', () => {
    expect(core.isMember(u1, 'c1')).toBe(true);
    expect(core.isMember(outsider, 'c1')).toBe(false);
    expect(core.isMember(u1, 'nope')).toBe(false);
  });

  it('applies a first select', () => {
    const { reply, event } = core.apply(u1, select('o1', 'love@1', '0'), 100);
    expect(reply).toEqual({
      schema_version: 1,
      type: 'ACK',
      op_id: 'o1',
      outcome: 'APPLIED',
      conversation_id: 'c1',
      message_seq: '1',
      event_seq: '6',
      frame_asset_id: 'love@1',
      frame_revision: '1',
    });
    expect(event).toMatchObject({
      schema_version: 1,
      type: 'EVENT',
      kind: 'frame_selected',
      event_seq: '6',
      actor_user_id: 'u1',
      actor_device_id: 'd1',
      op_id: 'o1',
      frame_asset_id: 'love@1',
      frame_revision: '1',
      is_noop: false,
    });
    expect(core.highWater('c1')).toBe(6);
    expect(core.message(u1, 'c1', 1)).toEqual({ frame_asset_id: 'love@1', frame_revision: 1 });
  });

  it('seeds message_created events by the first member', () => {
    const seeded = core.inspect().events;
    expect(seeded).toHaveLength(5);
    expect(seeded[0]).toMatchObject({
      kind: 'message_created',
      event_seq: '1',
      message_seq: '1',
      actor_user_id: 'u1',
      op_id: 'seed-c1-1',
      frame_asset_id: null,
      frame_revision: '0',
      is_noop: false,
    });
    expect(seeded[4]).toMatchObject({ event_seq: '5', message_seq: '5', op_id: 'seed-c1-5' });
  });

  it('replays the identical ACK for a duplicate op without a new event or usage', () => {
    const first = core.apply(u1, select('o1', 'love@1', '0'), 1);
    const again = core.apply(u1, select('o1', 'love@1', '0'), 2);
    expect(again.reply).toEqual(first.reply);
    expect(again.event).toBeUndefined();
    expect(core.inspect().events).toHaveLength(6);
    expect(core.inspect().usage.get('u1')?.get('love')).toBe(1);
    expect(core.inspect().ops.get('o1')).toBe(1);
  });

  it('rejects ID_REUSE when the same op id carries different content', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    const { reply } = core.apply(u1, select('o1', 'fire@1', '0'), 2);
    expect(reply).toMatchObject({ type: 'REJECT', code: 'ID_REUSE', op_id: 'o1', schema_version: 1 });
    expect(core.inspect().events).toHaveLength(6);
  });

  it('scopes dedup to user, device and kind', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    const other = core.apply(u2, select('o1', 'fire@1', '0', '2'), 2);
    expect(other.reply).toMatchObject({ type: 'ACK', outcome: 'APPLIED', frame_asset_id: 'fire@1' });
    const kind = core.apply(u1, remove('o1', '1'), 3);
    expect(kind.reply).toMatchObject({ type: 'ACK', outcome: 'APPLIED', frame_asset_id: null });
  });

  it('rejects a stale base_revision with CONFLICT and the current frame', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    const { reply, event } = core.apply(u1, select('o2', 'fire@1', '0'), 2);
    expect(reply).toEqual({
      schema_version: 1,
      type: 'REJECT',
      op_id: 'o2',
      code: 'CONFLICT',
      current: { frame_asset_id: 'love@1', frame_revision: '1' },
    });
    expect(event).toBeUndefined();
    expect(core.inspect().events).toHaveLength(6);
  });

  it('turns selecting the already-selected frame into a NOOP event', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    const { reply, event } = core.apply(u1, select('o2', 'love@1', '1'), 2);
    expect(reply).toMatchObject({ type: 'ACK', outcome: 'NOOP', event_seq: '7', frame_revision: '1' });
    expect(event).toMatchObject({ event_seq: '7', is_noop: true, frame_revision: '1', kind: 'frame_selected' });
    expect(core.inspect().usage.get('u1')?.get('love')).toBe(1);
    expect(core.inspect().ops.get('o2')).toBe(1);
  });

  it('handles remove: NOOP when empty, applied with a frame, NOOP again', () => {
    const empty = core.apply(u1, remove('r0', '0'), 1);
    expect(empty.reply).toMatchObject({ type: 'ACK', outcome: 'NOOP', frame_revision: '0', frame_asset_id: null });
    expect(empty.event).toMatchObject({ kind: 'frame_removed', is_noop: true });

    core.apply(u1, select('o1', 'love@1', '0'), 2);
    const removed = core.apply(u1, remove('r1', '1'), 3);
    expect(removed.reply).toMatchObject({ outcome: 'APPLIED', frame_revision: '2', frame_asset_id: null });
    expect(removed.event).toMatchObject({ kind: 'frame_removed', is_noop: false, frame_asset_id: null });

    const second = core.apply(u1, remove('r2', '2'), 4);
    expect(second.reply).toMatchObject({ outcome: 'NOOP', frame_revision: '2' });
    expect(core.message(u1, 'c1', 1)).toEqual({ frame_asset_id: null, frame_revision: 2 });
  });

  it('replays the original ACK for an applied op that is now stale', () => {
    const first = core.apply(u1, select('o1', 'love@1', '0'), 1);
    core.apply(u1, select('o2', 'fire@1', '1'), 2);
    const replay = core.apply(u1, select('o1', 'love@1', '0'), 3);
    expect(replay.reply).toEqual(first.reply);
  });

  it('replays the original ACK for an op that was a NOOP', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    const noop = core.apply(u1, select('o2', 'love@1', '1'), 2);
    const replay = core.apply(u1, select('o2', 'love@1', '1'), 3);
    expect(replay.reply).toEqual(noop.reply);
    expect(core.inspect().events).toHaveLength(7);
  });

  it('serves eventsAfter in ascending order bounded by through and limit', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    expect(core.eventsAfter(u1, 'c1', 2, 6, 3).map((e) => Number(e.event_seq))).toEqual([3, 4, 5]);
    expect(core.eventsAfter(u1, 'c1', 2, 4, 3).map((e) => Number(e.event_seq))).toEqual([3, 4]);
    expect(core.eventsAfter(u1, 'c1', 4, 6, 10).map((e) => Number(e.event_seq))).toEqual([5, 6]);
    expect(core.eventsAfter(outsider, 'c1', 0, 6, 10)).toEqual([]);
  });

  it('rejects non-members, unknown messages and unknown frames', () => {
    expect(core.apply(outsider, select('x1', 'love@1', '0'), 1).reply).toMatchObject({ code: 'FORBIDDEN' });
    expect(core.apply(u1, select('x2', 'love@1', '0', '99'), 2).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(core.apply(u1, remove('x3', '0', '0'), 3).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(core.apply(u1, select('x4', 'nope@1', '0'), 4).reply).toMatchObject({ code: 'UNKNOWN_FRAME' });
    expect(core.inspect().events).toHaveLength(5);
    expect(core.message(outsider, 'c1', 1)).toBeNull();
    expect(core.message(u1, 'c1', 99)).toBeNull();
  });

  it('counts usage only for committed non-noop selects by frame key', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 1);
    core.apply(u1, select('o2', 'love@1', '1'), 2);
    core.apply(u1, remove('o3', '1'), 3);
    core.apply(u1, select('o4', 'love@1', '2'), 4);
    core.apply(u1, select('o5', 'fire@1', '3', '2'), 5); // stale base: CONFLICT, not counted
    core.apply(u1, select('o6', 'fire@1', '0', '2'), 6);
    core.apply(u2, select('o7', 'love@1', '0', '3'), 7);
    const usage = core.inspect().usage;
    expect(usage.get('u1')?.get('love')).toBe(2);
    expect(usage.get('u1')?.get('fire')).toBe(1);
    expect(usage.get('u2')?.get('love')).toBe(1);
  });

  it('logs every apply call in received with its outcome', () => {
    core.apply(u1, select('o1', 'love@1', '0'), 10);
    core.apply(u1, select('o1', 'love@1', '0'), 11);
    core.apply(u1, select('o1', 'fire@1', '0'), 12);
    core.apply(u1, select('o2', 'fire@1', '0'), 13);
    core.apply(u1, select('o3', 'love@1', '1'), 14);
    core.apply(outsider, select('o4', 'love@1', '0'), 15);
    const received = core.inspect().received;
    expect(received.map((r) => r.outcome)).toEqual(['APPLIED', 'APPLIED', 'ID_REUSE', 'CONFLICT', 'NOOP', 'FORBIDDEN']);
    expect(received.map((r) => r.at)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(received[0]).toMatchObject({ actor: u1, op: { op_id: 'o1' } });
  });

  describe('owner rule', () => {
    it('lets the owner replace and remove their own frame', () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      expect(core.apply(u1, select('o2', 'fire@1', '1'), 2).reply).toMatchObject({ outcome: 'APPLIED', frame_revision: '2' });
      expect(core.apply(u1, remove('o3', '2'), 3).reply).toMatchObject({ outcome: 'APPLIED', frame_asset_id: null });
      expect(core.inspect().owners.get('c1:1')).toBeUndefined();
    });

    it("refuses another member's select or remove with FORBIDDEN and the owner's frame", () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      const current = { frame_asset_id: 'love@1', frame_revision: '1' };
      expect(core.apply(u2, select('o2', 'fire@1', '1'), 2).reply).toEqual({
        schema_version: 1,
        type: 'REJECT',
        op_id: 'o2',
        code: 'FORBIDDEN',
        current,
      });
      expect(core.apply(u2, remove('o3', '1'), 3).reply).toMatchObject({ code: 'FORBIDDEN', current });
      expect(core.inspect().events).toHaveLength(6);
      expect(core.inspect().owners.get('c1:1')).toBe('u1');
    });

    it('checks the owner before the revision: a stale non-owner op is FORBIDDEN, not CONFLICT', () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      expect(core.apply(u2, select('o2', 'fire@1', '0'), 2).reply).toMatchObject({ code: 'FORBIDDEN' });
    });

    it('reopens the frame to any member once the owner removes it', () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      core.apply(u1, remove('o2', '1'), 2);
      expect(core.apply(u2, select('o3', 'fire@1', '2'), 3).reply).toMatchObject({ outcome: 'APPLIED', frame_revision: '3' });
      expect(core.inspect().owners.get('c1:1')).toBe('u2');
    });

    it('answers CONFLICT on an empty frame with a stale revision, and the retry on the new revision applies', () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      core.apply(u1, remove('o2', '1'), 2);
      expect(core.apply(u2, select('o3', 'fire@1', '1'), 3).reply).toMatchObject({
        code: 'CONFLICT',
        current: { frame_asset_id: null, frame_revision: '2' },
      });
      expect(core.apply(u2, select('o4', 'fire@1', '2'), 4).reply).toMatchObject({ outcome: 'APPLIED' });
    });

    it('still replays the ACK of a duplicate op after its sender lost the frame', () => {
      const first = core.apply(u1, select('o1', 'love@1', '0'), 1);
      core.apply(u1, remove('o2', '1'), 2);
      core.apply(u2, select('o3', 'fire@1', '2'), 3);
      expect(core.apply(u1, select('o1', 'love@1', '0'), 4).reply).toEqual(first.reply);
    });

    it('opens the frame to any member when the owner has left', () => {
      core.addMember('c1', 'u3');
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      core.removeMember('c1', 'u1');
      expect(core.apply(u1, remove('o2', '1'), 2).reply).toMatchObject({ code: 'FORBIDDEN' });
      const u3: Actor = { userId: 'u3', deviceId: 'd3' };
      expect(core.apply(u3, select('o3', 'fire@1', '1'), 3).reply).toMatchObject({ outcome: 'APPLIED' });
      expect(core.inspect().owners.get('c1:1')).toBe('u3');
    });

    it('clears the frame and its owner on recall and refuses frame ops on the recalled message', () => {
      core.apply(u1, select('o1', 'love@1', '0'), 1);
      core.recall('c1', 1);
      expect(core.message(u1, 'c1', 1)).toEqual({ frame_asset_id: null, frame_revision: 1 });
      expect(core.inspect().owners.get('c1:1')).toBeUndefined();
      expect(core.apply(u2, select('o2', 'fire@1', '1'), 2).reply).toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    });
  });

  it('exposes frames keyed conv:seq', () => {
    core.apply(u1, select('o1', 'love@1', '0', '2'), 1);
    expect(core.inspect().frames.get('c1:2')).toEqual({ frameId: 'love@1', revision: 1 });
  });
});
