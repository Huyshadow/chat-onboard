// The Page's 1 Hz perf sampler (test harness only: built when observing is on, never otherwise). Each second it emits one
// `perf.sample` with what the page can see of itself: FPS from requestAnimationFrame (and the slowest frame), long tasks, the JS heap
// where the browser exposes it, Event Timing durations, tap-to-paint p95, the loop lag (a 100 ms timer's drift, worst in the second), and
// the reaction and send queue depths. Each long task is also its own `longtask {duration_ms, attribution}` row, a few per second at most. CPU, GPU and the
// process memory are not here: the desktop's main process posts those (`src/main/observe`), and the web has none at all, so a web
// sample simply has no `cpu`, `gpu_util` or `mem_mb` key (never null).
//
// It also turns each click into a `ui.click {target}` row. The target is a short name taken from the markup (data-testid, the
// first class, the role or the tag), never the element's text, so no message body and no file name can reach a row.
import type { ReactObserver } from '@shared/observe/event';
import { round1 } from '@shared/round';

export interface QueueSnapshot {
  react_q?: { pending: number; inflight: number };
  send_q?: { pending: number; cap: number; inflight: number };
}

/** The part of a DOM element the target naming reads (so a test needs no DOM). */
export interface TargetElement {
  closest?(selector: string): TargetElement | null;
  getAttribute?(name: string): string | null;
  tagName?: string;
  className?: unknown;
}

// The browser's types are written out here, not imported: this file is also compiled by the node projects that import it in tests.
interface PerfEntry { duration: number; attribution?: readonly { name?: string; containerType?: string }[] }
interface PerfObserverLike { observe(init: Record<string, unknown>): void; disconnect(): void }
export type PerfObserverCtor = new (cb: (list: { getEntries(): PerfEntry[] }) => void) => PerfObserverLike;
interface ClickEvent { target?: unknown }

export interface PerfSamplerEnv {
  now(): number;
  raf(cb: (t: number) => void): number;
  cancelRaf(id: number): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /** One-shot timer for the loop-lag probe. */
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Runs `cb` after the next paint (a double frame: the first frame is when the page is about to draw). */
  afterPaint(cb: () => void): void;
  /** `performance.memory.usedJSHeapSize` in MB where Chromium exposes it. */
  heapMb(): number | undefined;
  hidden(): boolean;
  /** `PerformanceObserver` and the entry types it supports. Absent in node. */
  observer?: PerfObserverCtor | undefined;
  doc?: { addEventListener(type: string, fn: (e: ClickEvent) => void, capture?: boolean): void; removeEventListener(type: string, fn: (e: ClickEvent) => void, capture?: boolean): void };
}

export interface PerfSamplerDeps {
  observe: ReactObserver;
  /** The queues' depths at this second; each owner of a queue is asked, a missing one is left out of the sample. */
  queues?(): QueueSnapshot;
  env?: Partial<PerfSamplerEnv>;
  /** Told the time of each click the sampler saw (the probe times a conversation switch from it). */
  noteClick?(at: number): void;
}

export interface PerfSampler {
  start(): void;
  stop(): void;
}

export const SAMPLE_MS = 1000;
/** The loop-lag probe's tick: a timer asked for 100 ms that fires later than that measures how long the event loop was blocked. */
export const LAG_TICK_MS = 100;
/** A burst of long tasks is one fact: this many `longtask` rows a second, the sample's `long_tasks` still counts all of them. */
export const LONGTASK_EVENTS_PER_SEC = 5;

/** The 95th percentile (nearest rank) of a window of numbers; undefined when it is empty. */
export function p95(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}


/**
 * A short, text-free name for what was pressed, and whether it belongs to the reaction UI (bar, chip, picker, a react icon). The name
 * is the nearest control's own data-testid, else its first class, else its role; a click on plain markup takes the enclosing data-testid.
 */
export function describeTarget(el: TargetElement | null | undefined): { target: string; react: boolean } {
  if (!el || typeof el.closest !== 'function') return { target: 'unknown', react: false };
  const icon = el.closest('[data-react-key]');
  const reactish = el.closest('[class*="chat-react"], [class*="chat-frame"], [data-testid*="react"]');
  const control = el.closest('button, [role], a, input, textarea, select');
  const testid = (control ?? el).getAttribute?.('data-testid') ?? el.closest('[data-testid]')?.getAttribute?.('data-testid');
  const react = Boolean(icon || reactish || (testid && /react/i.test(testid)));
  const own = control ?? el;
  const cls = typeof own.className === 'string' ? own.className.trim().split(/\s+/)[0] : undefined;
  const name = (control?.getAttribute?.('data-testid')) || cls || control?.getAttribute?.('role') || (icon ? 'react-icon' : undefined) || testid || own.tagName?.toLowerCase() || 'unknown';
  return { target: name.slice(0, 40), react };
}

function defaultEnv(): PerfSamplerEnv {
  const g = globalThis as unknown as {
    performance: { now(): number; memory?: { usedJSHeapSize: number } };
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
    document?: NonNullable<PerfSamplerEnv['doc']> & { visibilityState?: string };
    PerformanceObserver?: PerfObserverCtor;
  };
  const raf = (cb: (t: number) => void) => (g.requestAnimationFrame ? g.requestAnimationFrame(cb) : (setTimeout(() => cb(g.performance.now()), 16) as unknown as number));
  return {
    now: () => g.performance.now(),
    raf,
    cancelRaf: (id) => (g.cancelAnimationFrame ? g.cancelAnimationFrame(id) : clearTimeout(id)),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    // Not unref'd in a browser (a number); in node an idle probe must not hold the process open.
    setTimer: (fn, ms) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; },
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    afterPaint: (cb) => { raf(() => { setTimeout(cb, 0); }); },
    heapMb: () => { const used = g.performance.memory?.usedJSHeapSize; return typeof used === 'number' ? used / 1_048_576 : undefined; },
    hidden: () => g.document?.visibilityState === 'hidden',
    ...(g.PerformanceObserver && { observer: g.PerformanceObserver }),
    ...(g.document && { doc: g.document }),
  };
}

