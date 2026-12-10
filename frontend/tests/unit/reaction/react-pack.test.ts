import { describe, expect, it } from 'vitest';
import { foldLogRows, newestWho, packReactRows, unpackReactRows, type StoredReactRow } from '@shared/domain/react-state';
import type { LogRow } from '@shared/domain/chat-domain';

// One stored row per reacted message: every member's taps in one map (totals and mine worked out on read), packed from the folded rows and back.
const row = (userId: string, reactKey: string, count: number, reactedAt: number | null = null): StoredReactRow => ({ userId, reactKey, count, reactedAt });

describe('packed react rows', () => {
  it('packs every member\'s taps into reacts with their times, and unpacks to the same rows (totals = the sum)', () => {
    const rows = [row('', 'haha', 3), row('', 'heart', 2), row('ann', 'heart', 2, 500), row('bob', 'haha', 1), row('cat', 'haha', 2, 700)];
    const packed = packReactRows(rows);
    expect(packed).toEqual({ reacts: { ann: { heart: 2 }, bob: { haha: 1 }, cat: { haha: 2 } }, reactedAt: { ann: { heart: 500 }, cat: { haha: 700 } } });
    expect(unpackReactRows(packed!)).toEqual(rows);
  });

  it('keeps taps it cannot name under user \'\' so the totals survive', () => {
    const rows = [row('', 'heart', 5), row('bob', 'heart', 1)];
    const packed = packReactRows(rows);
    expect(packed).toEqual({ reacts: { '': { heart: 4 }, bob: { heart: 1 } }, reactedAt: null });
    expect(unpackReactRows(packed!)).toEqual(rows);
  });

  it('leaves reactedAt null with no timed entry, and packs no reactions as null', () => {
    expect(packReactRows([row('', 'heart', 1), row('ann', 'heart', 1)])).toEqual({ reacts: { ann: { heart: 1 } }, reactedAt: null });
    expect(packReactRows([])).toBeNull();
  });

  it('stores keys like __proto__ as plain data', () => {
    const rows = [row('', '__proto__', 1), row('__proto__', '__proto__', 1, 5)];
    const packed = packReactRows(rows)!;
    expect(JSON.parse(JSON.stringify(packed))).toEqual(packed);
    expect(unpackReactRows(JSON.parse(JSON.stringify(packed)))).toEqual(rows);
  });

  it('newestWho picks the latest timed entry by someone else', () => {
    const packed = packReactRows([row('', 'heart', 5), row('ann', 'heart', 2, 500), row('bob', 'heart', 1, 900), row('cat', 'heart', 1, 700), row('dan', 'heart', 1)]);
    expect(newestWho(packed, 'bob')).toEqual({ at: 700, by: 'cat', emoji: 'heart' });
    expect(newestWho(packReactRows([row('', 'heart', 1)]), 'bob')).toBeNull();
    expect(newestWho(null, 'bob')).toBeNull();
  });

  it('a clear past the member\'s own taps takes the unnamed rest, never another member\'s, so a stored row reads back the same', () => {
    const at = '2026-12-10T10:00:00Z';
    const add = (seq: number, user: string): LogRow => ({ seq, msg: 1, user, key: 'heart', op: 'add', amount: 1, at });
    const clear = (seq: number, user: string, amount: number): LogRow => ({ seq, msg: 1, user, key: 'heart', op: 'clear', amount, at });
    // Two unnamed taps (kept from before v14), one by ann and one by carol.
    const start = [row('', 'heart', 4), row('ann', 'heart', 1, 1), row('carol', 'heart', 1, 1)];
    const out = foldLogRows(start, 1, [clear(2, 'ann', 2)], 'bob');
    expect(out.rows).toEqual([row('', 'heart', 2), row('carol', 'heart', 1, 1)]);
    expect(out.mismatches).toBe(1);
    expect(unpackReactRows(packReactRows(out.rows)!)).toEqual(out.rows);
    // Nothing unnamed left: a clear that asks for more than ann holds leaves carol's tap alone.
    const named = foldLogRows([], 0, [add(1, 'ann'), add(2, 'carol'), clear(3, 'ann', 5)], 'bob');
    expect(named.rows.map((r) => [r.userId, r.count])).toEqual([['', 1], ['carol', 1]]);
    expect(named.mismatches).toBe(1);
  });
});
