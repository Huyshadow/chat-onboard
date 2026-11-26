import { describe, expect, it } from 'vitest';
import { applyChange, emptyReacts, mergeStored, rowKey, rowsOf, type MessageReacts } from '../../../src/chat/application/react-rows';

const stored = (rows: { userId: string; reactKey: string; count: number; rev: number }[], over: Partial<MessageReacts> = {}): MessageReacts => ({
  rows: new Map(rows.map((r) => [rowKey(r.userId, r.reactKey), r])), cleared: new Map(), baseRev: 0, reactionRev: Math.max(0, ...rows.map((r) => r.rev)), playedRev: 0, bigRev: 0, ...over,
});

describe('mergeStored', () => {
  it('keeps the larger played revision', () => {
    const m = emptyReacts();
    expect(mergeStored(m, stored([], { playedRev: 7 }))).toBe(true);
    expect(mergeStored(m, stored([], { playedRev: 5 }))).toBe(false);
    expect(m.playedRev).toBe(7);
  });

  it('fills an empty engine copy with what the device stored', () => {
    const m = emptyReacts();
    expect(mergeStored(m, stored([{ userId: 'bob', reactKey: 'heart', count: 3, rev: 5 }]))).toBe(true);
    expect(rowsOf(m)).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }]);
  });

  it('keeps a newer row the engine already has and adds the members it lacks', () => {
    const m = emptyReacts();
    applyChange(m, { kind: 'set', seq: 1, userId: 'alice', reactKey: 'like', count: 4, rev: 9 });
    mergeStored(m, stored([{ userId: 'alice', reactKey: 'like', count: 2, rev: 6 }, { userId: 'bob', reactKey: 'heart', count: 3, rev: 5 }]));
    expect(rowsOf(m)).toEqual([{ userId: 'alice', reactKey: 'like', count: 4 }, { userId: 'bob', reactKey: 'heart', count: 3 }]);
  });

  it('a stored clear drops older rows the engine holds for that member', () => {
    const m = emptyReacts();
    applyChange(m, { kind: 'set', seq: 1, userId: 'carol', reactKey: 'like', count: 1, rev: 4 });
    mergeStored(m, stored([], { cleared: new Map([['carol', 7]]), reactionRev: 7 }));
    expect(rowsOf(m)).toEqual([]);
  });

  it('a stored full set replaces older rows, and merging the same thing twice changes nothing', () => {
    const m = emptyReacts();
    applyChange(m, { kind: 'set', seq: 1, userId: 'dave', reactKey: 'sad', count: 1, rev: 2 });
    const s = stored([{ userId: 'bob', reactKey: 'heart', count: 3, rev: 5 }], { baseRev: 5 });
    expect(mergeStored(m, s)).toBe(true);
    expect(rowsOf(m)).toEqual([{ userId: 'bob', reactKey: 'heart', count: 3 }]);
    expect(mergeStored(m, s)).toBe(false);
  });
});
