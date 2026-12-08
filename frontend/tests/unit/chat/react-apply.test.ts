import { describe, expect, it } from 'vitest';
import { ackSeqs, foldLogRows, type LogRow, type MsgReactRows } from '../../../src/chat/application/reactions/react-apply';
import { reactViewRows } from '../../../src/shared/domain/react-state';

// The receiver's rule: a message's counts are the sum of its log rows, applied in seq order. The stores run this same fold inside
// their transactions (contract cases in tests/contract/chat-persistence/reaction-storage.test.ts).

const at = (s: number) => new Date(Date.UTC(2026, 11, 3, 9, 0, s)).toISOString();
const add = (seq: number, user: string, key = 'heart', msg = 7): LogRow => ({ seq, msg, user, key, op: 'add', amount: 1, at: at(seq) });
const clear = (seq: number, user: string, amount: number, key = 'heart', msg = 7): LogRow => ({ seq, msg, user, key, op: 'clear', amount, at: at(seq) });
const total = (rows: MsgReactRows, key = 'heart') => rows.find((r) => r.userId === '' && r.reactKey === key)?.count ?? 0;
const named = (rows: MsgReactRows) => rows.filter((r) => r.userId !== '').map((r) => [r.userId, r.reactKey, r.count]);

describe('foldLogRows', () => {
  it('an add on somebody else\'s message is +1 on the aggregate only', () => {
    const out = foldLogRows([], 0, [add(1, 'carol')], 'bob', false);
    expect(out.rows).toEqual([{ userId: '', reactKey: 'heart', count: 1, reactedAt: null }]);
    expect(out.rev).toBe(1);
    expect(out.up).toEqual(['heart']);
  });

  it('an add by me is the aggregate and my own row, and does not play (my tap draws itself)', () => {
    const out = foldLogRows([], 0, [add(1, 'bob'), add(2, 'bob')], 'bob', false);
    expect(total(out.rows)).toBe(2);
    expect(named(out.rows)).toEqual([['bob', 'heart', 2]]);
    expect(out.up).toEqual([]);
  });

  it('on my own message another member gets a who row with reacted_at = the row\'s time (the last add)', () => {
    const out = foldLogRows([], 0, [add(3, 'carol'), add(5, 'carol'), add(4, 'dave', 'haha')], 'bob', true);
    expect(out.rows.filter((r) => r.userId !== '')).toEqual([
      { userId: 'carol', reactKey: 'heart', count: 2, reactedAt: Date.parse(at(5)) },
      { userId: 'dave', reactKey: 'haha', count: 1, reactedAt: Date.parse(at(4)) },
    ]);
    expect(reactViewRows(out.rows)).toEqual([
      { userId: 'carol', reactKey: 'heart', count: 2 },
      { userId: 'dave', reactKey: 'haha', count: 1 },
    ]);
  });

  it('a clear of amount 3 removes the user\'s three taps: aggregate and rows go when they reach 0', () => {
    const first = foldLogRows([], 0, [add(1, 'bob'), add(2, 'bob'), add(3, 'bob'), add(4, 'carol')], 'bob', false);
    expect(total(first.rows)).toBe(4);
    const out = foldLogRows(first.rows, first.rev, [clear(5, 'bob', 3)], 'bob', false);
    expect(total(out.rows)).toBe(1);
    expect(named(out.rows)).toEqual([]);
    const all = foldLogRows(out.rows, out.rev, [clear(6, 'carol', 1)], 'bob', false);
    expect(all.rows).toEqual([]);
    expect(all.up).toEqual([]);
  });

  it('a clear of another member on my message takes their who row down', () => {
    const first = foldLogRows([], 0, [add(1, 'carol'), add(2, 'carol')], 'bob', true);
    const out = foldLogRows(first.rows, first.rev, [clear(3, 'carol', 2)], 'bob', true);
    expect(out.rows).toEqual([]);
  });

  it('rows with seq <= rev are skipped, and a page applied twice changes nothing', () => {
    const rows = [add(10, 'carol'), add(11, 'carol')];
    const once = foldLogRows([], 0, rows, 'bob', false);
    const twice = foldLogRows(once.rows, once.rev, rows, 'bob', false);
    expect(twice.rows).toEqual(once.rows);
    expect(twice.rev).toBe(11);
    expect(twice.up).toEqual([]);
    const behind = foldLogRows([], 50, [add(49, 'carol'), add(50, 'carol'), add(51, 'carol')], 'bob', false);
    expect(total(behind.rows)).toBe(1);
    expect(behind.rev).toBe(51);
  });

  it('folding across pages equals one fold, whatever the page cut', () => {
    const all = [add(1, 'carol'), add(2, 'bob'), add(3, 'carol', 'haha'), clear(4, 'carol', 1), add(5, 'dave'), add(6, 'bob'), clear(7, 'bob', 1), add(8, 'carol')];
    for (const mineMsg of [false, true]) {
      const whole = foldLogRows([], 0, all, 'bob', mineMsg);
      for (let cut = 1; cut < all.length; cut++) {
        const a = foldLogRows([], 0, all.slice(0, cut), 'bob', mineMsg);
        const b = foldLogRows(a.rows, a.rev, all.slice(cut), 'bob', mineMsg);
        expect(b.rows, `cut ${cut}`).toEqual(whole.rows);
        expect(b.rev).toBe(whole.rev);
      }
    }
  });

  it('a clear below 0 clamps to 0 and counts a mismatch', () => {
    const first = foldLogRows([], 0, [add(1, 'carol')], 'bob', false);
    const out = foldLogRows(first.rows, first.rev, [clear(2, 'carol', 3)], 'bob', false);
    expect(total(out.rows)).toBe(0);
    expect(out.rows).toEqual([]);
    expect(out.mismatches).toBe(1);
    expect(foldLogRows([], 0, [clear(1, 'bob', 2)], 'bob', false).mismatches).toBe(1);
    expect(foldLogRows(first.rows, first.rev, [clear(2, 'carol', 1)], 'bob', false).mismatches).toBe(0);
  });

  it('a clear that is partly missing in my own row clamps it too (the aggregate cannot stay below my taps)', () => {
    const first = foldLogRows([], 0, [add(1, 'bob'), add(2, 'carol')], 'bob', false);
    const out = foldLogRows(first.rows, first.rev, [clear(3, 'bob', 5)], 'bob', false);
    expect(total(out.rows)).toBe(0);
    expect(named(out.rows)).toEqual([]);
    expect(out.mismatches).toBe(1);
  });

  it('only the emojis that others raised are up; a clear and my own add are not', () => {
    const out = foldLogRows([], 0, [add(1, 'carol', 'heart'), add(2, 'bob', 'haha'), add(3, 'carol', 'wow'), clear(4, 'carol', 1, 'wow')], 'bob', false);
    expect(out.up).toEqual(['heart']);
  });
});

describe('an ACK does not move reaction_rev', () => {
  it('reads each op\'s seq and changes no stored state; a later fold of row 98 applies even though the ACK said 100', () => {
    const held = foldLogRows([], 0, [add(40, 'carol')], 'bob', false);
    const ack = { conv: 1, ids: ['r1'], status: 'OK' as const, seqs: [{ clientReactId: 'r1', seq: 100 }] };
    expect(ackSeqs(ack)).toEqual(new Map([['r1', 100]]));
    // Nothing about the ACK is folded: the message is where the pulled rows left it.
    expect(held.rev).toBe(40);
    const later = foldLogRows(held.rows, held.rev, [add(98, 'bob')], 'bob', false);
    expect(later.rev).toBe(98);
    expect(total(later.rows)).toBe(2);
    expect(named(later.rows)).toEqual([['bob', 'heart', 1]]);
  });
});
