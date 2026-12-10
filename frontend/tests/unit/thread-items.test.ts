import { describe, expect, it } from 'vitest';
import { dayKey, dayLabel, threadItems, type ThreadItem } from '../../src/renderer/features/chat/presentation/thread/messages/thread-items';
import type { ThreadMessage } from '../../src/renderer/features/chat/presentation/thread/messages/thread-message';

// Set before any Date is built, so the local calendar day is the UTC day on every machine.
process.env.TZ = 'UTC';

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = at(2026, 11, 23);

const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({
  key: `k${over.ts ?? 0}`, clientMsgId: null, mine: false, sender: 'alice', body: 'hi', ts: 0, state: 'sent', attachment: null, ...over,
});
const runs = (items: ThreadItem[]) => items.flatMap((i) => (i.kind === 'message' ? [[i.first, i.last]] : []));

describe('timezone pin', () => {
  it('runs the suite in UTC', () => {
    expect(new Date(0).getTimezoneOffset()).toBe(0);
  });
});

describe('dayKey', () => {
  it('is the local calendar day as YYYY-MM-DD', () => {
    expect(dayKey(at(2026, 11, 3, 0, 0))).toBe('2026-11-03');
    expect(dayKey(at(2026, 11, 3, 23, 59))).toBe('2026-11-03');
    expect(dayKey(at(2026, 1, 9, 8, 0))).toBe('2026-01-09');
  });
});

describe('dayLabel', () => {
  it('is Today for the same day and Yesterday for the day before', () => {
    expect(dayLabel(at(2026, 11, 23, 0, 1), NOW)).toBe('Today');
    expect(dayLabel(at(2026, 11, 22, 23, 59), NOW)).toBe('Yesterday');
  });

  it('is the weekday name for 2 to 6 days ago', () => {
    const threeDaysAgo = at(2026, 11, 20);
    expect(dayLabel(threeDaysAgo, NOW)).toBe(new Date(threeDaysAgo).toLocaleDateString([], { weekday: 'long' }));
    expect(dayLabel(at(2026, 11, 21), NOW)).toBe(new Date(at(2026, 11, 21)).toLocaleDateString([], { weekday: 'long' }));
    expect(dayLabel(at(2026, 11, 17), NOW)).toBe(new Date(at(2026, 11, 17)).toLocaleDateString([], { weekday: 'long' }));
  });

  it('is month and day from 7 days back, without the year in the current year', () => {
    const sevenDaysAgo = at(2026, 11, 16);
    expect(dayLabel(sevenDaysAgo, NOW)).toBe(new Date(sevenDaysAgo).toLocaleDateString([], { month: 'short', day: 'numeric' }));
    expect(dayLabel(at(2026, 11, 3), NOW)).toBe(new Date(at(2026, 11, 3)).toLocaleDateString([], { month: 'short', day: 'numeric' }));
  });

  it('adds the year for a past year', () => {
    const ts = at(2025, 11, 3);
    const label = dayLabel(ts, NOW);
    expect(label).toBe(new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }));
    expect(label).toContain('2025');
  });

  it('reads Today for a time after now', () => {
    expect(dayLabel(NOW + 3 * 86_400_000, NOW)).toBe('Today');
  });

  it('gives a string for ts 0', () => {
    const label = dayLabel(0, NOW);
    expect(typeof label).toBe('string');
    expect(label.length).toBeGreaterThan(0);
  });
});

describe('threadItems', () => {
  it('is empty for no messages', () => {
    expect(threadItems([], NOW)).toEqual([]);
  });

  it('puts a day item before a single message', () => {
    const m = msg({ ts: at(2026, 11, 23, 9, 0) });
    expect(threadItems([m], NOW)).toEqual([
      { kind: 'day', key: '2026-11-23', label: 'Today' },
      { kind: 'message', message: m, first: true, last: true },
    ]);
  });

  it('adds a day item exactly between 23:59 and 00:01', () => {
    const a = msg({ ts: at(2026, 11, 22, 23, 59) });
    const b = msg({ ts: at(2026, 11, 23, 0, 1) });
    const items = threadItems([a, b], NOW);
    expect(items.map((i) => i.kind)).toEqual(['day', 'message', 'day', 'message']);
    expect(items[2]).toEqual({ kind: 'day', key: '2026-11-23', label: 'Today' });
  });

  it('marks first and last across a run of three from one sender', () => {
    const t = at(2026, 11, 23, 9, 0);
    const list = [msg({ ts: t }), msg({ ts: t + 20_000 }), msg({ ts: t + 40_000 })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, false], [false, false], [false, true]]);
  });

  it('ends a run on a sender change', () => {
    const t = at(2026, 11, 23, 9, 0);
    const list = [msg({ ts: t }), msg({ ts: t + 1000, sender: 'bob' })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, true], [true, true]]);
  });

  it('ends a run on a side change', () => {
    const t = at(2026, 11, 23, 9, 0);
    const list = [msg({ ts: t, sender: 'me' }), msg({ ts: t + 1000, sender: 'me', mine: true })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, true], [true, true]]);
  });

  it('ends a run on a gap over 5 minutes', () => {
    const t = at(2026, 11, 23, 9, 0);
    const list = [msg({ ts: t }), msg({ ts: t + 5 * 60_000 + 1 })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, true], [true, true]]);
  });

  it('ends a run at a pending row', () => {
    const t = at(2026, 11, 23, 9, 0);
    const list = [msg({ ts: t, mine: true, sender: 'me' }), msg({ ts: t + 1000, mine: true, sender: 'me', state: 'pending' })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, true], [true, true]]);
  });

  it('ends a run on a day change even within 5 minutes', () => {
    const list = [msg({ ts: at(2026, 11, 22, 23, 58) }), msg({ ts: at(2026, 11, 23, 0, 1) })];
    expect(runs(threadItems(list, NOW))).toEqual([[true, true], [true, true]]);
  });

  it('does not throw for equal timestamps', () => {
    const t = at(2026, 11, 23, 9, 0);
    const items = threadItems([msg({ ts: t, key: 'a' }), msg({ ts: t, key: 'b' })], NOW);
    expect(runs(items)).toEqual([[true, false], [false, true]]);
  });
});
