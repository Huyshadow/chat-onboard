import cpuBurnWorkerUrl from './cpu-burn.worker.ts?worker&url';
import { trustedWorkerUrl } from './trusted-worker';

// Manual stress tests from the Settings popover, to watch the reactions under load by hand. Only a REACTION_BENCH=1 build
// bundles this module; a shipped build gets stress.off.ts (vite.paths.config.ts rendererAliases) and shows no buttons.

const WORKERS_PER_CORE = 2;

/** "CPU off": every core spins for `ms` (the main thread too gets starved of a core), so only what the GPU compositor
 * draws keeps moving. Two workers per core: with only one each, the OS scheduler leaves about a core idle. Resolves when
 * every worker is done. */
async function burnAllCores(ms: number): Promise<void> {
  const until = Date.now() + ms;
  const cores = globalThis.navigator?.hardwareConcurrency || 4;
  await Promise.all(
    Array.from({ length: cores * WORKERS_PER_CORE }, () => new Promise<void>((resolve) => {
      const worker = new Worker(trustedWorkerUrl(cpuBurnWorkerUrl), { type: 'module' });
      const done = () => { worker.terminate(); resolve(); };
      worker.onmessage = done;
      worker.onerror = done;
      worker.postMessage({ until });
    })),
  );
}

/** "Main thread block": one synchronous busy loop of `ms` on the main thread (a single long task). */
function freezeMainThread(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* spin */ }
}

export interface StressTests {
  burnAllCores(ms: number): Promise<void>;
  freezeMainThread(ms: number): void;
}

export const stressTests: StressTests | null = { burnAllCores, freezeMainThread };
