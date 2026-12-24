import type { LogRow, ReactCount } from './chat-domain';

// How a message's reactions are kept on a device, one rule for both stores (SQLite and IndexedDB), computed from the react log:
// - one aggregate row per emoji with `userId = ''`: the total count (adds minus clears of every member);
// - one row per emoji of mine with `userId = me`, counting my taps (my adds minus my clears);
// - one row per other member and emoji with its taps and `reactedAt` (ms, the time of that member's last add).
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

/** The stored rows of one message (aggregates, mine, and who). */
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
  /**
   * The emojis whose total went up through taps that animate on this device. A tap of this device (its row carries `clientReactId`)
   * drew itself when tapped, so it never plays here. Of the rest: on my own message every tap; on someone else's message (`author`
   * given) only the author's own taps and mine from my other devices. Without `author`, every tap made elsewhere.
   */
  up: string[];
  /** Clears that asked for more than the rows held (clamped to 0): the log lost its older rows, or a client bug. */
  mismatches: number;
  /** The newest row applied removed a tap (anyone's): an older add must not play after it. */
  cleared?: true;
}

const byUserThenKeyRows = (a: StoredReactRow, b: StoredReactRow) =>
  a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0;

/**
 * Adds log rows to one message's stored rows (pure). A row whose `seq` is not above `rev` was applied before and is skipped, so
 * a page applied twice, or two overlapping pulls, change nothing the second time, and folding in pages equals folding at once.
 * An add is +1; a clear removes its `amount` from its user's row (mine, or `who`) and then from the unnamed rest, and the same from the
 * aggregate, never below 0 (a clamp counts in `mismatches`); a row that reaches 0 is deleted.
 */
