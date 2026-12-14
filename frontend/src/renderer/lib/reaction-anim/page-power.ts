// The page's power ladder (REACTION_POWER_LADDER=1): merges what the machine says (desktop: the main process; web: the battery)
// with the page's own CPU pressure, keeps the level (core/power-ladder.ts) and hands each new level's limits to the page's
// renderer and received share (page-wiring.ts). Each change is an `anim.power` event on the observe stream.
import { PRESSURE_STATES, type PowerSignals, type PressureState } from '@shared/power-signals';
import type { ReactObserver } from '@shared/observe/event';
import type { ReactionRendererFactory } from './core/renderer-factory';
import { createPowerLadder, powerLimits, targetLevel, type PowerLevel } from './core/power-ladder';
import { setPagePowerLimits } from './page-wiring';

/** While the level is under the target, it is checked this often, so it climbs without waiting for a signal to change. */
export const POWER_CHECK_MS = 5_000;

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

export interface PagePowerDeps {
  /** Desktop: the main process's signals when the page started (`power.current`), so the first workers start at that level. */
  initial?: PowerSignals | null;
  /** Desktop: the main process's signals (the preload's `power.onSignals`); none on the web. */
  onSignals?(listener: (signals: PowerSignals) => void): () => void;
  /** Web: navigator.getBattery, when the browser has it. */
  getBattery?(): Promise<BatteryLike>;
  /** The Compute Pressure API's PressureObserver, when the browser has it. */
  PressureObserver?: new (callback: (records: PressureRecordLike[]) => void) => PressureObserverLike;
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
  let cpu: PressureState | undefined;
  // A worse CPU state waiting out REACTION_POWER_CPU_HOLD_MS before it counts; null while none waits.
  let cpuWait: unknown = null;
  let timer: unknown = null;
  let stopped = false;

  const check = () => {
    if (stopped) return;
    const signals: PowerSignals = cpu ? { ...machine, cpu } : machine;
    const target = targetLevel(signals, c);
    const from = ladder.level();
    const level = ladder.update(target);
    if (level !== from) {
      setPagePowerLimits(factory, powerLimits(level, c));
      deps.observer?.()?.emit('anim.power', { level, from, target, ...signals });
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
  let pressure: PressureObserverLike | null = null;
  if (deps.PressureObserver) {
    try {
      // The app's own start reads serious or critical for a few seconds: a worse state counts only once it held
      // REACTION_POWER_CPU_HOLD_MS (the newest reading then), a better one at once.
      let seen: PressureState | undefined;
      const count = () => {
        cpuWait = null;
        if (seen === cpu) return;
        cpu = seen;
        check();
      };
      pressure = new deps.PressureObserver((records) => {
        const last = records.at(-1);
        if (!last || last.state === seen) return;
        seen = last.state;
        const worse = PRESSURE_STATES.indexOf(seen) > PRESSURE_STATES.indexOf(cpu ?? 'nominal');
        if (!worse || c.powerCpuHoldMs === 0) {
          if (cpuWait !== null) cancel(cpuWait);
          count();
        } else if (cpuWait === null) {
          cpuWait = after(count, c.powerCpuHoldMs);
        }
      });
      // NotSupportedError where the platform has no CPU pressure source: the other signals still work.
      pressure.observe('cpu').catch(() => undefined);
    } catch {
      pressure = null;
    }
  }
  return () => {
    stopped = true;
    unsubscribe?.();
    pressure?.disconnect();
    if (timer !== null) clear(timer);
    timer = null;
    if (cpuWait !== null) cancel(cpuWait);
    cpuWait = null;
  };
}
