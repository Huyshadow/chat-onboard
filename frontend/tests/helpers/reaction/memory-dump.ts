import type { TraceEvent } from './bench-measures';

// One Chromium memory dump (trace category disabled-by-default-memory-infra, `Tracing.requestMemoryDump`) read into the bench's
// memory measures. It is the only reading that sees every process and every worker: each process's private footprint (what the OS
// charges it, the "Memory footprint" of Chrome's task manager) and, inside the renderer, the V8 heap of the page and of each worker
// isolate. The page's own JS heap (CDP JSHeapUsedSize) leaves out the workers, canvases, GPU buffers and wasm memory; this does not.

export interface MemoryDump {
  /** Private footprint of every process of the browser or app, MB. */
  footprintMb: number;
  rendererFootprintMb: number;
  gpuFootprintMb: number;
  browserFootprintMb: number;
  /** V8 heap (committed) of the page's main thread, and of all its worker isolates together, MB. */
  v8MainMb: number | null;
  v8WorkersMb: number | null;
  workerIsolates: number;
  /** Blink's garbage-collected heap (DOM and other Blink objects), main + workers, MB. */
  blinkMb: number | null;
  /** ArrayBuffer backing stores (decoded frames, wasm copies), MB. */
  arrayBufferMb: number | null;
}

type Attr = { value?: string };
type Allocators = Record<string, { attrs?: Record<string, Attr> }>;
type Dump = { process_totals?: { private_footprint_bytes?: string }; allocators?: Allocators };

const MB = 1_048_576;
const r1 = (bytes: number) => Math.round((bytes / MB) * 10) / 10;
const hex = (a: Attr | undefined) => (a?.value === undefined ? undefined : parseInt(a.value, 16));

/** Process name (trace metadata) -> kind. Chromium and Electron name the renderer "Renderer" and the GPU process "GPU Process". */
function kindOf(name: string | undefined): 'renderer' | 'gpu' | 'browser' | 'other' {
  if (!name) return 'other';
  if (/renderer/i.test(name)) return 'renderer';
  if (/gpu/i.test(name)) return 'gpu';
  if (/browser/i.test(name)) return 'browser';
  return 'other';
}

/** The dump's measures; null when the trace holds no dump with a footprint (the category was refused, or the dump failed). */
export function parseMemoryDump(events: readonly TraceEvent[]): MemoryDump | null {
  const names = new Map<number, string>();
  for (const e of events) if (e.ph === 'M' && e.name === 'process_name') names.set(e.pid, String((e.args as { name?: unknown })?.name ?? ''));

  // One process's totals and its allocators come as separate 'v' events of the same dump: merged by pid.
  const footprint = new Map<number, number>();
  const allocators = new Map<number, Allocators>();
  for (const e of events) {
    if (e.ph !== 'v') continue;
    const d = (e.args as { dumps?: Dump } | undefined)?.dumps;
    const fp = hex({ value: d?.process_totals?.private_footprint_bytes });
    if (fp !== undefined && Number.isFinite(fp)) footprint.set(e.pid, fp);
    if (d?.allocators) allocators.set(e.pid, { ...allocators.get(e.pid), ...d.allocators });
  }
  if (footprint.size === 0) return null;

  const byKind = { renderer: 0, gpu: 0, browser: 0, other: 0 };
  let total = 0;
  for (const [pid, b] of footprint) {
    byKind[kindOf(names.get(pid))] += b;
    total += b;
  }

  // Heaps live in the renderer(s); summed over all of them (the bench has one page, the desktop one window).
  let v8Main: number | null = null;
  let v8Workers: number | null = null;
  let blink: number | null = null;
  let arrayBuffer: number | null = null;
  const isolates = new Set<string>();
  // A dumped allocator with no `size` is empty (an unused partition writes only its counters): 0. One not in the dump stays null.
  const add = (acc: number | null, a: Allocators, key: string) => (a[key] ? (acc ?? 0) + (hex(a[key].attrs?.size) ?? 0) : acc);
  for (const [pid, a] of allocators) {
    if (kindOf(names.get(pid)) !== 'renderer') continue;
    v8Main = add(v8Main, a, 'v8/main/heap');
    v8Workers = add(v8Workers, a, 'v8/workers/heap');
    blink = add(blink, a, 'blink_gc');
    arrayBuffer = add(arrayBuffer, a, 'partition_alloc/partitions/array_buffer');
    for (const k of Object.keys(a)) {
      const m = /^v8\/workers\/[^/]+\/(isolate_0x[0-9A-Fa-f]+)$/.exec(k);
      if (m) isolates.add(`${pid}:${m[1]}`);
    }
  }

  return {
    footprintMb: r1(total),
    rendererFootprintMb: r1(byKind.renderer),
    gpuFootprintMb: r1(byKind.gpu),
    browserFootprintMb: r1(byKind.browser),
    v8MainMb: v8Main === null ? null : r1(v8Main),
    v8WorkersMb: v8Workers === null ? null : r1(v8Workers),
    workerIsolates: isolates.size,
    blinkMb: blink === null ? null : r1(blink),
    arrayBufferMb: arrayBuffer === null ? null : r1(arrayBuffer),
  };
}
