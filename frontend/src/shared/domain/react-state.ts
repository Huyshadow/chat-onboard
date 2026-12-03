import type { PulledMsg, ReactCount, ReactSet } from './chat-domain';

// How a message's reactions are kept on a device (plan P5), one rule for both stores (SQLite and IndexedDB):
// - one aggregate row per emoji with `userId = ''`: the total count (the pull's `counts`);
// - one row per emoji in `mine` with `userId = me`, counting my taps (`mine_counts`; 1 when an older server leaves it out);
// - on my own messages only, one row per `who` entry with its taps and its `reactedAt` (ms).
// The message's revision (`reaction_rev`) lives on the message row; `react_stale` says a newer state is known but not pulled.

/** The user of the aggregate rows. */
export const TOTAL_USER = '';

/** One stored row of `message_reacts`. */
export interface StoredReactRow {
  userId: string;
  reactKey: string;
  count: number;
  /** Ms since the epoch; set on `who` rows only. */
  reactedAt: number | null;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Throws on a state the stores must not write (checked before any write so a bad state changes nothing). */
export function checkPulledMsg(m: PulledMsg): void {
  if (!Number.isSafeInteger(m.msg) || m.msg <= 0) throw new Error('invalid message id');
  if (!Number.isSafeInteger(m.rev) || m.rev < 0) throw new Error('invalid revision');
  for (const [key, count] of Object.entries(m.counts)) if (key === '' || !isCount(count)) throw new Error('invalid react count');
  for (const [key, count] of Object.entries(m.mine_counts ?? {})) if (key === '' || !isCount(count)) throw new Error('invalid react count');
  for (const key of m.mine) if (key === '') throw new Error('invalid react key');
  for (const w of m.who ?? []) {
    if (w.user === '' || w.emoji === '' || (w.count !== undefined && !isCount(w.count)) || !Number.isFinite(Date.parse(w.reacted_at))) throw new Error('invalid who entry');
  }
}

/** The rows a state is stored as: aggregates, mine, and (my own message) who, without duplicates. */
export function storedRowsOf(me: string, m: PulledMsg, mineMessage: boolean): StoredReactRow[] {
  const rows = new Map<string, StoredReactRow>();
  const put = (r: StoredReactRow) => rows.set(`${r.userId}\u0000${r.reactKey}`, r);
  for (const [reactKey, count] of Object.entries(m.counts)) if (count >= 1) put({ userId: TOTAL_USER, reactKey, count, reactedAt: null });
  for (const reactKey of m.mine) {
    const total = m.counts[reactKey] ?? 0;
    if (total >= 1) put({ userId: me, reactKey, count: Math.min(total, Math.max(1, m.mine_counts?.[reactKey] ?? 1)), reactedAt: null });
  }
  if (mineMessage) {
    for (const w of m.who ?? []) {
      const total = m.counts[w.emoji] ?? 0;
      if (total < 1) continue;
      put({ userId: w.user, reactKey: w.emoji, count: Math.min(total, Math.max(1, w.count ?? 1)), reactedAt: Date.parse(w.reacted_at) });
    }
  }
  return [...rows.values()];
}

/** The emojis whose total went up from `before` (the stored aggregate rows) to `after`. */
export function addedEmojis(before: Iterable<{ reactKey: string; count: number }>, after: Record<string, number>): string[] {
  const was = new Map<string, number>();
  for (const r of before) was.set(r.reactKey, r.count);
  return Object.entries(after).filter(([key, count]) => count > (was.get(key) ?? 0)).map(([key]) => key).sort();
}

/** A reaction set a message row carries (getDifference, history) as a state: per-user taps become totals, my emojis `mine`. */
export function stateOfSet(me: string, set: ReactSet): PulledMsg {
  const counts: Record<string, number> = {};
  const mineCounts: Record<string, number> = {};
  for (const r of set.rows) {
    if (r.count < 1) continue;
    counts[r.reactKey] = (counts[r.reactKey] ?? 0) + r.count;
    if (r.userId === me) mineCounts[r.reactKey] = (mineCounts[r.reactKey] ?? 0) + r.count;
  }
  return { msg: set.serverId, rev: set.rev, counts, mine: Object.keys(mineCounts).sort(), mine_counts: mineCounts };
}

const byUserThenKey = (a: ReactCount, b: ReactCount) =>
  a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0;

/**
 * The rows the chat view draws from the stored rows: per emoji the rows add up to the total (the chip's count), mine is the row
 * of `me`, and the rest is split into the `who` rows (my own message) and one unnamed remainder.
 */
export function reactViewRows(stored: readonly { userId: string; reactKey: string; count: number }[]): ReactCount[] {
  const totals = new Map<string, number>();
  const named = new Map<string, ReactCount[]>();
  for (const r of stored) {
    if (r.userId === TOTAL_USER) totals.set(r.reactKey, r.count);
    else named.set(r.reactKey, [...(named.get(r.reactKey) ?? []), { userId: r.userId, reactKey: r.reactKey, count: r.count }]);
  }
  const out: ReactCount[] = [];
  for (const [reactKey, total] of totals) {
    const rows = named.get(reactKey) ?? [];
    const shown = rows.reduce((n, r) => n + r.count, 0);
    out.push(...rows);
    if (total > shown) out.push({ userId: TOTAL_USER, reactKey, count: total - shown });
  }
  return out.sort(byUserThenKey);
}
