// The page's power ladder (REACTION_POWER_LADDER=1): merges what the machine says (desktop: the main process; web: the battery)
// with the page's own CPU pressure and jank, keeps the level (core/power-ladder.ts) and hands each new level's limits to the page's
// renderer and received share (page-wiring.ts). Each change is an `anim.power` event on the observe stream.
import { PRESSURE_STATES, type PowerSignals, type PressureState } from '@shared/power-signals';
import type { ReactObserver } from '@shared/observe/event';
import type { ReactionRendererFactory } from './core/renderer-factory';
import { createPowerLadder, powerLimits, targetLevel, type PowerLevel } from './core/power-ladder';
import { setPagePowerLimits } from './page-wiring';

/** While the level is under the target, it is checked this often, so it climbs without waiting for a signal to change. */
export const POWER_CHECK_MS = 5_000;
/** The page's jank is the time spent in long animation frames over each window this long. */
export const JANK_WINDOW_MS = 5_000;

type JankThresholds = { powerJankSeriousPct: number; powerJankCriticalPct: number };

/** A window's jank: the percent of it spent in long animation frames, against REACTION_POWER_JANK_*_PCT. */
export function jankState(blockedMs: number, windowMs: number, c: JankThresholds): PressureState {
  const pct = (blockedMs / windowMs) * 100;
  return pct >= c.powerJankCriticalPct ? 'critical' : pct >= c.powerJankSeriousPct ? 'serious' : 'nominal';
}

interface BatteryLike extends EventTarget {
  readonly charging: boolean;
}
interface PressureRecordLike {
  readonly state: PressureState;
}
interface PressureObserverLike {
  observe(source: 'cpu'): Promise<void>;
  disconnect(): void;
}
interface PerformanceObserverLike {
  observe(options: { type: 'long-animation-frame'; buffered?: boolean }): void;
  disconnect(): void;
}

