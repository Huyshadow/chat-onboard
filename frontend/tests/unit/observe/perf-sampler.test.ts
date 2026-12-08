import { describe, expect, it } from 'vitest';
import { createPerfSampler, describeTarget, LONGTASK_EVENTS_PER_SEC, p95, type PerfObserverCtor, type PerfSamplerEnv, type TargetElement } from '../../../src/renderer/observe/perf-sampler';
import { createPageProbe } from '../../../src/renderer/observe/probe';

interface Row { event: string; [k: string]: unknown }

/** A manual page: frames, the 1 s interval, long-task and Event Timing observers, and a clock. */
function page(over: { hidden?: boolean; heap?: number; withObserver?: boolean } = {}) {
  let now = 0;
  let frameCb: ((t: number) => void) | null = null;
  let tick: (() => void) | null = null;
  let paint: (() => void)[] = [];
  const clicks: ((e: { target?: unknown }) => void)[] = [];
  type Entry = { duration: number; attribution?: { name?: string; containerType?: string }[] };
  const watchers = new Map<string, (entries: Entry[]) => void>();
  // The loop-lag timer: the test fires it when it says the browser would, so a late fire is a blocked loop.
  let lagFn: (() => void) | null = null;
  class FakeObserver {
    private cb: (list: { getEntries(): Entry[] }) => void;
    constructor(cb: (list: { getEntries(): Entry[] }) => void) { this.cb = cb; }
    observe(init: { type: string }) { watchers.set(init.type, (entries) => this.cb({ getEntries: () => entries })); }
    disconnect() { /* nothing */ }
  }
  const rows: Row[] = [];
  const env: Partial<PerfSamplerEnv> = {
    now: () => now,
    raf: (cb) => { frameCb = cb; return 1; },
    cancelRaf: () => { frameCb = null; },
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
    setTimer: (fn) => { lagFn = fn; return 2; },
    clearTimer: () => { lagFn = null; },
    afterPaint: (cb) => { paint.push(cb); },
    heapMb: () => over.heap,
    hidden: () => over.hidden ?? false,
    observer: over.withObserver === false ? undefined : (FakeObserver as unknown as PerfObserverCtor),
    doc: { addEventListener: (_t, fn) => { clicks.push(fn); }, removeEventListener: () => { clicks.length = 0; } },
  };
  return {
    rows, env,
    observe: { emit: (event: string, fields: Record<string, unknown>) => rows.push({ event, ...fields }) },
    /** `n` frames spread over `ms`. */
    frames(n: number, ms: number) { for (let i = 0; i < n; i++) { now += ms / n; frameCb?.(now); } },
    advance(ms: number) { now += ms; },
    second() { tick?.(); },
    click(el: TargetElement) { clicks.forEach((c) => c({ target: el })); },
    painted(ms: number) { now += ms; const p = paint; paint = []; p.forEach((cb) => cb()); },
    longTask(n: number) { for (let i = 0; i < n; i++) watchers.get('longtask')?.([{ duration: 60 }]); },
    longTaskOf(duration: number, attribution?: { name?: string; containerType?: string }[]) { watchers.get('longtask')?.([{ duration, ...(attribution && { attribution }) }]); },
    /** The lag timer fires `ms` after it was set (100 ms is on time). */
    lagFires(ms: number) { now += ms; const fn = lagFn; fn?.(); },
    eventTiming(durations: number[]) { watchers.get('event')?.(durations.map((duration) => ({ duration }))); },
  };
}

const el = (over: { testid?: string; cls?: string; tag?: string; role?: string; react?: boolean }): TargetElement => {
  const self: TargetElement = {
    tagName: (over.tag ?? 'div').toUpperCase(),
    className: over.cls ?? '',
    getAttribute: (n) => (n === 'data-testid' ? (over.testid ?? null) : n === 'role' ? (over.role ?? null) : null),
    closest: (sel) => {
      if (sel === '[data-testid]') return over.testid ? self : null;
      if (sel === '[data-react-key]') return null;
      if (sel.includes('chat-react')) return over.react ? self : null;
      return self;
    },
  };
  return self;
};

