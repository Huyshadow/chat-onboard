import type { PowerSignals, PressureState } from '@shared/power-signals';

// What the machine says about power, heat and memory, for the page's reaction power ladder (REACTION_POWER_LADDER=1). Electron
// has no Low Power Mode / Battery Saver flag and no memory pressure event (research: reports/Battery and memory pressure
// handling.md), so Low Power Mode is read from `pmset -g` on macOS and the memory is polled. Windows Battery Saver is not read.

/** powerMonitor, as this needs it (compose/windows.ts adapts Electron's). */
export interface PowerMonitorPort {
  isOnBatteryPower(): boolean;
  /** macOS only; undefined elsewhere. */
  thermalState(): string | undefined;
  subscribe(handlers: { battery(onBattery: boolean): void; thermal(state: string): void; speedLimit(limit: number): void }): void;
}

/** process.getSystemMemoryInfo(), in KB: `available` on Linux, `fileBacked` / `purgeable` on macOS. */
export interface SystemMemory {
  total: number;
  free: number;
  available?: number;
  fileBacked?: number;
  purgeable?: number;
}

export interface PowerSignalsDeps {
  monitor: PowerMonitorPort;
  memory(): SystemMemory;
  /** macOS: Low Power Mode from `pmset -g`; undefined when unknown (other OSes, pmset failed). */
  lowPowerMode?(): Promise<boolean | undefined>;
  /** How long after an out-of-memory renderer crash `recentOom` stays set (REACTION_POWER_OOM_MS). */
  oomMs: number;
  onChange(signals: PowerSignals): void;
  setInterval(fn: () => void, ms: number): { unref?(): unknown };
  setTimeout(fn: () => void, ms: number): { unref?(): unknown };
}

export const MEMORY_POLL_MS = 10_000;
export const LOW_POWER_POLL_MS = 30_000;

const THERMAL: readonly string[] = ['unknown', 'nominal', 'fair', 'serious', 'critical'];

/** Memory the OS can hand out now, percent of the total, whole numbers (a 10 s poll does not need more). */
export function freeMemPct(m: SystemMemory): number | undefined {
  if (!(m.total > 0)) return undefined;
  // macOS keeps free memory near zero on purpose: file cache and purgeable pages are handed out on demand.
  const avail = m.available ?? m.free + (m.fileBacked ?? 0) + (m.purgeable ?? 0);
  return Math.max(0, Math.min(100, Math.round((avail / m.total) * 100)));
}

/** `pmset -g` prints ` lowpowermode         1` on Macs that have the mode. */
export function parseLowPowerMode(pmset: string): boolean | undefined {
  const m = /^\s*lowpowermode\s+(\d)\s*$/m.exec(pmset);
  return m ? m[1] === '1' : undefined;
}

export interface PowerSignalsSource {
  current(): PowerSignals;
  /** The window's renderer died out of memory: `recentOom` for oomMs. */
  markOom(): void;
}

export function createPowerSignals(deps: PowerSignalsDeps): PowerSignalsSource {
  let signals: PowerSignals = {};
  let sent = '';
  let oomGen = 0;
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
    const pct = memoryPct();
    if (pct !== undefined) set({ freeMemPct: pct });
  };
  const readLowPower = () => {
    deps.lowPowerMode?.().then((on) => set({ lowPowerMode: on }), () => undefined);
  };

  set({ onBattery: deps.monitor.isOnBatteryPower(), thermal: thermal(deps.monitor.thermalState()), freeMemPct: memoryPct() });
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
      set({ recentOom: true });
      const gen = ++oomGen;
      deps.setTimeout(() => {
        if (gen === oomGen) set({ recentOom: undefined });
      }, deps.oomMs).unref?.();
    },
  };
}
