import type { BrowserContext, CDPSession, Page } from '@playwright/test';
import type { TraceEvent } from '../../../helpers/reaction/bench-measures';
import { parseMemoryDump, type MemoryDump } from '../../../helpers/reaction/memory-dump';
import { TraceEventStream } from '../../../helpers/reaction/trace-stream';
export { inputSummary } from '../../../helpers/reaction/bench-measures';

// Renderer benchmark probes that need the browser: a Chrome trace over CDP (CPU per thread, GPU, presented frames), memory
// (JS heap, DOM nodes, canvases) and Event Timing for every input. Each one says when it could not run; the caller reports
// "missing" for it, never 0.

const CATEGORIES = [
  'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'viz', 'gpu', 'cc', 'benchmark',
  'blink.user_timing', '__metadata',
].join(',');

export interface Trace { stop(): Promise<{ events: TraceEvent[]; startUs: number; endUs: number } | null> }

/** Starts a trace on the page's CDP session; `stop` returns the events and the window, or null if tracing failed. */
export async function startTrace(page: Page): Promise<Trace> {
  let cdp: CDPSession;
  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Tracing.start', { categories: CATEGORIES, transferMode: 'ReturnAsStream' });
  } catch {
    return { stop: async () => null };
  }
  return {
    async stop() {
      try {
        const done = new Promise<string>((resolve) => cdp.once('Tracing.tracingComplete', (e) => resolve(e.stream ?? '')));
        await cdp.send('Tracing.end');
        const stream = await done;
        // Event by event: a storm's trace outgrows the longest string Node can hold, so it is never joined into one.
        const events: TraceEvent[] = [];
        const reader = new TraceEventStream<TraceEvent>((e) => events.push(e));
        const decoder = new TextDecoder();
        for (;;) {
          const chunk = await cdp.send('IO.read', { handle: stream });
          reader.push(chunk.base64Encoded ? decoder.decode(Buffer.from(chunk.data, 'base64'), { stream: true }) : chunk.data);
          if (chunk.eof) break;
        }
        await cdp.send('IO.close', { handle: stream });
        let startUs = Infinity;
        let endUs = -Infinity;
        for (const e of events) {
          if (e.ph !== 'X' || e.ts === undefined) continue;
          startUs = Math.min(startUs, e.ts);
          endUs = Math.max(endUs, e.ts + (e.dur ?? 0));
        }
        return Number.isFinite(startUs) ? { events, startUs, endUs } : null;
      } catch {
        return null;
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    },
  };
}

/**
 * One Chromium memory dump of every process (private footprint, V8 heaps of the page and its workers). Its own short trace, taken
 * after the window's trace has stopped: the dump walks every heap and must not land in the numbers. Null when it could not run.
 */
export async function dumpMemory(page: Page): Promise<MemoryDump | null> {
  let cdp: CDPSession | undefined;
  try {
    cdp = await page.context().newCDPSession(page);
    const events: TraceEvent[] = [];
    cdp.on('Tracing.dataCollected', (e) => { events.push(...(e.value as unknown as TraceEvent[])); });
    // No periodic dumps: only the one asked for below. (The protocol types memoryDumpConfig as a string map; Chromium reads a list.)
    const memoryDumpConfig = { triggers: [] } as unknown as Record<string, string>;
    await cdp.send('Tracing.start', { traceConfig: { includedCategories: ['disabled-by-default-memory-infra', '__metadata'], memoryDumpConfig } });
    const { success } = await cdp.send('Tracing.requestMemoryDump', { levelOfDetail: 'light' });
    const s = cdp;
    const done = new Promise<void>((resolve) => s.once('Tracing.tracingComplete', () => resolve()));
    await cdp.send('Tracing.end');
    await done;
    return success ? parseMemoryDump(events) : null;
  } catch {
    return null;
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
}

export interface MemorySample { heapUsedMb: number | null; domNodes: number | null; canvases: number }

export async function sampleMemory(page: Page): Promise<MemorySample> {
  const canvases = await page.evaluate(() => document.querySelectorAll('canvas').length);
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const { metrics } = await cdp.send('Performance.getMetrics');
    await cdp.detach();
    const get = (name: string) => metrics.find((m) => m.name === name)?.value ?? null;
    const heap = get('JSHeapUsedSize');
    return { heapUsedMb: heap === null ? null : Math.round((heap / 1024 / 1024) * 10) / 10, domNodes: get('Nodes'), canvases };
  } catch {
    return { heapUsedMb: null, domNodes: null, canvases };
  }
}

export interface InputTiming { type: string; at: number; delay: number; processing: number; presentation: number; duration: number }
declare global {
  interface Window { __benchInputs?: InputTiming[] }
}

/** Records every Event Timing entry (taps, keys, wheel) from page load; read with `readInputs`. */
export async function installEventTiming(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    try {
      const inputs: InputTiming[] = [];
      window.__benchInputs = inputs;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as PerformanceEventTiming[]) {
          inputs.push({
            type: e.name, at: e.startTime, delay: e.processingStart - e.startTime, processing: e.processingEnd - e.processingStart,
            presentation: e.startTime + e.duration - e.processingEnd, duration: e.duration,
          });
        }
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
    } catch {
      // no Event Timing: inputs stay empty and the report says missing
    }
  });
}

export const readInputs = (page: Page, from: number, to: number): Promise<InputTiming[]> =>
  page.evaluate(([a, b]) => (window.__benchInputs ?? []).filter((x) => x.at >= a && x.at <= b), [from, to] as const);

