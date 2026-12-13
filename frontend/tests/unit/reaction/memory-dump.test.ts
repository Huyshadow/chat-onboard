import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '../../helpers/reaction/bench-measures';
import { parseMemoryDump } from '../../helpers/reaction/memory-dump';

const MB = 1_048_576;
const h = (mb: number) => (mb * MB).toString(16);
const size = (mb: number) => ({ attrs: { size: { type: 'scalar', units: 'bytes', value: h(mb) } } });
const name = (pid: number, n: string): TraceEvent => ({ ph: 'M', name: 'process_name', pid, tid: 0, args: { name: n } });
const totals = (pid: number, mb: number): TraceEvent => ({ ph: 'v', name: 'periodic_interval', pid, tid: 0, args: { dumps: { process_totals: { private_footprint_bytes: h(mb) } } } });
const allocs = (pid: number, allocators: Record<string, unknown>): TraceEvent => ({ ph: 'v', name: 'periodic_interval', pid, tid: 0, args: { dumps: { allocators } } });

// The shape Chromium writes (checked against a real dump of a page with one worker, 13 Dec 2026).
const dump: TraceEvent[] = [
  name(1, 'Browser'), name(2, 'GPU Process'), name(3, 'Renderer'),
  totals(1, 16), totals(2, 13), totals(3, 120), totals(4, 6), // pid 4: a utility process with no name
  allocs(3, {
    'v8/main/heap': size(20),
    'v8/workers/heap': size(48),
    'v8/workers/global_handles/isolate_0x12C00CB0000': size(0.1),
    'v8/workers/malloc/isolate_0x12C00CB0000': size(0.1),
    'v8/workers/malloc/isolate_0x12C00CC0000': size(0.1),
    blink_gc: size(3),
    'partition_alloc/partitions/array_buffer': size(30),
  }),
  allocs(2, { 'v8/main/heap': size(999) }), // a heap outside the renderer is not the page's
];

describe('parseMemoryDump', () => {
  it('sums private footprint by process kind and reads the renderer\'s V8 heaps, worker isolates, Blink and ArrayBuffers', () => {
    expect(parseMemoryDump(dump)).toEqual({
      footprintMb: 155, rendererFootprintMb: 120, gpuFootprintMb: 13, browserFootprintMb: 16,
      v8MainMb: 20, v8WorkersMb: 48, workerIsolates: 2, blinkMb: 3, arrayBufferMb: 30,
    });
  });

  it('a page with no worker: worker heap missing (null), not 0; no dump at all: null', () => {
    // An unused partition is dumped with counters only, no size (seen in Electron 13 Dec 2026): that is 0, not missing.
    const noWorkers = [name(3, 'Renderer'), totals(3, 80), allocs(3, { 'v8/main/heap': size(10), 'partition_alloc/partitions/array_buffer': { attrs: { allocated_objects_count: { value: '0' } } } })];
    expect(parseMemoryDump(noWorkers)).toMatchObject({ footprintMb: 80, v8MainMb: 10, v8WorkersMb: null, workerIsolates: 0, arrayBufferMb: 0 });
    expect(parseMemoryDump([name(3, 'Renderer')])).toBeNull();
  });
});
