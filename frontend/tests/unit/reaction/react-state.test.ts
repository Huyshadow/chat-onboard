import { describe, expect, it } from 'vitest';
import { checkLogRow, foldLogRows, reactViewRows, type StoredReactRow } from '@shared/domain/react-state';
import type { LogRow } from '@shared/domain/chat-domain';

// How a message's reactions are split between "You", the named people and the unnamed rest: every row counts taps,
// so the rows of one emoji add up to its total. The rows come from folding the react log.
const at = '2026-12-03T10:00:00Z';
const add = (seq: number, user: string, key = 'heart'): LogRow => ({ seq, msg: 1, user, key, op: 'add', amount: 1, at });
const taps = (n: number, user: string, key = 'heart', from = 1): LogRow[] => Array.from({ length: n }, (_, i) => add(from + i, user, key));

describe('react state rows', () => {
  it('validates and advances over a no-op clear without changing stored counts', () => {
    const noOp: LogRow = { seq: 1, msg: 1, user: 'bob', key: '', op: 'clear', amount: 0, at };
    expect(() => checkLogRow(noOp)).not.toThrow();
    expect(foldLogRows([], 0, [noOp], 'bob', false)).toEqual({ rows: [], rev: 1, up: [], mismatches: 0 });
  });

  it('rejects empty-key adds and nonzero empty-key clears in shared validation', () => {
    expect(() => checkLogRow({ ...add(1, 'bob'), key: '' })).toThrow('invalid react row');
    expect(() => checkLogRow({ ...add(1, 'bob'), key: '', op: 'clear', amount: 1 })).toThrow('invalid react row');
  });

  it('my row counts my taps, so the unnamed rest is only the others\' taps', () => {
    const { rows } = foldLogRows([], 0, taps(3, 'bob'), 'bob', false);
    expect(reactViewRows(rows)).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }]);
  });

  it('splits a total between my taps and the rest', () => {
    const { rows } = foldLogRows([], 0, [...taps(2, 'bob'), ...taps(3, 'ann', 'heart', 3), add(6, 'ann', 'haha')], 'bob', false);
    expect(reactViewRows(rows)).toEqual([
      { userId: '', reactKey: 'haha', count: 1 },
      { userId: '', reactKey: 'heart', count: 3 },
      { userId: 'bob', reactKey: 'heart', count: 2 },
    ]);
  });

  it('a who row on my own message counts that member\'s taps', () => {
    const { rows } = foldLogRows([], 0, [...taps(3, 'bob'), add(4, 'carol')], 'alice', true);
    expect(reactViewRows(rows)).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }, { userId: 'carol', reactKey: 'heart', count: 1 }]);
  });

  it('stored rows are plain data: a state read back from a store folds on like the original', () => {
    const first = foldLogRows([], 0, taps(2, 'bob'), 'bob', false);
    const stored: StoredReactRow[] = first.rows.map((r) => ({ ...r }));
    const next = foldLogRows(stored, first.rev, [add(3, 'ann')], 'bob', false);
    expect(reactViewRows(next.rows)).toEqual([{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 2 }]);
  });
});