describe('perf sampler', () => {
  it('once a second: fps from the frames, the slowest frame, long tasks and queues; a web sample has no cpu, gpu or mem keys', () => {
    const p = page({ heap: 80 });
    const sampler = createPerfSampler({ observe: p.observe, env: p.env, queues: () => ({ react_q: { pending: 2, inflight: 1 }, send_q: { pending: 0, cap: 50, inflight: 0 } }) });
    sampler.start();
    p.frames(59, 900);
    p.advance(34);
    p.frames(1, 66); // one slow frame: 100 ms after the one before
    p.longTask(2);
    p.second();
    // The two long tasks are also one `longtask` row each; the sample is the one perf.sample row.
    expect(p.rows.filter((r) => r.event === 'longtask')).toHaveLength(2);
    expect(p.rows.filter((r) => r.event === 'perf.sample')).toHaveLength(1);
    const s = p.rows.find((r) => r.event === 'perf.sample')!;
    expect(s.event).toBe('perf.sample');
    expect(s.fps).toBe(60);
    expect(s.fps_min).toBe(10);
    expect(s.long_tasks).toBe(2);
    expect(s.heap_mb).toBe(80);
    expect(s.react_q).toEqual({ pending: 2, inflight: 1 });
    expect(s.send_q).toEqual({ pending: 0, cap: 50, inflight: 0 });
    for (const key of ['cpu', 'gpu_util', 'mem_mb']) expect(key in s).toBe(false);
    sampler.stop();
  });

  it('the window resets: a second with no long task says 0, and a hidden tab has no fps rather than a false 0', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.frames(30, 1000);
    p.longTask(1);
    p.second();
    p.frames(30, 1000);
    p.second();
    expect(p.rows.filter((r) => r.event === 'perf.sample').map((r) => r.long_tasks)).toEqual([1, 0]);
    const hidden = page({ hidden: true });
    createPerfSampler({ observe: hidden.observe, env: hidden.env }).start();
    hidden.frames(5, 1000);
    hidden.second();
    expect('fps' in hidden.rows[0]!).toBe(false);
  });

  it('a click on the reaction UI gives a ui.click row with tap_to_paint_ms and feeds the next sample p95; another click has no latency', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.click(el({ testid: 'message-reacts', react: true }));
    p.painted(18);
    p.click(el({ cls: 'chat-send btn-primary', tag: 'button', react: false }));
    p.painted(9);
    p.frames(60, 1000);
    p.second();
    const clicks = p.rows.filter((r) => r.event === 'ui.click');
    expect(clicks).toEqual([
      { event: 'ui.click', target: 'message-reacts', tap_to_paint_ms: 18 },
      { event: 'ui.click', target: 'chat-send' },
    ]);
    const sample = p.rows.find((r) => r.event === 'perf.sample')!;
    expect(sample.tap_to_paint_p95).toBe(18);
  });

  it('Event Timing durations give event_p95; without PerformanceObserver (not Chromium) long_tasks and event_p95 are left out', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.eventTiming([24, 40, 16, 120]);
    p.frames(60, 1000);
    p.second();
    expect(p.rows[0]!.event_p95).toBe(120);
    const bare = page({ withObserver: false });
    createPerfSampler({ observe: bare.observe, env: bare.env }).start();
    bare.frames(60, 1000);
    bare.second();
    expect('long_tasks' in bare.rows[0]!).toBe(false);
    expect('event_p95' in bare.rows[0]!).toBe(false);
  });

  it('stop() ends the sampling', () => {
    const p = page();
    const s = createPerfSampler({ observe: p.observe, env: p.env });
    s.start(); s.stop();
    p.second();
    expect(p.rows).toHaveLength(0);
  });

  it('a queue that throws is left out; the sample still goes', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env, queues: () => { throw new Error('x'); } }).start();
    p.frames(60, 1000);
    p.second();
    expect(p.rows[0]).toMatchObject({ event: 'perf.sample', fps: 60 });
  });
});

describe('describeTarget', () => {
  it('names the markup, never the text', () => {
    const withText = { ...el({ cls: 'chat-new', tag: 'button' }), textContent: 'secret message body', innerText: 'secret', ariaLabel: 'secret' } as TargetElement;
    expect(describeTarget(withText)).toEqual({ target: 'chat-new', react: false });
    expect(JSON.stringify(describeTarget(withText))).not.toContain('secret');
    expect(describeTarget(el({ testid: 'react-total', react: true }))).toEqual({ target: 'react-total', react: true });
    expect(describeTarget(el({ role: 'tab', tag: 'button' }))).toEqual({ target: 'tab', react: false });
    expect(describeTarget(null)).toEqual({ target: 'unknown', react: false });
  });
  it('a control inside a message is named by itself, not by the message around it', () => {
    const message: TargetElement = { getAttribute: (n) => (n === 'data-testid' ? 'chat-message' : null), closest: (sel) => (sel === '[data-testid]' ? message : null) };
    const item: TargetElement = {
      tagName: 'BUTTON', className: 'chat-frame-item', getAttribute: (n) => (n === 'role' ? 'menuitem' : null),
      closest: (sel) => (sel === '[data-testid]' ? message : sel.includes('chat-frame') ? item : sel.startsWith('button') ? item : null),
    };
    expect(describeTarget(item)).toEqual({ target: 'chat-frame-item', react: true });
    // Plain markup with no control takes the enclosing data-testid.
    const span: TargetElement = { tagName: 'SPAN', className: '', getAttribute: () => null, closest: (sel) => (sel === '[data-testid]' ? message : null) };
    expect(describeTarget(span)).toEqual({ target: 'chat-message', react: false });
  });
  it('p95 is the nearest rank', () => {
    expect(p95([])).toBeUndefined();
    expect(p95([5])).toBe(5);
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
  });
});

