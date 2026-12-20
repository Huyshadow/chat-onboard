import type { PowerSignals, PressureState } from '@shared/power-signals';

// What the machine says about power, heat and memory, for the page's reaction power ladder (REACTION_POWER_LADDER=1). Electron
// has no Low Power Mode / Battery Saver flag and no memory pressure event (research: reports/Battery and memory pressure
// handling.md), so Low Power Mode is read from `pmset -g` on macOS and the memory is polled. Windows Battery Saver is not read.
// macOS memory comes from `sysctl kern.memorystatus_level`, the free percent `memory_pressure` prints: getSystemMemoryInfo has no
// inactive pages there, and free + file-backed + purgeable read 11 % on a Mac that had 43 % free.

/** powerMonitor, as this needs it (compose/windows.ts adapts Electron's). */
export interface PowerMonitorPort {
  isOnBatteryPower(): boolean;
  /** macOS only; undefined elsewhere. */
  thermalState(): string | undefined;
  subscribe(handlers: { battery(onBattery: boolean): void; thermal(state: string): void; speedLimit(limit: number): void }): void;
}

/** process.getSystemMemoryInfo(), in KB. On Windows `free` is the available physical memory (standby cache included). */
export interface SystemMemory {
  total: number;
  free: number;
}

export interface PowerSignalsDeps {
  monitor: PowerMonitorPort;
  memory(): SystemMemory;
  /** macOS: the free percent from `sysctl -n kern.memorystatus_level`, read instead of memory(); undefined when it failed. */
  memoryLevel?(): Promise<number | undefined>;
  /** macOS: Low Power Mode from `pmset -g`; undefined when unknown (other OSes, pmset failed). */
  lowPowerMode?(): Promise<boolean | undefined>;
  /** How long an out-of-memory renderer crash counts in `recentOoms` (REACTION_POWER_OOM_MS). */
  oomMs: number;
  onChange(signals: PowerSignals): void;
  setInterval(fn: () => void, ms: number): { unref?(): unknown };
  setTimeout(fn: () => void, ms: number): { unref?(): unknown };
}

// The design's poll: battery, heat and the CPU speed limit come as events, memory and Low Power Mode are read every 60 s (and at start).
export const MEMORY_POLL_MS = 60_000;
export const LOW_POWER_POLL_MS = 60_000;

const THERMAL: readonly string[] = ['unknown', 'nominal', 'fair', 'serious', 'critical'];

/** Memory the OS can hand out now, percent of the total, whole numbers (a 60 s poll does not need more). Not for macOS (memoryLevel). */
export function freeMemPct(m: SystemMemory): number | undefined {
  if (!(m.total > 0)) return undefined;
  return Math.max(0, Math.min(100, Math.round((m.free / m.total) * 100)));
}

/** `sysctl -n kern.memorystatus_level` prints the free percent, e.g. `43`. */
export function parseMemoryLevel(out: string): number | undefined {
  const m = /^\s*(\d{1,3})\s*$/.exec(out);
  const pct = m ? Number(m[1]) : NaN;
  return pct >= 0 && pct <= 100 ? pct : undefined;
}

/** `pmset -g` prints ` lowpowermode         1` on Macs that have the mode. */
export function parseLowPowerMode(pmset: string): boolean | undefined {
  const m = /^\s*lowpowermode\s+(\d)\s*$/m.exec(pmset);
  return m ? m[1] === '1' : undefined;
}

export interface PowerSignalsSource {
  current(): PowerSignals;
  /** The window's renderer died out of memory: one more in `recentOoms`, for oomMs. */
  markOom(): void;
}

export function createPowerSignals(deps: PowerSignalsDeps): PowerSignalsSource {
  let signals: PowerSignals = {};
  let sent = '';
  let ooms = 0;
  const set = (patch: PowerSignals) => {
    const next: PowerSignals = { ...signals, ...patch };
    for (const key of Object.keys(next) as (keyof PowerSignals)[]) if (next[key] === undefined) delete next[key];
    signals = next;
    const text = JSON.stringify(signals);
    if (text === sent) return;
    sent = text;
    deps.onChange(signals);
  };
  const thermal = (state: string | undefined): PowerSignals['thermal'] =>
    state !== undefined && THERMAL.includes(state) ? (state as PressureState | 'unknown') : undefined;
  // A failed reading leaves the last one standing.
  const memoryPct = (): number | undefined => {
    try {
      return freeMemPct(deps.memory());
    } catch {
      return undefined;
    }
  };
  const readMemory = () => {
    if (deps.memoryLevel) {
      deps.memoryLevel().then((pct) => { if (pct !== undefined) set({ freeMemPct: pct }); }, () => undefined);
      return;
    }
    const pct = memoryPct();
    if (pct !== undefined) set({ freeMemPct: pct });
  };
  const readLowPower = () => {
    deps.lowPowerMode?.().then((on) => set({ lowPowerMode: on }), () => undefined);
  };

  set({ onBattery: deps.monitor.isOnBatteryPower(), thermal: thermal(deps.monitor.thermalState()), ...(!deps.memoryLevel && { freeMemPct: memoryPct() }) });
  if (deps.memoryLevel) readMemory();
  deps.monitor.subscribe({
    battery: (onBattery) => set({ onBattery }),
    // Electron says the same state may come again; set() sends only a change.
    thermal: (state) => set({ thermal: thermal(state) }),
    speedLimit: (limit) => set({ speedLimit: Math.max(0, Math.min(100, limit)) }),
  });
  deps.setInterval(readMemory, MEMORY_POLL_MS).unref?.();
  if (deps.lowPowerMode) {
    readLowPower();
    deps.setInterval(readLowPower, LOW_POWER_POLL_MS).unref?.();
  }
  return {
    current: () => signals,
    markOom() {
      ooms += 1;
      set({ recentOoms: ooms });
      deps.setTimeout(() => {
        ooms -= 1;
        set({ recentOoms: ooms > 0 ? ooms : undefined });
      }, deps.oomMs).unref?.();
    },
  };
}
