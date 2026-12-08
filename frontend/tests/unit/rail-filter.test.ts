import { describe, expect, it } from 'vitest';
import { filterRows, totalUnread, unreadText, type RailRow } from '../../src/renderer/features/chat/presentation/conversations/rail-rows';

const row = (convId: number, over: Partial<RailRow> = {}): RailRow => ({
  convId, title: `c${convId}`, kind: 'direct', peer: null, preview: null, lastTs: null, unread: 0, ...over,
});

const rows = [row(1, { unread: 2 }), row(2, { kind: 'group' }), row(3, { kind: 'group', unread: 5 }), row(4)];

describe('filterRows', () => {
  it('keeps every row for all', () => {
    expect(filterRows(rows, 'all').map((r) => r.convId)).toEqual([1, 2, 3, 4]);
  });
  it('keeps the unread rows for unread', () => {
    expect(filterRows(rows, 'unread').map((r) => r.convId)).toEqual([1, 3]);
  });
  it('keeps only groups for groups', () => {
    expect(filterRows(rows, 'groups').map((r) => r.convId)).toEqual([2, 3]);
  });
  it('is empty for an empty list', () => {
    expect(filterRows([], 'all')).toEqual([]);
    expect(filterRows([], 'unread')).toEqual([]);
    expect(filterRows([], 'groups')).toEqual([]);
  });
});

describe('unreadText', () => {
  it('shows the number up to 99 and 99+ above', () => {
    expect([0, 1, 99, 100, 1000].map(unreadText)).toEqual(['0', '1', '99', '99+', '99+']);
  });
});

describe('totalUnread', () => {
  it('sums the unread counts', () => {
    expect(totalUnread(rows)).toBe(7);
  });
  it('skips the except conversation', () => {
    expect(totalUnread(rows, 3)).toBe(2);
    expect(totalUnread(rows, null)).toBe(7);
  });
  it('is 0 for null', () => {
    expect(totalUnread(null)).toBe(0);
    expect(totalUnread(null, 1)).toBe(0);
  });
});