describe('ui.open_conv', () => {
  it('is silent while observing is off and emits conv_id and switch_ms from the last click when on', async () => {
    const rows: Row[] = [];
    const probe = createPageProbe();
    probe.setObserver(undefined);
    probe.convOpened(7)();
    await new Promise((r) => setTimeout(r, 5));
    expect(rows).toHaveLength(0);
    probe.setObserver({ emit: (event, fields) => rows.push({ event, ...fields }) });
    probe.convOpened(7);
    await until(() => rows.length > 0);
    expect(rows[0]).toMatchObject({ event: 'ui.open_conv', conv_id: 7 });
    expect(typeof rows[0]!.switch_ms).toBe('number');
    // A cancelled one (the effect cleaned up) says nothing.
    const cancel = probe.convOpened(8);
    cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(rows.filter((r) => r.conv_id === 8)).toHaveLength(0);
    probe.setObserver(undefined);
  });
});

async function until(ok: () => boolean) {
  const t0 = Date.now();
  while (!ok()) { if (Date.now() - t0 > 1000) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); }
}

describe('loop lag and the long task rows', () => {
  const samples = (p: ReturnType<typeof page>) => p.rows.filter((r) => r.event === 'perf.sample');

  it('loop_lag_ms is the largest setTimeout drift in the second, and the window resets', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.lagFires(100); // on time
    p.lagFires(137); // 37 ms late
    p.lagFires(110); // 10 ms late
    p.second();
    expect(samples(p)[0]!.loop_lag_ms).toBe(37);
    p.lagFires(100);
    p.second();
    expect(samples(p)[1]!.loop_lag_ms).toBe(0);
  });

  it('a blocked loop shows as the lag of the next tick', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.lagFires(100 + 850);
    p.second();
    expect(samples(p)[0]!.loop_lag_ms).toBe(850);
  });

  it('a hidden tab has no loop_lag_ms (its timers are throttled by the browser, which is not the page\'s lag)', () => {
    const p = page({ hidden: true });
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.lagFires(100 + 900);
    p.second();
    expect('loop_lag_ms' in (samples(p)[0] ?? {})).toBe(false);
  });

  it('each long task is a `longtask` row: duration_ms and the attribution name/containerType', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.longTaskOf(120.34, [{ name: 'script', containerType: 'iframe' }]);
    p.longTaskOf(75);
    const rows = p.rows.filter((r) => r.event === 'longtask');
    expect(rows).toEqual([
      { event: 'longtask', duration_ms: 120.3, attribution: 'script/iframe' },
      { event: 'longtask', duration_ms: 75, attribution: 'unknown' },
    ]);
  });

  it('longtask rows are capped per second; perf.sample long_tasks still counts every one', () => {
    const p = page();
    createPerfSampler({ observe: p.observe, env: p.env }).start();
    p.longTask(LONGTASK_EVENTS_PER_SEC + 7);
    expect(p.rows.filter((r) => r.event === 'longtask')).toHaveLength(LONGTASK_EVENTS_PER_SEC);
    p.frames(30, 900);
    p.second();
    expect(samples(p)[0]!.long_tasks).toBe(LONGTASK_EVENTS_PER_SEC + 7);
    p.longTask(2); // a new second
    expect(p.rows.filter((r) => r.event === 'longtask')).toHaveLength(LONGTASK_EVENTS_PER_SEC + 2);
  });

  it('stop() clears the lag timer', () => {
    const p = page();
    const sampler = createPerfSampler({ observe: p.observe, env: p.env });
    sampler.start();
    sampler.stop();
    p.lagFires(100);
    p.second();
    expect(p.rows).toEqual([]);
  });
});