export function foldLogRows(prev: MsgReactRows, rev: number, rows: readonly LogRow[], me: string, author?: string): FoldResult {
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
  let cleared = false;
  const elsewhere = new Set<string>();
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  for (const r of ordered) {
    if (r.seq <= cur) continue;
    cur = r.seq;
    if (r.key === '') continue;
    const had = total.get(r.key) ?? 0;
    if (r.op === 'add') {
      cleared = false;
      total.set(r.key, had + 1);
      const madeElsewhere = r.user !== me || r.clientReactId === undefined;
      if (madeElsewhere && (author === undefined || author === me || r.user === author || r.user === me)) elsewhere.add(r.key);
      if (r.user === me) mine.set(r.key, (mine.get(r.key) ?? 0) + 1);
      else {
        const k = `${r.user}\u0000${r.key}`;
        const at = Date.parse(r.at);
        const held = who.get(k);
        who.set(k, { userId: r.user, reactKey: r.key, count: (held?.count ?? 0) + 1, at: Number.isFinite(at) ? at : (held?.at ?? null) });
      }
      continue;
    }
    // A clear takes the member's own taps first, then the unnamed rest (taps this device cannot name), so the named rows never add
    // up past the total and the stored form (one map of every member's taps) keeps the same counts.
    const own = r.user === me ? mine.get(r.key) ?? 0 : who.get(`${r.user}\u0000${r.key}`)?.count ?? 0;
    const ownTake = Math.min(own, r.amount);
    let named = 0;
    if (mine.has(r.key)) named += mine.get(r.key)!;
    for (const w of who.values()) if (w.reactKey === r.key) named += w.count;
    const take = ownTake + Math.min(r.amount - ownTake, Math.max(0, had - named));
    if (take > 0) cleared = true;
    if (take < r.amount) mismatches += 1;
    if (ownTake < r.amount && take === r.amount) mismatches += 1;
    total.set(r.key, had - take);
    if (r.user === me) mine.set(r.key, own - ownTake);
    else {
      const k = `${r.user}\u0000${r.key}`;
      const held = who.get(k);
      if (held) who.set(k, { ...held, count: own - ownTake });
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
  const up = [...elsewhere].filter((key) => (total.get(key) ?? 0) > (before.get(key) ?? 0)).sort(byCodeUnit);
  return { rows: out, rev: cur, up, mismatches, ...(cleared && { cleared: true as const }) };
}

/**
 * One message's rows as both stores keep them (SQLite v14 `message_reacts`, IndexedDB v12 `messageReacts`): one row per reacted
 * message. `reacts` is every member's taps per emoji, mine included; user `''` holds the taps this device cannot name (the unnamed
 * rest, e.g. counts kept from before v14). `reactedAt` is the time of each member's last add (ms). Totals and mine are worked out on read.
 */
export interface PackedReacts {
  reacts: Record<string, Record<string, number>>;
  reactedAt: Record<string, Record<string, number>> | null;
}

/** The stored form of folded rows; null when the message has no reactions left (its row is deleted). */
export function packReactRows(rows: readonly StoredReactRow[]): PackedReacts | null {
  const totals = new Map<string, number>();
  const named = new Map<string, number>();
  const reacts = new Map<string, [string, number][]>();
  const reactedAt = new Map<string, [string, number][]>();
  for (const r of rows) {
    if (r.userId === TOTAL_USER) { totals.set(r.reactKey, r.count); continue; }
    named.set(r.reactKey, (named.get(r.reactKey) ?? 0) + r.count);
    reacts.set(r.userId, [...(reacts.get(r.userId) ?? []), [r.reactKey, r.count]]);
    if (r.reactedAt !== null) reactedAt.set(r.userId, [...(reactedAt.get(r.userId) ?? []), [r.reactKey, r.reactedAt]]);
  }
  if (totals.size === 0) return null;
  const rest = [...totals].map(([key, count]): [string, number] => [key, count - (named.get(key) ?? 0)]).filter(([, n]) => n > 0);
  if (rest.length > 0) reacts.set(TOTAL_USER, rest);
  // Object.fromEntries defines own properties, so a key like "__proto__" stays plain data.
  const nest = (m: Map<string, [string, number][]>) => Object.fromEntries([...m].map(([user, keys]) => [user, Object.fromEntries(keys)]));
  return { reacts: nest(reacts), reactedAt: reactedAt.size > 0 ? nest(reactedAt) : null };
}

/** The rows `foldLogRows` takes back from a stored row: an aggregate per emoji (the sum over `reacts`) and one row per named member. */
export function unpackReactRows(p: PackedReacts): MsgReactRows {
  const totals = new Map<string, number>();
  const out: MsgReactRows = [];
  for (const [userId, keys] of Object.entries(p.reacts)) {
    for (const [reactKey, count] of Object.entries(keys)) {
      totals.set(reactKey, (totals.get(reactKey) ?? 0) + count);
      if (userId !== TOTAL_USER) out.push({ userId, reactKey, count, reactedAt: p.reactedAt?.[userId]?.[reactKey] ?? null });
    }
  }
  for (const [reactKey, count] of totals) out.push({ userId: TOTAL_USER, reactKey, count, reactedAt: null });
  return out.sort(byUserThenKeyRows);
}

/** The newest timed entry of a stored row by someone other than `me` (the chat list's "X reacted" line), or null. */
export function newestWho(p: PackedReacts | null, me: string): { at: number; by: string; emoji: string } | null {
  let best: { at: number; by: string; emoji: string } | null = null;
  for (const [by, keys] of Object.entries(p?.reactedAt ?? {})) {
    if (by === me || by === TOTAL_USER) continue;
    for (const [emoji, at] of Object.entries(keys)) if ((p?.reacts[by]?.[emoji] ?? 0) > 0 && (best === null || at > best.at)) best = { at, by, emoji };
  }
  return best;
}

/** The emojis whose total went up from `before` (the stored aggregate rows) to `after`. */
export function addedEmojis(before: Iterable<{ reactKey: string; count: number }>, after: Record<string, number>): string[] {
  const was = new Map<string, number>();
  for (const r of before) was.set(r.reactKey, r.count);
  return Object.entries(after).filter(([key, count]) => count > (was.get(key) ?? 0)).map(([key]) => key).sort(byCodeUnit);
}

/** React keys are ASCII ids: the plain code-unit order, the same on every machine (localeCompare follows the locale). */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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
