import { describe, expect, it } from 'vitest';
import { applyReactRead, diffReactions, type MsgReactState, type ReactRow } from '../../../src/chat/application/react-receiver';

// Spec §6.6 receiver table, G13: the C-states are derived by diffing the stored reaction set with the new one, per
// reactor. These are the edges the pure diff owns; the Page's (notify, seen, play once) are in react-attention.test.ts.

const row = (userId: string, reactKey: string, count = 1): ReactRow => ({ userId, reactKey, count });
const state = (over: Partial<MsgReactState> = {}): MsgReactState => ({ mine: true, reactionRev: 0, seenRev: 0, otherRev: 0, playedRev: 0, ...over });

describe('receiver diff (G13)', () => {
  it('C0→C1→C2 someone else reacts: unread, badge +1, no animation', () => {
    const r = diffReactions('me', state(), [], [row('bob', 'heart')], 1);
    expect(r.effect).toEqual({ unread: true, badgeDelta: 1, animate: false });
    expect(r.next).toEqual(state({ reactionRev: 1, otherRev: 1 }));
    expect(r.added).toEqual([row('bob', 'heart')]);
    expect(r.removed).toEqual([]);
  });

  it('C2–C5 more taps: count only, badge unchanged, still one unread', () => {
    let s = state();
    let set: ReactRow[] = [];
    let badge = 0;
    for (let rev = 1; rev <= 10; rev++) {
      const after = [row('bob', 'heart', rev)];
      const r = diffReactions('me', s, set, after, rev);
      badge += r.effect.badgeDelta;
      s = r.next; set = after;
      expect(r.effect.animate).toBe(false);
    }
    expect(badge).toBe(1); // ten taps: +1, not +10
    expect(s).toEqual(state({ reactionRev: 10, otherRev: 10 }));
  });

  it('C2–C5 a second member reacting while unread: still one unread, badge unchanged', () => {
    const s = state({ reactionRev: 1, otherRev: 1 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [row('bob', 'heart'), row('cat', 'like')], 2);
    expect(r.effect).toEqual({ unread: true, badgeDelta: 0, animate: false });
    expect(r.next.otherRev).toBe(2);
  });

  it('C6 new reaction after READ → C2, badge +1', () => {
    const s = state({ reactionRev: 3, otherRev: 3, seenRev: 3, playedRev: 3 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [row('bob', 'heart', 2)], 4);
    expect(r.effect).toEqual({ unread: true, badgeDelta: 1, animate: false });
    expect(r.next).toEqual(state({ reactionRev: 4, otherRev: 4, seenRev: 3, playedRev: 3 }));
  });

  it('C2–C5 reaction removed → REACTION REMOVED, badge −1', () => {
    const s = state({ reactionRev: 1, otherRev: 1 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [], 2);
    expect(r.effect).toEqual({ unread: false, badgeDelta: -1, animate: false });
    expect(r.removed).toEqual(['bob']);
    expect(r.added).toEqual([]);
    // Nothing is left to see: a later reaction is unread again (C6 → C2 shape).
    const again = diffReactions('me', r.next, [], [row('cat', 'like')], 3);
    expect(again.effect).toEqual({ unread: true, badgeDelta: 1, animate: false });
  });

  it('C2–C5 one of two reactors removed: the other one is still unread (R7)', () => {
    const s = state({ reactionRev: 2, otherRev: 2 });
    const r = diffReactions('me', s, [row('bob', 'heart'), row('cat', 'like')], [row('cat', 'like')], 3);
    expect(r.effect).toEqual({ unread: true, badgeDelta: 0, animate: false });
    expect(r.removed).toEqual(['bob']);
  });

  it('removal after READ: nothing was unread, badge unchanged', () => {
    const s = state({ reactionRev: 2, otherRev: 2, seenRev: 2 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [], 3);
    expect(r.effect).toEqual({ unread: false, badgeDelta: 0, animate: false });
  });

  it('reactor = me → OWN REACTION: no unread, no badge, stays read', () => {
    const s = state({ reactionRev: 2, otherRev: 2, seenRev: 2 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [row('bob', 'heart'), row('me', 'like')], 3);
    expect(r.effect).toEqual({ unread: false, badgeDelta: 0, animate: false });
    expect(r.next).toEqual(state({ reactionRev: 3, otherRev: 2, seenRev: 2 }));
    expect(r.added).toEqual([]);
  });

  it('reactor = me while others are unread: the unread is not touched', () => {
    const s = state({ reactionRev: 1, otherRev: 1 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [row('bob', 'heart'), row('me', 'like')], 2);
    expect(r.effect).toEqual({ unread: true, badgeDelta: 0, animate: false });
    expect(r.next.otherRev).toBe(1);
  });

  it('my message only: a reaction on somebody else\'s message is never unread', () => {
    const s = state({ mine: false });
    const r = diffReactions('me', s, [], [row('bob', 'heart')], 1);
    expect(r.effect).toEqual({ unread: false, badgeDelta: 0, animate: false });
    expect(r.next).toEqual(state({ mine: false, reactionRev: 1 }));
  });

  it('an update that is not newer than the stored set changes nothing', () => {
    const s = state({ reactionRev: 5, otherRev: 5, seenRev: 5 });
    const r = diffReactions('me', s, [row('bob', 'heart')], [row('bob', 'heart', 2)], 5);
    expect(r.next).toEqual(s);
    expect(r.effect).toEqual({ unread: false, badgeDelta: 0, animate: false });
    expect(r.added).toEqual([]);
  });
});

describe('react_read from another device (applyReactRead)', () => {
  it('C2 read on another device → C6, badge −1, no animation', () => {
    const s = state({ reactionRev: 4, otherRev: 4 });
    const r = applyReactRead(s, 4);
    expect(r.badgeDelta).toBe(-1);
    expect(r.next).toEqual(state({ reactionRev: 4, otherRev: 4, seenRev: 4 }));
  });

  it('react_read older than seenRev → no change', () => {
    const s = state({ reactionRev: 6, otherRev: 6, seenRev: 6 });
    expect(applyReactRead(s, 3)).toEqual({ next: s, badgeDelta: 0 });
    expect(applyReactRead(s, 6)).toEqual({ next: s, badgeDelta: 0 });
  });

  it('a read of an older rev leaves a newer reaction unread', () => {
    const s = state({ reactionRev: 5, otherRev: 5, seenRev: 0 });
    const r = applyReactRead(s, 3);
    expect(r.next.seenRev).toBe(3);
    expect(r.badgeDelta).toBe(0);
  });

  it('nothing was unread (my own reaction only): seenRev still moves, badge unchanged', () => {
    const s = state({ reactionRev: 2 });
    expect(applyReactRead(s, 2)).toEqual({ next: state({ reactionRev: 2, seenRev: 2 }), badgeDelta: 0 });
  });
});
