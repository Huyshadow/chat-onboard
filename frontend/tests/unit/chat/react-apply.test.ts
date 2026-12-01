import { describe, expect, it } from 'vitest';
import type { Update } from '../../../src/chat/application/inbound-queue';
import { reactSetsOf, reactsSavedOf, type ReactOp } from '../../../src/chat/application/react-apply';

// v1/4 (spec §6.5, §8.8, F8): how a page's updates become the reaction sets the store replaces, and what is reported
// after the commit. The stores' own rules (newer rev, unknown message, count 0) are the contract cases C42-C47.

const heart = (userId: string, count: number) => ({ userId, reactKey: 'heart', count });
const op = (clientReactId: string, rev: number): ReactOp => ({ user: 'bob', device: 'pc', clientReactId, reactKey: 'heart', op: 'add', rev });
const react = (pts: number, serverId: number, rev: number, rows: ReturnType<typeof heart>[], o?: ReactOp, convId = 1): Update => ({
  pts, ptsCount: 1, kind: 'react', convId, serverId, react: { serverId, rev, rows, ...(o && { op: o }) },
});
const message = (pts: number, serverId: number, extra: Partial<NonNullable<Update['message']>> = {}): Update => ({
  pts, ptsCount: 1, kind: 'message', convId: 1, serverId,
  message: { convId: 1, serverId, serverMsgId: `s${serverId}`, sender: 'alice', body: 'hi', ts: 1, ...extra },
});

describe('reactSetsOf', () => {
  it('a react update is the message\'s whole set at its rev', () => {
    expect(reactSetsOf([react(5, 3, 4, [heart('alice', 2), heart('bob', 1)])])).toEqual([{ convId: 1, serverId: 3, rev: 4, rows: [heart('alice', 2), heart('bob', 1)] }]);
  });

  it('an empty set is a set (the last react was cleared)', () => {
    expect(reactSetsOf([react(5, 3, 6, [])])).toEqual([{ convId: 1, serverId: 3, rev: 6, rows: [] }]);
  });

  it('two updates of one message keep the newest rev, whichever comes first', () => {
    expect(reactSetsOf([react(5, 3, 6, [heart('bob', 2)]), react(6, 3, 5, [heart('bob', 1)])]).map((s) => [s.rev, s.rows])).toEqual([[6, [heart('bob', 2)]]]);
    expect(reactSetsOf([react(5, 3, 5, [heart('bob', 1)]), react(6, 3, 6, [heart('bob', 2)])]).map((s) => [s.rev, s.rows])).toEqual([[6, [heart('bob', 2)]]]);
  });

  it('messages and chats are separate sets', () => {
    const sets = reactSetsOf([react(5, 3, 1, [heart('a', 1)]), react(6, 4, 1, [heart('a', 1)]), react(7, 3, 1, [heart('a', 1)], undefined, 2)]);
    expect(sets.map((s) => [s.convId, s.serverId])).toEqual([[1, 3], [1, 4], [2, 3]]);
  });

  it('a message update with reactions at a revision is a set; without reactions or at rev 0 it is none (F8)', () => {
    expect(reactSetsOf([message(1, 7, { reactionRev: 3, reactions: [heart('carol', 1)] })])).toEqual([{ convId: 1, serverId: 7, rev: 3, rows: [heart('carol', 1)] }]);
    expect(reactSetsOf([message(1, 7), message(2, 8, { reactionRev: 3 }), message(3, 9, { reactionRev: 0, reactions: [] })])).toEqual([]);
  });

  it('a message row and a react update of one message: the newer rev wins', () => {
    expect(reactSetsOf([message(1, 7, { reactionRev: 3, reactions: [heart('carol', 1)] }), react(2, 7, 4, [heart('carol', 2)])]).map((s) => s.rev)).toEqual([4]);
    expect(reactSetsOf([react(1, 7, 4, [heart('carol', 2)]), message(2, 7, { reactionRev: 3, reactions: [heart('carol', 1)] })]).map((s) => s.rev)).toEqual([4]);
  });

  it('copies the rows: a later change to the update does not reach the set', () => {
    const u = react(5, 3, 4, [heart('alice', 2)]);
    const [set] = reactSetsOf([u]);
    u.react!.rows[0]!.count = 99;
    expect(set!.rows).toEqual([heart('alice', 2)]);
  });
});

describe('reactsSavedOf', () => {
  it('reports each stored set with the taps of its message in rev order', () => {
    const updates = [react(5, 3, 9, [heart('bob', 2)], op('r2', 9)), react(4, 3, 8, [heart('bob', 1)], op('r1', 8)), react(6, 4, 2, [heart('bob', 1)], op('r3', 2))];
    expect(reactsSavedOf(updates, [{ convId: 1, serverId: 3, rev: 9 }, { convId: 1, serverId: 4, rev: 2 }])).toEqual([
      { convId: 1, serverId: 3, rev: 9, ops: [op('r1', 8), op('r2', 9)] },
      { convId: 1, serverId: 4, rev: 2, ops: [op('r3', 2)] },
    ]);
  });

  it('reports a set without a tap (a message update, or an update whose react_ops row is gone) with no ops', () => {
    expect(reactsSavedOf([message(1, 7, { reactionRev: 3, reactions: [heart('carol', 1)] }), react(2, 8, 5, [heart('carol', 1)])], [
      { convId: 1, serverId: 7, rev: 3 }, { convId: 1, serverId: 8, rev: 5 },
    ])).toEqual([{ convId: 1, serverId: 7, rev: 3, ops: [] }, { convId: 1, serverId: 8, rev: 5, ops: [] }]);
  });

  it('does not report a set the store skipped, and does not mix another chat\'s taps in', () => {
    const updates = [react(5, 3, 9, [heart('bob', 2)], op('r2', 9)), react(6, 3, 4, [heart('bob', 2)], op('rx', 4), 2)];
    expect(reactsSavedOf(updates, [{ convId: 1, serverId: 3, rev: 9 }])).toEqual([{ convId: 1, serverId: 3, rev: 9, ops: [op('r2', 9)] }]);
    expect(reactsSavedOf(updates, [])).toEqual([]);
  });
});
