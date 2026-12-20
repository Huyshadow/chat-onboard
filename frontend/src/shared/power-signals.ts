import { z } from 'zod';

// What the machine says about power, heat and memory, for the reaction power ladder (REACTION_POWER_LADDER, power-ladder.ts).
// Desktop: the main process reads powerMonitor, `pmset -g` (macOS Low Power Mode) and the system memory, and sends the page this
// whenever a field changes (event `power:signals`). The page adds its own CPU pressure (PressureObserver) and jank (long animation
// frames); the web build has only those and navigator.getBattery(). A field left out is unknown and never lowers the level.

export const PRESSURE_STATES = ['nominal', 'fair', 'serious', 'critical'] as const;
export type PressureState = (typeof PRESSURE_STATES)[number];

export const PowerSignalsWire = z.object({
  onBattery: z.boolean().optional(),
  /** macOS Low Power Mode (`pmset -g` lowpowermode 1). */
  lowPowerMode: z.boolean().optional(),
  /** powerMonitor thermal state (macOS only). */
  thermal: z.enum(['unknown', ...PRESSURE_STATES]).optional(),
  /** powerMonitor speed-limit-change: the CPU's speed limit in percent; under 100 the OS is throttling it (macOS, Windows). */
  speedLimit: z.number().min(0).max(100).optional(),
  /** Memory the OS can hand out now, percent of the total. */
  freeMemPct: z.number().min(0).max(100).optional(),
  /** How many times the window's renderer died out of memory in the last REACTION_POWER_OOM_MS (1 = reduced, 2 or more = minimal). */
  recentOoms: z.number().int().min(0).max(1_000).optional(),
  /** Compute Pressure ('cpu'), read in the page. */
  cpu: z.enum(PRESSURE_STATES).optional(),
  /** The page's own jank: time in long animation frames per 5 s window, read in the page (sees DevTools CPU throttling; `cpu` does not). */
  jank: z.enum(PRESSURE_STATES).optional(),
}).strict();
export type PowerSignals = z.infer<typeof PowerSignalsWire>;