export function createPerfSampler(deps: PerfSamplerDeps): PerfSampler {
  const env: PerfSamplerEnv = { ...defaultEnv(), ...deps.env };
  let timer: unknown;
  let rafId: number | undefined;
  let running = false;

  // The window since the last sample.
  let frames = 0;
  let lastFrame = 0;
  let slowest = 0;
  let windowStart = 0;
  let longTasks = 0;
  let longRows = 0;
  let lagTimer: unknown;
  let lagDue = 0;
  let lagMax = 0;
  let eventMs: number[] = [];
  let tapMs: number[] = [];
  const observers: PerfObserverLike[] = [];

  const frame = (t: number) => {
    if (!running) return;
    if (lastFrame > 0) slowest = Math.max(slowest, t - lastFrame);
    lastFrame = t;
    frames += 1;
    rafId = env.raf(frame);
  };

  const watch = (type: string, onEntry: (e: PerfEntry) => void, extra: Record<string, unknown> = {}) => {
    if (!env.observer) return;
    try {
      const o = new env.observer((list) => { for (const e of list.getEntries()) onEntry(e); });
      o.observe({ type, ...extra });
      observers.push(o);
    } catch {
      // This browser has no such entry type (Event Timing and long tasks are Chromium's): the field is simply left out.
    }
  };

  const lagTick = () => {
    const t = env.now();
    lagMax = Math.max(lagMax, t - lagDue);
    lagDue = t + LAG_TICK_MS;
    lagTimer = env.setTimer(lagTick, LAG_TICK_MS);
  };

  /** `<name>/<containerType>` of the first attribution (the browser names the frame that ran the task), else 'unknown'. */
  const attributionOf = (e: PerfEntry): string => {
    const a = e.attribution?.[0];
    return a ? `${a.name || 'unknown'}/${a.containerType || 'unknown'}` : 'unknown';
  };

  const onLongTask = (e: PerfEntry) => {
    longTasks += 1;
    if (longRows >= LONGTASK_EVENTS_PER_SEC) return;
    longRows += 1;
    deps.observe.emit('longtask', { duration_ms: round1(e.duration), attribution: attributionOf(e) });
  };

  const onClick = (e: ClickEvent) => {
    try {
      const { target, react } = describeTarget(e.target as TargetElement | null);
      const t0 = env.now();
      env.afterPaint(() => {
        const ms = round1(env.now() - t0);
        // Only taps on the reaction UI feed the tap-to-paint figure.
        if (react) tapMs.push(ms);
        deps.observe.emit('ui.click', { target, ...(react && { tap_to_paint_ms: ms }) });
      });
      deps.noteClick?.(t0);
    } catch {
      // Observing must never break what it watches.
    }
  };

  const sample = () => {
    const now = env.now();
    const elapsed = now - windowStart;
    const fields: Record<string, unknown> = {};
    // A hidden tab runs no frames: no fps rather than a false 0.
    if (!env.hidden() && elapsed > 0 && frames > 0) {
      fields.fps = Math.round((frames * 1000) / elapsed);
      if (slowest > 0) fields.fps_min = Math.round(1000 / slowest);
    }
    if (env.observer) fields.long_tasks = longTasks;
    // A hidden tab's timers are throttled by the browser: that drift is not the page's lag.
    if (!env.hidden()) fields.loop_lag_ms = round1(lagMax);
    const heap = env.heapMb();
    if (heap !== undefined) fields.heap_mb = round1(heap);
    const tap = p95(tapMs);
    if (tap !== undefined) fields.tap_to_paint_p95 = round1(tap);
    const ev = p95(eventMs);
    if (ev !== undefined) fields.event_p95 = round1(ev);
    try { Object.assign(fields, deps.queues?.()); } catch { /* a queue that cannot be read is left out */ }
    frames = 0; slowest = 0; windowStart = now; longTasks = 0; longRows = 0; lagMax = 0; eventMs = []; tapMs = [];
    if (Object.keys(fields).length > 0) deps.observe.emit('perf.sample', fields);
  };

  return {
    start() {
      if (running) return;
      running = true;
      windowStart = env.now();
      lastFrame = 0;
      rafId = env.raf(frame);
      watch('longtask', onLongTask);
      lagDue = env.now() + LAG_TICK_MS;
      lagMax = 0;
      lagTimer = env.setTimer(lagTick, LAG_TICK_MS);
      // Event Timing: input to next paint of every event over 16 ms (the browser's floor), the reaction tap, send and switch included.
      watch('event', (e) => { eventMs.push(e.duration); }, { durationThreshold: 16 });
      env.doc?.addEventListener('click', onClick, true);
      timer = env.setInterval(sample, SAMPLE_MS);
    },
    stop() {
      if (!running) return;
      running = false;
      if (rafId !== undefined) env.cancelRaf(rafId);
      for (const o of observers.splice(0)) o.disconnect();
      env.doc?.removeEventListener('click', onClick, true);
      if (timer !== undefined) env.clearInterval(timer);
      if (lagTimer !== undefined) env.clearTimer(lagTimer);
      lagTimer = undefined;
    },
  };
}
