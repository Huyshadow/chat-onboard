import { createContext, useContext, useState } from 'react';

// When another member's tap may play on my pill (receiver plays, spec 5.6), on top of "seen" (usePillSeen.ts) and the page's
// share (lib/reaction-anim/core/receive-budget.ts). All values come from the reaction config (reaction-config.ts); REACTION_SCROLL_RULES=0 and
// REACTION_ADAPTIVE_REST=0 turn them off for an A/B run.
//
//   9b  scroll gate   no new play while the thread scrolls at SPEED_LIMIT px/s or faster; plays may start SETTLE ms after the last
//                     fast scroll event. A slow reading scroll never closes the gate.
//   9c  dwell         half of the pill on screen DWELL ms without a break, counted from when it was seen or from when the scroll got
//                     slow, whichever is later: the dwell and the settle run at the same time, not one after the other.
//       stagger       the pills that may play start one at a time, START_STAGGER ms apart (a page-wide queue): the plays held back by a
//                     fast scroll fan out when it stops instead of all starting in the same frame. A turn that starts nothing passes at once.
//   19  off screen    a running received play whose pill is fully off screen OFFSCREEN_STOP ms stops; its slot is freed, it never replays.
//   18  rest          after a received play ends, the pill rests restMs(): REST_MIN when the workers are calm, up to the most
//                     (REACTION_RECEIVE_COOLDOWN_MS) when they are busy or the page's share is nearly full, linear between.

/** When a pill seen since `seenSince` may start a play (9b + 9c). `lastFastAt` is -Infinity when nothing scrolled fast. */
export function playableAt(seenSince: number, lastFastAt: number, dwellMs: number, settleMs: number): number {
  return Math.max(Math.max(seenSince, lastFastAt) + dwellMs, lastFastAt + settleMs);
}

export interface RestLoad {
  /** The renderer's drawing load now, 0..1 (RendererStats.busy). */
  busy: number;
  /** The page's small received share in use now, 0..1 (ReceiveBudget.load). */
  budget: number;
}

export interface RestRule { minMs: number; maxMs: number; busyThreshold: number; budgetThreshold: number }

/** The rest after a received play ends (18): `minMs` with no load, `maxMs` at either threshold or above, linear between. maxMs 0 = no rest. */
export function restMs(load: RestLoad, rule: RestRule): number {
  if (rule.maxMs <= 0) return 0;
  const min = Math.min(rule.minMs, rule.maxMs);
  const f = Math.min(1, Math.max(0, load.busy / rule.busyThreshold, load.budget / rule.budgetThreshold));
  return Math.round(min + (rule.maxMs - min) * f);
}

export interface ScrollGate {
  /** The time of the last scroll event at the speed limit or above; -Infinity when there was none. */
  lastFastAt(): number;
  /** One scroll step of `px` on one scroll box, `dtMs` after its previous step. */
  step(px: number, dtMs: number, at: number): void;
  dispose(): void;
}

// A scroll event comes at most once a frame: two steps closer than that are measured over one frame.
const FRAME_MS = 16;

/**
 * The page's scroll speed. Every scroll on the page (any scroll box, capture phase, passive) is measured against that box's previous
 * scroll event: distance over time. Only the time of the last fast step is kept; the pills read it when they would start a play,
 * so a scroll costs no React work.
 */
export function createScrollGate(speedLimitPxS: number, root: Document | null = typeof document === 'undefined' ? null : document, now = () => Date.now()): ScrollGate {
  let lastFast = -Infinity;
  const last = new WeakMap<object, { top: number; left: number; at: number }>();
  const gate: ScrollGate = {
    lastFastAt: () => lastFast,
    step(px, dtMs, at) {
      if ((Math.abs(px) * 1000) / Math.max(FRAME_MS, dtMs) >= speedLimitPxS) lastFast = at;
    },
    dispose: () => root?.removeEventListener('scroll', onScroll, { capture: true }),
  };
  const onScroll = (event: Event) => {
    const target = event.target as Partial<Element> | null;
    const box = target && typeof target.scrollTop === 'number' ? (target as Element) : root?.scrollingElement;
    if (!box) return;
    const at = now();
    const prev = last.get(box);
    last.set(box, { top: box.scrollTop, left: box.scrollLeft, at });
    if (prev) gate.step(Math.hypot(box.scrollTop - prev.top, box.scrollLeft - prev.left), at - prev.at, at);
  };
  root?.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return gate;
}

/** Tests provide their own gate; everyone else gets the page's one (ReceiveRules.gate, one per speed limit, made on first use). */
export const ScrollGateContext = createContext<ScrollGate | null>(null);

export function useScrollGate(speedLimitPxS: number): ScrollGate {
  const provided = useContext(ScrollGateContext);
  const rules = useReceiveRules();
  return provided ?? rules.gate(speedLimitPxS);
}

export interface StartPacer {
  /**
   * Runs `start` at this pill's turn: at once when the last play started `staggerMs` ago or more, else after the turns asked before it.
   * `start` says whether it started a play; a turn that started nothing (refused, stale, held back again) lets the next run at once.
   * The returned function gives the turn up (the pill left the screen or its tap changed).
   */
  request(start: () => boolean): () => void;
}

/** The page's queue of received-play starts (stagger). One timer at most, for the head of the queue. */
export function createStartPacer(staggerMs: number, now = () => Date.now()): StartPacer {
  let lastStart = -Infinity;
  const queue: { start: () => boolean }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drain = () => {
    timer = undefined;
    while (queue.length > 0) {
      const wait = lastStart + staggerMs - now();
      if (wait > 0) {
        timer = setTimeout(drain, wait);
        return;
      }
      const turn = queue.shift()!;
      if (turn.start()) lastStart = now();
    }
  };
  return {
    request(start) {
      const turn = { start };
      queue.push(turn);
      if (timer === undefined) drain();
      return () => {
        const i = queue.indexOf(turn);
        if (i >= 0) queue.splice(i, 1);
      };
    },
  };
}

/** Tests provide their own pacer; everyone else gets the page's one (ReceiveRules.pacer, one per stagger, made on first use). */
export const StartPacerContext = createContext<StartPacer | null>(null);

export function useStartPacer(staggerMs: number): StartPacer {
  const provided = useContext(StartPacerContext);
  const rules = useReceiveRules();
  return provided ?? rules.pacer(staggerMs);
}

/** The page's scroll gates and start pacers: one gate per speed limit and one pacer per stagger, made on first use. The page entry makes one set. */
export interface ReceiveRules {
  gate(speedLimitPxS: number): ScrollGate;
  pacer(staggerMs: number): StartPacer;
}

export function createReceiveRules(): ReceiveRules {
  const gates = new Map<number, ScrollGate>();
  const pacers = new Map<number, StartPacer>();
  return {
    gate(speedLimitPxS) {
      let gate = gates.get(speedLimitPxS);
      if (!gate) {
        gate = createScrollGate(speedLimitPxS);
        gates.set(speedLimitPxS, gate);
      }
      return gate;
    },
    pacer(staggerMs) {
      let pacer = pacers.get(staggerMs);
      if (!pacer) {
        pacer = createStartPacer(staggerMs);
        pacers.set(staggerMs, pacer);
      }
      return pacer;
    },
  };
}

/** Provided by the page entry. Without a provider (a test that renders one pill) each component gets a set of its own. */
export const ReceiveRulesContext = createContext<ReceiveRules | null>(null);

function useReceiveRules(): ReceiveRules {
  const provided = useContext(ReceiveRulesContext);
  const [own] = useState(() => (provided ? null : createReceiveRules()));
  return provided ?? own!;
}
