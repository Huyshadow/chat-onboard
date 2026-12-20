import { RECEIVE_PLAYS_BIG, RECEIVE_PLAYS_SMALL } from '@shared/limits';
import type { PowerSignals } from '@shared/power-signals';
import type { ReactionConfig } from '@shared/reaction-config';
import { SMALL_CAP } from './renderer';
import { MAX_LOADED } from '../workers/lottie-player';

// How hard the reaction animations may work (REACTION_POWER_LADDER=1; off by default). Three levels:
//   full     everything as configured
//   reduced  fewer received plays at once, a lower small cap, fewer clips kept loaded per worker, picker hover clips still
//   minimal  received taps show the still (their count still grows), my own taps play under a small cap, the workers added
//            under load are stopped as soon as they are idle (only stopping a worker gives its wasm heap back); when the CPU or
//            the page's jank is what reads critical, only one of my plays at a time (a tap or a long press, the newest wins)
// The level drops at once to the worst any signal asks for and climbs one step at a time after REACTION_POWER_UP_MS of
// better signals. A change only touches plays that start after it; a play already running ends as it would.

export const POWER_LEVELS = ['minimal', 'reduced', 'full'] as const;
export type PowerLevel = (typeof POWER_LEVELS)[number];

const rank = (level: PowerLevel): number => POWER_LEVELS.indexOf(level);
const worst = (a: PowerLevel, b: PowerLevel): PowerLevel => (rank(a) <= rank(b) ? a : b);

type Thresholds = Pick<ReactionConfig, 'powerOnBattery' | 'powerMemReducedPct' | 'powerMemMinimalPct'>;

/** The worst level any known signal asks for. */
export function targetLevel(s: PowerSignals, t: Thresholds): PowerLevel {
  let level: PowerLevel = 'full';
  const at = (when: boolean, l: PowerLevel) => {
    if (when) level = worst(level, l);
  };
  at(s.onBattery === true, t.powerOnBattery);
  at(s.lowPowerMode === true, 'minimal');
  // Apple's thermal guidance: fair = put off what can wait, serious = cut animations.
  at(s.thermal === 'fair', 'reduced');
  at(s.thermal === 'serious' || s.thermal === 'critical', 'minimal');
  at(s.speedLimit !== undefined && s.speedLimit < 100, 'reduced');
  at(s.speedLimit !== undefined && s.speedLimit < 50, 'minimal');
  at(s.freeMemPct !== undefined && s.freeMemPct < t.powerMemReducedPct, 'reduced');
  at(s.freeMemPct !== undefined && s.freeMemPct < t.powerMemMinimalPct, 'minimal');
  // One out-of-memory crash: start the reloaded page lighter; a second one while the first still counts: as light as it goes.
  at((s.recentOoms ?? 0) >= 1, 'reduced');
  at((s.recentOoms ?? 0) >= 2, 'minimal');
  at(s.cpu === 'serious', 'reduced');
  at(s.cpu === 'critical', 'minimal');
  at(s.jank === 'serious', 'reduced');
  at(s.jank === 'critical', 'minimal');
  return level;
}

export interface PowerLadder {
  level(): PowerLevel;
  /** The target now (call it again as time passes); the level after it. */
  update(target: PowerLevel): PowerLevel;
}

export function createPowerLadder(opts: { upMs: number; now: () => number }): PowerLadder {
  let level: PowerLevel = 'full';
  // Since when the target has been better than the level; null while it is not.
  let calmSince: number | null = null;
  return {
    level: () => level,
    update(target) {
      const now = opts.now();
      if (rank(target) <= rank(level)) {
        level = target;
        calmSince = null;
        return level;
      }
      calmSince ??= now;
      if (now - calmSince >= opts.upMs) {
        level = POWER_LEVELS[rank(level) + 1]!;
        // The next step waits a full upMs again.
        calmSince = now;
      }
      return level;
    },
  };
}

/**
 * What one level allows: the page's received share, the renderer's small cap, clips kept loaded per worker, whether the pool may grow,
 * whether picker hover clips play, and `solo` (one animation at a time: decorators/power-limit-renderer.ts).
 */
export interface PowerLimits {
  receive: { small: number; big: number };
  smallCap: number;
  maxLoaded: number;
  addWorkers: boolean;
  hover: boolean;
  solo: boolean;
}

type LimitKeys = Pick<ReactionConfig, 'receiveLimit' | 'powerReducedShare' | 'powerReducedSmallCap' | 'powerReducedLoaded' | 'powerMinimalSmallCap' | 'powerMinimalLoaded'>;

/** `signals`: the ones that set the level; minimal from a critical CPU or jank is also solo. */
export function powerLimits(level: PowerLevel, c: LimitKeys, signals: PowerSignals = {}): PowerLimits {
  // REACTION_RECEIVE_LIMIT=0 (no share) stays without one until minimal, which shows received taps as stills either way.
  const small = c.receiveLimit ? RECEIVE_PLAYS_SMALL : Infinity;
  const big = c.receiveLimit ? RECEIVE_PLAYS_BIG : Infinity;
  if (level === 'minimal') {
    const solo = signals.cpu === 'critical' || signals.jank === 'critical';
    return { receive: { small: 0, big: 0 }, smallCap: c.powerMinimalSmallCap, maxLoaded: c.powerMinimalLoaded, addWorkers: false, hover: false, solo };
  }
  if (level === 'reduced') {
    return {
      receive: { small: Math.min(small, c.powerReducedShare), big }, smallCap: c.powerReducedSmallCap, maxLoaded: c.powerReducedLoaded, addWorkers: true,
      hover: false, solo: false,
    };
  }
  return { receive: { small, big }, smallCap: SMALL_CAP, maxLoaded: MAX_LOADED, addWorkers: true, hover: true, solo: false };
}
