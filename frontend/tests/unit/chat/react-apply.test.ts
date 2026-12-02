import { describe, expect, it } from 'vitest';
import type { Update } from '../../../src/chat/application/inbound-queue';
import { reactSetsOf } from '../../../src/chat/application/react-apply';

// How a page's updates become the reaction sets the store replaces (F8). Since v10 only a message row carries a set (reactions are
// not in the pts log); the stores' own rules (newer rev, unknown message, count 0) are the contract cases C42-C47.

const heart = (userId: string, count: number) => ({ userId, reactKey: 'heart', count });
const message = (pts: number, serverId: number, extra: Partial<NonNullable<Update['message']>> = {}, convId = 1): Update => ({
  pts, ptsCount: 1, kind: 'message', convId, serverId,
  message: { convId, serverId, serverMsgId: `s${serverId}`, sender: 'alice', body: 'hi', ts: 1, ...extra },
});

describe('reactSetsOf', () => {
  it('a message update with reactions at a revision is a set; without reactions or at rev 0 it is none (F8)', () => {
    expect(reactSetsOf([message(1, 7, { reactionRev: 3, reactions: [heart('carol', 1)] })])).toEqual([{ convId: 1, serverId: 7, rev: 3, rows: [heart('carol', 1)] }]);
    expect(reactSetsOf([message(1, 7), message(2, 8, { reactionRev: 3 }), message(3, 9, { reactionRev: 0, reactions: [] })])).toEqual([]);
  });

  it('an empty set at a revision is a set (the last react was cleared)', () => {
    expect(reactSetsOf([message(1, 7, { reactionRev: 6, reactions: [] })])).toEqual([{ convId: 1, serverId: 7, rev: 6, rows: [] }]);
  });

  it('two updates of one message keep the newest rev, whichever comes first', () => {
    const older = message(1, 7, { reactionRev: 5, reactions: [heart('bob', 1)] });
    const newer = message(2, 7, { reactionRev: 6, reactions: [heart('bob', 2)] });
    expect(reactSetsOf([newer, older]).map((s) => [s.rev, s.rows])).toEqual([[6, [heart('bob', 2)]]]);
    expect(reactSetsOf([older, newer]).map((s) => [s.rev, s.rows])).toEqual([[6, [heart('bob', 2)]]]);
  });

  it('messages and chats are separate sets', () => {
    const sets = reactSetsOf([message(1, 3, { reactionRev: 1, reactions: [heart('a', 1)] }), message(2, 4, { reactionRev: 1, reactions: [heart('a', 1)] }), message(3, 3, { reactionRev: 1, reactions: [heart('a', 1)] }, 2)]);
    expect(sets.map((s) => [s.convId, s.serverId])).toEqual([[1, 3], [1, 4], [2, 3]]);
  });

  it('copies the rows: a later change to the update does not reach the set', () => {
    const u = message(1, 3, { reactionRev: 4, reactions: [heart('alice', 2)] });
    const [set] = reactSetsOf([u]);
    u.message!.reactions![0]!.count = 99;
    expect(set!.rows).toEqual([heart('alice', 2)]);
  });
});
