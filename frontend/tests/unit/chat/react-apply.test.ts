import { describe, expect, it } from 'vitest';
import { ackSeqs, foldLogRows, type LogRow, type MsgReactRows } from '../../../src/chat/application/reactions/react-apply';
import { reactViewRows } from '../../../src/shared/domain/react-state';

// The receiver's rule: a message's counts are the sum of its log rows, applied in seq order. The stores run this same fold inside
// their transactions (contract cases in tests/contract/chat-persistence/reaction-storage.test.ts).

const at = (s: number) => new Date(Date.UTC(2026, 11, 3, 9, 0, s)).toISOString();
const add = (seq: number, user: string, key = 'heart', msg = 7): LogRow => ({ seq, msg, user, key, op: 'add', amount: 1, at: at(seq) });
/** My add from this device: the server names its clientReactId only to the device that sent it. */
const here = (row: LogRow): LogRow => ({ ...row, clientReactId: `r${row.seq}` });
const clear = (seq: number, user: string, amount: number, key = 'heart', msg = 7): LogRow => ({ seq, msg, user, key, op: 'clear', amount, at: at(seq) });
const total = (rows: MsgReactRows, key = 'heart') => rows.find((r) => r.userId === '' && r.reactKey === key)?.count ?? 0;
const named = (rows: MsgReactRows) => rows.filter((r) => r.userId !== '').map((r) => [r.userId, r.reactKey, r.count]);

