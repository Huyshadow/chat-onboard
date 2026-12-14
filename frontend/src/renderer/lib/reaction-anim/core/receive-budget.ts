import { RECEIVE_PLAYS_BIG, RECEIVE_PLAYS_SMALL } from '@shared/limits';

// The page's share of plays for other members' taps (receiver plays, spec 5.6). The renderer's own cap (40 small, one big group,
// play-book.ts) is shared by the picker's hover loops, my own taps and received ones: a flood of received taps on many messages
// could take all 40 and leave my own taps refused, and every received long press would stop the big play before it. Received
// plays take a slot here first; with none free the play is dropped, never queued (a queued animation is stale by the time it
// plays): the pill is marked played and its count already shows the tap. Except each pill's latest (REACTION_RECEIVE_LATEST=1, the
// default): a refused pill holds its newest tap (a newer tap on it replaces the one held) and gets in line once; each slot freed goes
// to the first pill in line, already held, and plays that pill's latest tap. REACTION_RECEIVE_LATEST=0 drops them all.
// REACTION_RECEIVE_LIMIT=0 lifts the share (the old behavior).

export type PlaySize = 'small' | 'big';

/** A refused pill holding its latest tap: `play` gets a freed slot (already held) when its turn in line comes. */
export interface LatestTap {
  play(release: () => void): void;
}

export interface ReceiveStats {
  played: number;
  dropped: number;
  /** A pill's latest tap played when a slot freed for it. */
  late: number;
  active: Record<PlaySize, number>;
  peak: Record<PlaySize, number>;
}

export interface ReceiveBudget {
  /**
   * A slot for one received play, or null when the page's share is full. The release frees it once, however often it is called.
   * Refused with `latest`, the pill gets in line for the next slot of this size. The line is newest tap first (`at`: when the pill's
   * latest tap arrived; equal times keep the order they came in): after a burst the most recent tap plays next, not the pill that
   * happened to be seen first. Asking again with the same tap keeps its place; a newer tap (or another size) moves it.
   */
  take(size: PlaySize, latest?: LatestTap, at?: number): (() => void) | null;
  /** The pill leaves the line (it left the screen, played, or unmounted). */
  forget(latest: LatestTap): void;
  stats(): ReceiveStats;
  /** How full the small share is now, 0..1 (0 without a share): the rest after a received play grows with it (presentation/reactions/receive-rules.ts). */
  load(): number;
  /**
   * The power ladder's share (power-ladder.ts). Plays holding a slot keep it; a larger share hands its new slots to the pills in
   * line. A share of 0 (minimal) drops every received tap of that size, the pills in line leave it, and the plays running stop
   * (onLimits).
   */
  setLimits(limits: Record<PlaySize, number>): void;
  /** Called after each setLimits: a running received play whose size got a share of 0 stops (its pill shows the still). */
  onLimits(listener: (limits: Record<PlaySize, number>) => void): () => void;
  /** A long press waited too long for the big slot and plays as a tap; `downgrades` counts them since the page's budget was made. */
  downgrade(): void;
  downgrades(): number;
}

export function createReceiveBudget(initial: Record<PlaySize, number> = { small: RECEIVE_PLAYS_SMALL, big: RECEIVE_PLAYS_BIG }): ReceiveBudget {
  let limits = { ...initial };
  const s: ReceiveStats = { played: 0, dropped: 0, late: 0, active: { small: 0, big: 0 }, peak: { small: 0, big: 0 } };
  const line: Record<PlaySize, { tap: LatestTap; at: number }[]> = { small: [], big: [] };
  const listeners = new Set<(limits: Record<PlaySize, number>) => void>();
  let downgrades = 0;
  // A slot in use; its release hands it to the first pill in line (still in use), or gives it back to the share. Over a share
  // the power ladder lowered, it is given back.
  const slot = (size: PlaySize) => {
    s.played += 1;
    let mine = true;
    return () => {
      if (!mine) return;
      mine = false;
      const next = s.active[size] <= limits[size] ? line[size].shift()?.tap : undefined;
      if (!next) {
        s.active[size] -= 1;
        return;
      }
      s.late += 1;
      next.play(slot(size));
    };
  };
  const forget = (latest: LatestTap) => {
    line.small = line.small.filter((e) => e.tap !== latest);
    line.big = line.big.filter((e) => e.tap !== latest);
  };
  return {
    take(size, latest, at = 0) {
      if (s.active[size] < limits[size]) {
        s.active[size] += 1;
        s.peak[size] = Math.max(s.peak[size], s.active[size]);
        return slot(size);
      }
      if (!latest || limits[size] === 0) {
        s.dropped += 1;
        return null;
      }
      if (line[size].some((e) => e.tap === latest && e.at === at)) return null;
      forget(latest);
      const after = line[size].findIndex((e) => e.at < at);
      line[size].splice(after < 0 ? line[size].length : after, 0, { tap: latest, at });
      return null;
    },
    forget,
    setLimits(next) {
      limits = { ...next };
      for (const size of ['small', 'big'] as const) {
        if (limits[size] === 0) line[size] = [];
        while (s.active[size] < limits[size] && line[size].length > 0) {
          s.active[size] += 1;
          s.peak[size] = Math.max(s.peak[size], s.active[size]);
          s.late += 1;
          line[size].shift()!.tap.play(slot(size));
        }
      }
      for (const listener of [...listeners]) listener({ ...limits });
    },
    onLimits(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    downgrade: () => { downgrades += 1; },
    downgrades: () => downgrades,
    stats: () => ({ played: s.played, dropped: s.dropped, late: s.late, active: { ...s.active }, peak: { ...s.peak } }),
    load: () => (Number.isFinite(limits.small) && limits.small > 0 ? Math.min(1, s.active.small / limits.small) : 0),
  };
}

export const unlimitedReceiveBudget = (): ReceiveBudget => createReceiveBudget({ small: Infinity, big: Infinity });
