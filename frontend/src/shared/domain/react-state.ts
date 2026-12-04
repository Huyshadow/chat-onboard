import type { LogRow, ReactCount } from './chat-domain';

// How a message's reactions are kept on a device, one rule for both stores (SQLite and IndexedDB), computed from the react log:
// - one aggregate row per emoji with `userId = ''`: the total count (adds minus clears of every member);
// - one row per emoji of mine with `userId = me`, counting my taps (my adds minus my clears);
// - on my own messages only, one row per other member and emoji with its taps and `reactedAt` (ms, the time of that member's last add).
// The message's revision (`reaction_rev`) lives on the message row and is the seq of the last log row applied to it;
// `react_stale` says a newer state is known but not pulled (or that the log no longer holds the message's older rows).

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

/** The stored rows of one message (aggregates, mine, and on my own message who). */
export type MsgReactRows = StoredReactRow[];

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Throws on a log row the stores must not write (checked before any write so a bad row changes nothing). */
export function checkLogRow(r: LogRow): void {
  if (!Number.isSafeInteger(r.seq) || r.seq <= 0) throw new Error('invalid seq');
  if (!Number.isSafeInteger(r.msg) || r.msg <= 0) throw new Error('invalid message id');
  if (r.user === '' || (r.key === '' && (r.op !== 'clear' || r.amount !== 0))) throw new Error('invalid react row');
  if (r.op !== 'add' && r.op !== 'clear') throw new Error('invalid react op');
  if (!isCount(r.amount)) throw new Error('invalid react amount');
  if (!Number.isFinite(Date.parse(r.at))) throw new Error('invalid react time');
}

export interface FoldResult {
  rows: MsgReactRows;
  /** The seq of the last row applied (the input `rev` when nothing applied). */
  rev: number;
  /** The emojis whose total went up through taps of other members (my own taps draw themselves, so they never play here). */
  up: string[];
  /** Clears that asked for more than the rows held (clamped to 0): the log lost its older rows, or a client bug. */
  mismatches: number;
}

const byUserThenKeyRows = (a: StoredReactRow, b: StoredReactRow) =>
  a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0;

/**
 * Adds log rows to one message's stored rows (pure). A row whose `seq` is not above `rev` was applied before and is skipped, so
 * a page applied twice, or two overlapping pulls, change nothing the second time, and folding in pages equals folding at once.
 * An add is +1; a clear removes its `amount` from the aggregate and from the row of its user (mine, or `who` on my own message),
 * never below 0 (a clamp counts in `mismatches`); a row that reaches 0 is deleted.
 */
export function foldLogRows(prev: MsgReactRows, rev: number, rows: readonly LogRow[], me: string, mineMsg: boolean): FoldResult {
  const total = new Map<string, number>();
  const mine = new Map<string, number>();
  const who = new Map<string, { userId: string; reactKey: string; count: number; at: number | null }>();
  for (const r of prev) {
    if (r.userId === TOTAL_USER) total.set(r.reactKey, r.count);
    else if (r.userId === me) mine.set(r.reactKey, r.count);
    else who.set(`${r.userId}\u0000${r.reactKey}`, { userId: r.userId, reactKey: r.reactKey, count: r.count, at: r.reactedAt });
  }
  const before = new Map(total);
  let cur = rev;
  let mismatches = 0;
  const byOthers = new Set<string>();
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  for (const r of ordered) {
    if (r.seq <= cur) continue;
    cur = r.seq;
    if (r.key === '') continue;
    const had = total.get(r.key) ?? 0;
    if (r.op === 'add') {
      total.set(r.key, had + 1);
      if (r.user !== me) byOthers.add(r.key);
      if (r.user === me) mine.set(r.key, (mine.get(r.key) ?? 0) + 1);
      else if (mineMsg) {
        const k = `${r.user}\u0000${r.key}`;
        const at = Date.parse(r.at);
        const held = who.get(k);
        who.set(k, { userId: r.user, reactKey: r.key, count: (held?.count ?? 0) + 1, at: Number.isFinite(at) ? at : (held?.at ?? null) });
      }
      continue;
    }
    const take = Math.min(had, r.amount);
    if (take < r.amount) mismatches += 1;
    total.set(r.key, had - take);
    if (r.user === me) {
      const held = mine.get(r.key) ?? 0;
      const mineTake = Math.min(held, r.amount);
      if (mineTake < r.amount && take === r.amount) mismatches += 1;
      mine.set(r.key, held - mineTake);
    } else if (mineMsg) {
      const k = `${r.user}\u0000${r.key}`;
      const held = who.get(k);
      if (held) {
        const whoTake = Math.min(held.count, r.amount);
        if (whoTake < r.amount && take === r.amount) mismatches += 1;
        who.set(k, { ...held, count: held.count - whoTake });
      }
    }
  }
  const out: MsgReactRows = [];
  for (const [reactKey, count] of total) if (count >= 1) out.push({ userId: TOTAL_USER, reactKey, count, reactedAt: null });
  // A member's own taps never exceed the emoji's total (a clamp above may have lowered the total only).
  for (const [reactKey, count] of mine) {
    const n = Math.min(count, total.get(reactKey) ?? 0);
    if (n >= 1) out.push({ userId: me, reactKey, count: n, reactedAt: null });
  }
  for (const w of who.values()) {
    const n = Math.min(w.count, total.get(w.reactKey) ?? 0);
    if (n >= 1) out.push({ userId: w.userId, reactKey: w.reactKey, count: n, reactedAt: w.at });
  }
  out.sort(byUserThenKeyRows);
  const up = [...byOthers].filter((key) => (total.get(key) ?? 0) > (before.get(key) ?? 0)).sort();
  return { rows: out, rev: cur, up, mismatches };
}

/** The emojis whose total went up from `before` (the stored aggregate rows) to `after`. */
export function addedEmojis(before: Iterable<{ reactKey: string; count: number }>, after: Record<string, number>): string[] {
  const was = new Map<string, number>();
  for (const r of before) was.set(r.reactKey, r.count);
  return Object.entries(after).filter(([key, count]) => count > (was.get(key) ?? 0)).map(([key]) => key).sort();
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