describe('foldLogRows', () => {
  it('an add by another member is +1 on the aggregate and on their who row, on any message', () => {
    const out = foldLogRows([], 0, [add(1, 'carol')], 'bob');
    expect(out.rows).toEqual([{ userId: '', reactKey: 'heart', count: 1, reactedAt: null }, { userId: 'carol', reactKey: 'heart', count: 1, reactedAt: Date.parse(at(1)) }]);
    expect(out.rev).toBe(1);
    expect(out.up).toEqual(['heart']);
  });

  it('an add by me from this device is the aggregate and my own row, and does not play (my tap drew itself)', () => {
    const out = foldLogRows([], 0, [here(add(1, 'bob')), here(add(2, 'bob'))], 'bob');
    expect(total(out.rows)).toBe(2);
    expect(named(out.rows)).toEqual([['bob', 'heart', 2]]);
    expect(out.up).toEqual([]);
  });

  it('an add by me from my other device plays here (no clientReactId: another device sent it)', () => {
    const out = foldLogRows([], 0, [add(1, 'bob', 'wow'), here(add(2, 'bob', 'haha'))], 'bob');
    expect(named(out.rows)).toEqual([['bob', 'haha', 1], ['bob', 'wow', 1]]);
    expect(out.up).toEqual(['wow']);
  });

  it('another member gets a who row with reacted_at = the row\'s time (the last add)', () => {
    const out = foldLogRows([], 0, [add(3, 'carol'), add(5, 'carol'), add(4, 'dave', 'haha')], 'bob');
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
    const first = foldLogRows([], 0, [add(1, 'bob'), add(2, 'bob'), add(3, 'bob'), add(4, 'carol')], 'bob');
    expect(total(first.rows)).toBe(4);
    const out = foldLogRows(first.rows, first.rev, [clear(5, 'bob', 3)], 'bob');
    expect(total(out.rows)).toBe(1);
    expect(named(out.rows)).toEqual([['carol', 'heart', 1]]);
    const all = foldLogRows(out.rows, out.rev, [clear(6, 'carol', 1)], 'bob');
    expect(all.rows).toEqual([]);
    expect(all.up).toEqual([]);
  });

  it('a clear of another member takes their who row down', () => {
    const first = foldLogRows([], 0, [add(1, 'carol'), add(2, 'carol')], 'bob');
    const out = foldLogRows(first.rows, first.rev, [clear(3, 'carol', 2)], 'bob');
    expect(out.rows).toEqual([]);
  });

  it('rows with seq <= rev are skipped, and a page applied twice changes nothing', () => {
    const rows = [add(10, 'carol'), add(11, 'carol')];
    const once = foldLogRows([], 0, rows, 'bob');
    const twice = foldLogRows(once.rows, once.rev, rows, 'bob');
    expect(twice.rows).toEqual(once.rows);
    expect(twice.rev).toBe(11);
    expect(twice.up).toEqual([]);
    const behind = foldLogRows([], 50, [add(49, 'carol'), add(50, 'carol'), add(51, 'carol')], 'bob');
    expect(total(behind.rows)).toBe(1);
    expect(behind.rev).toBe(51);
  });

  it('folding across pages equals one fold, whatever the page cut', () => {
    const all = [add(1, 'carol'), add(2, 'bob'), add(3, 'carol', 'haha'), clear(4, 'carol', 1), add(5, 'dave'), add(6, 'bob'), clear(7, 'bob', 1), add(8, 'carol')];
    const whole = foldLogRows([], 0, all, 'bob');
    for (let cut = 1; cut < all.length; cut++) {
      const a = foldLogRows([], 0, all.slice(0, cut), 'bob');
      const b = foldLogRows(a.rows, a.rev, all.slice(cut), 'bob');
      expect(b.rows, `cut ${cut}`).toEqual(whole.rows);
      expect(b.rev).toBe(whole.rev);
    }
  });

  it('a clear below 0 clamps to 0 and counts a mismatch', () => {
    const first = foldLogRows([], 0, [add(1, 'carol')], 'bob');
    const out = foldLogRows(first.rows, first.rev, [clear(2, 'carol', 3)], 'bob');
    expect(total(out.rows)).toBe(0);
    expect(out.rows).toEqual([]);
    expect(out.mismatches).toBe(1);
    expect(foldLogRows([], 0, [clear(1, 'bob', 2)], 'bob').mismatches).toBe(1);
    expect(foldLogRows(first.rows, first.rev, [clear(2, 'carol', 1)], 'bob').mismatches).toBe(0);
  });

  it('a clear that asks for more than my own row holds takes only my taps: another member\'s tap stays', () => {
    const first = foldLogRows([], 0, [add(1, 'bob'), add(2, 'carol')], 'bob');
    const out = foldLogRows(first.rows, first.rev, [clear(3, 'bob', 5)], 'bob');
    expect(total(out.rows)).toBe(1);
    expect(named(out.rows)).toEqual([['carol', 'heart', 1]]);
    expect(out.mismatches).toBe(1);
  });

  it('someone else\'s message (author given): the author\'s own taps and mine from my other device play; other members\' do not', () => {
    // bob reads; alice wrote the message.
    const rows = [add(1, 'carol', 'heart'), add(2, 'alice', 'wow'), add(3, 'bob', 'haha'), here(add(4, 'bob', 'sad'))];
    expect(foldLogRows([], 0, rows, 'bob', 'alice').up).toEqual(['haha', 'wow']);
    // My own message: every tap made elsewhere, as before.
    expect(foldLogRows([], 0, rows, 'bob', 'bob').up).toEqual(['haha', 'heart', 'wow']);
  });

  it('only the emojis raised on another device are up; a clear and my add from this device are not', () => {
    const out = foldLogRows([], 0, [add(1, 'carol', 'heart'), here(add(2, 'bob', 'haha')), add(3, 'carol', 'wow'), clear(4, 'carol', 1, 'wow')], 'bob');
    expect(out.up).toEqual(['heart']);
  });
});

describe('an ACK does not move reaction_rev', () => {
  it('reads each op\'s seq and changes no stored state; a later fold of row 98 applies even though the ACK said 100', () => {
    const held = foldLogRows([], 0, [add(40, 'carol')], 'bob');
    const ack = { conv: 1, ids: ['r1'], status: 'OK' as const, seqs: [{ clientReactId: 'r1', seq: 100 }] };
    expect(ackSeqs(ack)).toEqual(new Map([['r1', 100]]));
    // Nothing about the ACK is folded: the message is where the pulled rows left it.
    expect(held.rev).toBe(40);
    const later = foldLogRows(held.rows, held.rev, [add(98, 'bob')], 'bob');
    expect(later.rev).toBe(98);
    expect(total(later.rows)).toBe(2);
    expect(named(later.rows)).toEqual([['bob', 'heart', 1], ['carol', 'heart', 1]]);
  });
});
