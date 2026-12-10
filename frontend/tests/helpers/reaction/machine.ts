import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seriesDir } from './series';

// The machine's load during a measured window, from the run's series/machine.ndjson (scripts/okr/machine-sampler.mjs, one row a
// second). An fps check that misses its bar only on seconds when the machine was saturated is "not valid: machine busy": the app's
// frames waited for a core (its compositor, GPU process, the WindowServer), which the page's own probes cannot see. A slow second
// on a machine with room left is the app's, and stays a fail. Long tasks are always the app's own code and are never excused.

/** A second counts as saturated when this share of all cores was busy, or when the load (threads running or waiting, the disk
 *  included) was at least MACHINE_LOAD_PER_CORE x the core count: Spotlight indexing a fresh build keeps the CPU at 30% and load at 14. */
export const MACHINE_BUSY_PCT = 85;
export const MACHINE_LOAD_PER_CORE = 1.5;

interface MachineRow { at: number; busy: number; load1: number; cores?: number; top: [string, number][] }

const saturated = (r: MachineRow) => r.busy >= MACHINE_BUSY_PCT || (r.cores !== undefined && r.load1 >= MACHINE_LOAD_PER_CORE * r.cores);

export interface MachineVerdict {
  /** Every slow second fell on a saturated machine (and there was at least one slow second). */
  busy: boolean;
  /** One line for the check's `measured` text. */
  text: string;
}

const rows = (): MachineRow[] => {
  const file = join(seriesDir(), 'machine.ndjson');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as MachineRow);
};

/**
 * The machine during the window that began at `startWall` (Date.now()) and gave the 1 s `fps` windows: per second, the row taken at
 * the end of that second (the sampler's busy % covers the second before its row). `fpsMin` is the check's bar.
 */
export function machineDuring(startWall: number, fps: readonly number[], fpsMin: number): MachineVerdict {
  const all = rows();
  const endWall = startWall + fps.length * 1000;
  const inside = all.filter((r) => r.at > startWall && r.at <= endWall + 1000);
  if (inside.length === 0) return { busy: false, text: 'machine: not sampled' };
  const at = (second: number) => {
    const t = startWall + (second + 1) * 1000;
    return inside.reduce((b, r) => (Math.abs(r.at - t) < Math.abs(b.at - t) ? r : b));
  };
  const slow = fps.map((f, i) => ({ f, i })).filter((s) => s.f < fpsMin);
  const slowBusy = slow.filter((s) => saturated(at(s.i)));
  const avg = Math.round(inside.reduce((a, r) => a + r.busy, 0) / inside.length);
  const max = Math.max(...inside.map((r) => r.busy));
  const load = Math.max(...inside.map((r) => r.load1));
  // The busiest processes over the window: each name's %cpu averaged over the rows (100 = one core).
  const sum = new Map<string, number>();
  for (const r of inside) for (const [n, p] of r.top) sum.set(n, (sum.get(n) ?? 0) + p);
  const top = [...sum].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, p]) => `${n} ${Math.round(p / inside.length)}%`).join(', ');
  const slowText = slow.length ? `; slow seconds ${slow.map((s) => `s${s.i + 1} ${s.f} fps @ cores ${at(s.i).busy}% load ${at(s.i).load1}`).join(', ')}` : '';
  return {
    busy: slow.length > 0 && slowBusy.length === slow.length,
    text: `machine: all cores ${avg}% busy on average, ${max}% at most, load ${load}; busiest ${top}${slowText}`,
  };
}
