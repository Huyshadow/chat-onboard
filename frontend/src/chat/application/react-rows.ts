import type { ReactRow } from './frame-contract';

// MR-1 (removed with the op engine in v1/4 Task 6): the per-row change and history set this engine merged. The v1 stores
// no longer take them: they replace a message's whole set at a newer rev (react-apply.ts).
export type ReactChange =
  | { kind: 'set'; seq: number; userId: string; reactKey: string; count: number; rev: number }
  | { kind: 'clear'; seq: number; userId: string; rev: number };
export interface ReactSnapshot {
  seq: number;
  rev: number;
  rows: { userId: string; reactKey: string; count: number }[];
}

/**
 * One message's reacts as a device keeps them (multi-react, MR-1): every member's count per react with the
 * revision that last set it, each member's last clear, and the revision of the last full set from history.
 * The durable stores (SQLite, IndexedDB) keep the same rule; this is the engine's in-memory copy.
 *
 * A change lands only when its revision is newer than the row it changes, its member's last clear and the last
 * full set. Comparing one revision per message instead would drop another member's react whenever my own ACK
 * (a newer revision) overtakes their event.
 */
export interface MessageReacts {
  rows: Map<string, { userId: string; reactKey: string; count: number; rev: number }>;
  // userId -> the revision of their last clear on this message.
  cleared: Map<string, number>;
  baseRev: number;
  reactionRev: number;
  // The newest revision the receiver has played (spec 5.6): rows by other members past it are unplayed. Only grows.
  playedRev: number;
  // The newest revision another member set with a long press (in memory only): past playedRev, the play is big.
  bigRev: number;
}

export const emptyReacts = (): MessageReacts => ({ rows: new Map(), cleared: new Map(), baseRev: 0, reactionRev: 0, playedRev: 0, bigRev: 0 });

export const rowKey = (userId: string, reactKey: string): string => `${userId}\u0000${reactKey}`;

/**
 * Applies one change; false when it is stale and changed nothing. `force` (the downgradeRevision mutant only)
 * skips the revision checks.
 */
export function applyChange(m: MessageReacts, c: ReactChange, force = false): boolean {
  const stale = c.rev <= m.baseRev || c.rev <= (m.cleared.get(c.userId) ?? 0);
  if (c.kind === 'set') {
    const k = rowKey(c.userId, c.reactKey);
    if (!force && (stale || c.rev <= (m.rows.get(k)?.rev ?? 0))) return false;
    m.rows.set(k, { userId: c.userId, reactKey: c.reactKey, count: c.count, rev: c.rev });
  } else {
    if (!force && stale) return false;
    for (const [k, r] of m.rows) if (r.userId === c.userId && r.rev < c.rev) m.rows.delete(k);
    m.cleared.set(c.userId, c.rev);
  }
  m.reactionRev = Math.max(m.reactionRev, c.rev);
  return true;
}

/** Replaces the message's reacts with a history set when it is newer than the last one; newer rows stay. */
export function applySnapshot(m: MessageReacts, s: ReactSnapshot): boolean {
  if (s.rev <= m.baseRev) return false;
  for (const [k, r] of m.rows) if (r.rev <= s.rev) m.rows.delete(k);
  for (const [u, rev] of m.cleared) if (rev <= s.rev) m.cleared.delete(u);
  for (const r of s.rows) {
    const k = rowKey(r.userId, r.reactKey);
    if ((m.cleared.get(r.userId) ?? 0) > s.rev || m.rows.has(k)) continue;
    m.rows.set(k, { userId: r.userId, reactKey: r.reactKey, count: r.count, rev: s.rev });
  }
  m.baseRev = s.rev;
  m.reactionRev = Math.max(m.reactionRev, s.rev);
  return true;
}

/** The counts to show, ordered by user then react. */
export function rowsOf(m: MessageReacts): ReactRow[] {
  return [...m.rows.values()]
    .map(({ userId, reactKey, count }) => ({ userId, reactKey, count }))
    .sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1));
}

export function cloneReacts(m: MessageReacts): MessageReacts {
  return {
    rows: new Map([...m.rows].map(([k, r]) => [k, { ...r }])),
    cleared: new Map(m.cleared),
    baseRev: m.baseRev,
    reactionRev: m.reactionRev,
    playedRev: m.playedRev,
    bigRev: m.bigRev,
  };
}

/**
 * The tap to play for the receiver (spec 5.6): among rows by members other than `me` with a count, past the played
 * revision, the one with the newest revision (ties: larger count, then smaller key); null when there is none.
 * Whether the message is mine (only its author plays) is the page's call, not this one's.
 */
export function unplayedOf(m: MessageReacts, me: string): { reactKey: string; rev: number; effect?: 'big' } | null {
  let best: { reactKey: string; count: number; rev: number } | null = null;
  for (const r of m.rows.values()) {
    if (r.userId === me || r.count <= 0 || r.rev <= m.playedRev) continue;
    const better = !best || r.rev > best.rev || (r.rev === best.rev && (r.count > best.count || (r.count === best.count && r.reactKey < best.reactKey)));
    if (better) best = r;
  }
  // Taps merged while unplayed play once: big when any of them was a long press.
  return best && { reactKey: best.reactKey, rev: best.rev, ...(m.bigRev > m.playedRev && { effect: 'big' as const }) };
}

/**
 * Lays what the device stored for a message under what the engine holds, by the same revision rules: the stored
 * last full set first, then each stored clear and row as a change. The engine starts empty each session, so without
 * this a tap after a reload is shown and summed against my rows only. The played revision keeps the larger of the two.
 */
export function mergeStored(m: MessageReacts, stored: MessageReacts): boolean {
  let changed = false;
  if (stored.playedRev > m.playedRev) {
    m.playedRev = stored.playedRev;
    changed = true;
  }
  if (stored.baseRev > 0) {
    const rows = [...stored.rows.values()].filter((r) => r.rev <= stored.baseRev);
    changed = applySnapshot(m, { seq: 0, rev: stored.baseRev, rows }) || changed;
  }
  for (const [userId, rev] of stored.cleared) changed = applyChange(m, { kind: 'clear', seq: 0, userId, rev }) || changed;
  for (const r of stored.rows.values()) {
    if (r.rev <= stored.baseRev) continue;
    changed = applyChange(m, { kind: 'set', seq: 0, userId: r.userId, reactKey: r.reactKey, count: r.count, rev: r.rev }) || changed;
  }
  return changed;
}
