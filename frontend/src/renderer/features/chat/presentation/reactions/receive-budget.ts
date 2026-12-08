import { createContext, useContext } from 'react';
import { RECEIVE_PLAYS_BIG, RECEIVE_PLAYS_SMALL } from '@shared/limits';
import type { ReactionRendererFactory } from '@renderer/lib/reaction-anim/core/renderer-factory';
import { benchReceive } from '@renderer/lib/reaction-anim/bench/bench-hooks';
import { useReactionFactory } from './renderer-context';

// The page's share of plays for other members' taps (receiver plays, spec 5.6). The renderer's own cap (40 small, one big group,
// play-book.ts) is shared by the picker's hover loops, my own taps and received ones: a flood of received taps on many messages
// could take all 40 and leave my own taps refused, and every received long press would stop the big play before it. Received
// plays take a slot here first; with none free the play is dropped, never queued (a queued animation is stale by the time it
// plays): the pill is marked played and its count already shows the tap. REACTION_RECEIVE_LIMIT=0 lifts the share (the old behavior).

export type PlaySize = 'small' | 'big';

export interface ReceiveStats {
  played: number;
  dropped: number;
  active: Record<PlaySize, number>;
  peak: Record<PlaySize, number>;
}

export interface ReceiveBudget {
  /** A slot for one received play, or null when the page's share is full. The release frees it once, however often it is called. */
  take(size: PlaySize): (() => void) | null;
  stats(): ReceiveStats;
  /** How full the small share is now, 0..1 (0 without a share): the rest after a received play grows with it (receive-rules.ts). */
  load(): number;
}

export function createReceiveBudget(limits: Record<PlaySize, number> = { small: RECEIVE_PLAYS_SMALL, big: RECEIVE_PLAYS_BIG }): ReceiveBudget {
  const s: ReceiveStats = { played: 0, dropped: 0, active: { small: 0, big: 0 }, peak: { small: 0, big: 0 } };
  return {
    take(size) {
      if (s.active[size] >= limits[size]) {
        s.dropped += 1;
        return null;
      }
      s.played += 1;
      s.active[size] += 1;
      s.peak[size] = Math.max(s.peak[size], s.active[size]);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        s.active[size] -= 1;
      };
    },
    stats: () => ({ played: s.played, dropped: s.dropped, active: { ...s.active }, peak: { ...s.peak } }),
    load: () => (Number.isFinite(limits.small) && limits.small > 0 ? Math.min(1, s.active.small / limits.small) : 0),
  };
}

export const unlimitedReceiveBudget = (): ReceiveBudget => createReceiveBudget({ small: Infinity, big: Infinity });

const pageBudgets = new WeakMap<ReactionRendererFactory, ReceiveBudget>();

/** One budget per page (per factory); the bench reads its stats. */
const pageDefault = (factory: ReactionRendererFactory) => {
  const made = pageBudgets.get(factory);
  if (made) return made;
  const budget = factory.config.receiveLimit ? createReceiveBudget() : unlimitedReceiveBudget();
  benchReceive(budget);
  pageBudgets.set(factory, budget);
  return budget;
};

/** Tests provide their own budget; everyone else gets the page's one. */
export const ReceiveBudgetContext = createContext<ReceiveBudget | null>(null);

export function useReceiveBudget(): ReceiveBudget {
  const factory = useReactionFactory();
  return useContext(ReceiveBudgetContext) ?? pageDefault(factory);
}