export interface PagePowerDeps {
  /** Desktop: the main process's signals when the page started (`power.current`), so the first workers start at that level. */
  initial?: PowerSignals | null;
  /** Desktop: the main process's signals (the preload's `power.onSignals`); none on the web. */
  onSignals?(listener: (signals: PowerSignals) => void): () => void;
  /** Web: navigator.getBattery, when the browser has it. */
  getBattery?(): Promise<BatteryLike>;
  /** The Compute Pressure API's PressureObserver, when the browser has it. */
  PressureObserver?: new (callback: (records: PressureRecordLike[]) => void) => PressureObserverLike;
  /** A PerformanceObserver that takes `long-animation-frame` (Chrome 123+), for the page's jank. */
  PerformanceObserver?: new (callback: (list: { getEntries(): { duration: number }[] }) => void) => PerformanceObserverLike;
  observer?(): ReactObserver | undefined;
  /** Each level the page takes, and `full` at start: main.tsx shows it on <html data-reaction-power> (the live e2e waits on it). */
  onLevel?(level: PowerLevel, signals: PowerSignals): void;
  now?(): number;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

/** Starts the ladder for this page when REACTION_POWER_LADDER is on; returns its stop. Off, the page stays at full. */
export function startPagePower(factory: ReactionRendererFactory, deps: PagePowerDeps): () => void {
  const c = factory.config;
  if (!c.powerLadder) return () => undefined;
  const now = deps.now ?? (() => Date.now());
  const every = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clear = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const after = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const ladder = createPowerLadder({ upMs: c.powerUpMs, now });
  let machine: PowerSignals = deps.initial ?? {};
  // The page's own readings (CPU pressure, jank), each once it held (see `held`).
  const page: Pick<PowerSignals, 'cpu' | 'jank'> = {};
  // The level's solo (power-ladder.ts) can change while the level stays: minimal from the battery, then the CPU reads critical.
  let solo = false;
  let timer: unknown = null;
  let stopped = false;

  const check = () => {
    if (stopped) return;
    const signals: PowerSignals = { ...machine, ...page };
    const target = targetLevel(signals, c);
    const from = ladder.level();
    const level = ladder.update(target);
    const limits = powerLimits(level, c, signals);
    if (level !== from || limits.solo !== solo) {
      solo = limits.solo;
      setPagePowerLimits(factory, limits);
      deps.observer?.()?.emit('anim.power', { level, from, target, solo, ...signals });
      deps.onLevel?.(level, signals);
    }
    watch(level, target);
  };
  // Only while the level waits to climb: at the target nothing changes until a signal does.
  const watch = (level: PowerLevel, target: PowerLevel) => {
    if (level !== target && timer === null) timer = every(check, POWER_CHECK_MS);
    else if (level === target && timer !== null) {
      clear(timer);
      timer = null;
    }
  };

  deps.onLevel?.(ladder.level(), {});
  // Before the page draws: the renderer and the received share are made on first use and take the limits set here.
  if (deps.initial) check();
  const unsubscribe = deps.onSignals?.((signals) => {
    machine = signals;
    check();
  });
  if (!deps.onSignals && deps.getBattery) {
    deps.getBattery().then((battery) => {
      const read = () => {
        machine = { ...machine, onBattery: !battery.charging };
        check();
      };
      battery.addEventListener('chargingchange', read);
      read();
    }).catch(() => undefined);
  }
  // A page reading counts a worse state only once it held REACTION_POWER_CPU_HOLD_MS (the newest reading then), a better one at
  // once: the app's own start reads serious or critical for a few seconds, and one long frame is not a slow page.
  const holds: (() => void)[] = [];
  const held = (field: 'cpu' | 'jank') => {
    let seen: PressureState | undefined;
    let wait: unknown = null;
    const count = () => {
      wait = null;
      if (seen === page[field]) return;
      page[field] = seen;
      check();
    };
    holds.push(() => {
      if (wait !== null) cancel(wait);
      wait = null;
    });
    return (state: PressureState) => {
      if (state === seen) return;
      seen = state;
      const worse = PRESSURE_STATES.indexOf(seen) > PRESSURE_STATES.indexOf(page[field] ?? 'nominal');
      if (!worse || c.powerCpuHoldMs === 0) {
        if (wait !== null) cancel(wait);
        count();
      } else if (wait === null) {
        wait = after(count, c.powerCpuHoldMs);
      }
    };
  };
  let pressure: PressureObserverLike | null = null;
  if (deps.PressureObserver) {
    const push = held('cpu');
    try {
      pressure = new deps.PressureObserver((records) => {
        const last = records.at(-1);
        if (last) push(last.state);
      });
      // NotSupportedError where the platform has no CPU pressure source: the other signals still work.
      pressure.observe('cpu').catch(() => undefined);
    } catch {
      pressure = null;
    }
  }
  // Jank: each long frame's whole duration (blockingDuration counts only its part over 50 ms, so a 6 ms task that takes 69 ms
  // under 20x throttling would count 19 ms), summed over each window. An idle page shows no long frames, so no jank.
  let frames: PerformanceObserverLike | null = null;
  let jankTimer: unknown = null;
  if (deps.PerformanceObserver) {
    const push = held('jank');
    let blocked = 0;
    try {
      frames = new deps.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) blocked += entry.duration;
      });
      frames.observe({ type: 'long-animation-frame', buffered: false });
      jankTimer = every(() => {
        const ms = blocked;
        blocked = 0;
        push(jankState(ms, JANK_WINDOW_MS, c));
      }, JANK_WINDOW_MS);
    } catch {
      frames = null;
    }
  }
  return () => {
    stopped = true;
    unsubscribe?.();
    pressure?.disconnect();
    frames?.disconnect();
    if (timer !== null) clear(timer);
    timer = null;
    if (jankTimer !== null) clear(jankTimer);
    jankTimer = null;
    for (const dispose of holds) dispose();
  };
}
