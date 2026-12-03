import { describe, expect, it } from 'vitest';
import { reactViewRows, stateOfSet, storedRowsOf } from '@shared/domain/react-state';

// How a message's reactions are split between "You", the named people and the unnamed rest: every row counts taps,
// so the rows of one emoji add up to its total.
describe('react state rows', () => {
  it('my row counts my taps (mine_counts), so the unnamed rest is only the others\' taps', () => {
    const rows = reactViewRows(storedRowsOf('bob', { msg: 1, rev: 3, counts: { heart: 3 }, mine: ['heart'], mine_counts: { heart: 3 } }, false));
    expect(rows).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }]);
  });

  it('splits a total between my taps and the rest', () => {
    const rows = reactViewRows(storedRowsOf('bob', { msg: 1, rev: 5, counts: { heart: 5, haha: 1 }, mine: ['heart'], mine_counts: { heart: 2 } }, false));
    expect(rows).toEqual([
      { userId: '', reactKey: 'haha', count: 1 },
      { userId: '', reactKey: 'heart', count: 3 },
      { userId: 'bob', reactKey: 'heart', count: 2 },
    ]);
  });

  it('a who entry on my own message counts that member\'s taps', () => {
    const at = '2026-12-02T10:00:00Z';
    const rows = reactViewRows(storedRowsOf('alice', {
      msg: 1, rev: 4, counts: { heart: 4 }, mine: [], who: [{ user: 'bob', emoji: 'heart', count: 3, reacted_at: at }, { user: 'carol', emoji: 'heart', count: 1, reacted_at: at }],
    }, true));
    expect(rows).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }, { userId: 'carol', reactKey: 'heart', count: 1 }]);
  });

  it('an older server without counts reads each of mine as 1 tap, and a count never goes past the total', () => {
    expect(storedRowsOf('bob', { msg: 1, rev: 2, counts: { heart: 3 }, mine: ['heart'] }, false).find((r) => r.userId === 'bob')?.count).toBe(1);
    expect(storedRowsOf('bob', { msg: 1, rev: 2, counts: { heart: 2 }, mine: ['heart'], mine_counts: { heart: 9 } }, false).find((r) => r.userId === 'bob')?.count).toBe(2);
  });

  it('a history set keeps my taps', () => {
    const state = stateOfSet('bob', { convId: 2, serverId: 1, rev: 3, rows: [{ userId: 'bob', reactKey: 'heart', count: 2 }, { userId: 'ann', reactKey: 'heart', count: 1 }] });
    expect(state).toEqual({ msg: 1, rev: 3, counts: { heart: 3 }, mine: ['heart'], mine_counts: { heart: 2 } });
  });
});
