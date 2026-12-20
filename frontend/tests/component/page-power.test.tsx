import { describe, expect, it, vi } from 'vitest';
import { ReactionRendererFactory } from '../../src/renderer/lib/reaction-anim/core/renderer-factory';
import type { ReactionRenderer, RenderLimits } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { pageReceiveBudget, pageRenderer } from '../../src/renderer/lib/reaction-anim/page-wiring';
import { JANK_WINDOW_MS, jankState, POWER_CHECK_MS, startPagePower, type PagePowerDeps } from '../../src/renderer/lib/reaction-anim/page-power';
import type { PowerSignals } from '../../src/shared/power-signals';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

function setup(over: Partial<typeof DEFAULT_REACTION_CONFIG> = {}, deps: Partial<PagePowerDeps> = {}) {
  const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, powerLadder: true, ...over });
  const limits: RenderLimits[] = [];
  const fake: ReactionRenderer = { kind: 'static', play: () => null, stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }), limit: (l) => limits.push(l), dispose: () => undefined };
  factory.register('thorvg-worker', () => fake);
  let push: (s: PowerSignals) => void = () => undefined;
  const events: [string, Record<string, unknown>][] = [];
  let t = 0;
  let tick: (() => void) | null = null;
  const stop = startPagePower(factory, {
    onSignals: (listener) => { push = listener; return () => { push = () => undefined; }; },
    observer: () => ({ emit: (event, fields) => events.push([event, fields]) }),
    now: () => t,
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
    ...deps,
  });
  return {
    factory, limits, events, stop,
    push: (s: PowerSignals) => push(s),
    advance: (ms: number) => { t += ms; tick?.(); },
    ticking: () => tick !== null,
  };
}

describe('page power ladder', () => {
  it('REACTION_POWER_LADDER=0: nothing is subscribed and the page stays at full', () => {
    const onSignals = vi.fn(() => () => undefined);
    const factory = new ReactionRendererFactory(DEFAULT_REACTION_CONFIG);
    startPagePower(factory, { onSignals });
    expect(onSignals).not.toHaveBeenCalled();
  });

  it('a signal drops the level: the renderer made later and the received share take its limits; one anim.power event', () => {
    const p = setup();
    p.push({ lowPowerMode: true });
    const budget = pageReceiveBudget(p.factory);
    expect(budget.take('small')).toBeNull();
    pageRenderer(p.factory, undefined);
    expect(p.limits).toEqual([{ smallCap: 8, maxLoaded: 6, addWorkers: false }]);
    expect(p.events).toEqual([['anim.power', { level: 'minimal', from: 'full', target: 'minimal', solo: false, lowPowerMode: true }]]);
  });

  it('the signals at start (two OOM reloads) set the level before anything is drawn: the first renderer is made at minimal', () => {
    const p = setup({}, { initial: { recentOoms: 2 } });
    pageRenderer(p.factory, undefined);
    expect(p.limits).toEqual([{ smallCap: 8, maxLoaded: 6, addWorkers: false }]);
    expect(p.events.map(([, f]) => f.level)).toEqual(['minimal']);
  });

  it('climbs one step per REACTION_POWER_UP_MS, checked on a timer that stops at the target', () => {
    const p = setup({ powerUpMs: 60_000 });
    pageRenderer(p.factory, undefined);
    p.push({ thermal: 'serious' });
    p.push({ thermal: 'nominal' });
    expect(p.ticking()).toBe(true);
    p.advance(POWER_CHECK_MS);
    expect(p.events.map(([, f]) => f.level)).toEqual(['minimal']);
    p.advance(60_000);
    p.advance(60_000);
    expect(p.events.map(([, f]) => f.level)).toEqual(['minimal', 'reduced', 'full']);
    expect(p.limits.at(-1)).toEqual({ smallCap: 40, maxLoaded: 24, addWorkers: true });
    expect(p.ticking()).toBe(false);
  });

  /** A page with a CPU PressureObserver and a hand-run REACTION_POWER_CPU_HOLD_MS timer. */
  function withPressure(over: Partial<typeof DEFAULT_REACTION_CONFIG> = {}) {
    let observe!: (records: { state: 'nominal' | 'fair' | 'serious' | 'critical' }[]) => void;
    class FakePressure {
      constructor(cb: typeof observe) { observe = cb; }
      observe = () => Promise.resolve();
      disconnect() {}
    }
    let hold: (() => void) | null = null;
    const p = setup(over, {
      PressureObserver: FakePressure,
      setTimeout: (fn, ms) => { expect(ms).toBe(over.powerCpuHoldMs ?? 10_000); hold = fn; return 1; },
      clearTimeout: () => { hold = null; },
    });
    return { ...p, cpu: (state: 'nominal' | 'fair' | 'serious' | 'critical') => observe([{ state }]), held: () => { const fn = hold; hold = null; fn?.(); } };
  }

  it('the page CPU pressure joins the machine signals once it held REACTION_POWER_CPU_HOLD_MS', () => {
    const p = withPressure();
    p.push({ onBattery: false });
    p.cpu('critical');
    expect(p.events).toEqual([]);
    p.held();
    expect(p.events.at(-1)?.[1]).toMatchObject({ level: 'minimal', solo: true, cpu: 'critical', onBattery: false });
  });

  it('a CPU burst shorter than the hold (the app starting) never drops the level; relief counts at once', () => {
    const p = withPressure();
    p.cpu('serious');
    p.cpu('critical');
    p.cpu('nominal');
    p.held();
    expect(p.events).toEqual([]);
    p.cpu('serious');
    p.held();
    expect(p.events.map(([, f]) => f.level)).toEqual(['reduced']);
    // Easier again: counted now, so the climb starts now, not after another hold.
    p.cpu('nominal');
    p.advance(POWER_CHECK_MS + 60_000);
    expect(p.events.map(([, f]) => f.level)).toEqual(['reduced', 'full']);
  });

  it('REACTION_POWER_CPU_HOLD_MS=0 counts every CPU state at once', () => {
    const p = withPressure({ powerCpuHoldMs: 0 });
    p.cpu('critical');
    expect(p.events.map(([, f]) => f.level)).toEqual(['minimal']);
  });

  it('jankState: the percent of the window in long frames against REACTION_POWER_JANK_*_PCT', () => {
    const t = { powerJankSeriousPct: 30, powerJankCriticalPct: 60 };
    expect(jankState(1499, 5000, t)).toBe('nominal');
    expect(jankState(1500, 5000, t)).toBe('serious');
    expect(jankState(3000, 5000, t)).toBe('critical');
  });

  /** A page with a long-animation-frame observer the test feeds, and hand-run window and hold timers. */
  function withJank(over: Partial<typeof DEFAULT_REACTION_CONFIG> = {}) {
    let feed!: (list: { getEntries(): { duration: number }[] }) => void;
    const observed: unknown[] = [];
    let disconnected = false;
    class FakeFrames {
      constructor(cb: typeof feed) { feed = cb; }
      observe(o: unknown) { observed.push(o); }
      disconnect() { disconnected = true; }
    }
    const intervals = new Map<number, { fn: () => void; ms: number }>();
    let id = 0;
    let t = 0;
    let hold: { fn: () => void; at: number } | null = null;
    const events: Record<string, unknown>[] = [];
    const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, powerLadder: true, ...over });
    const stop = startPagePower(factory, {
      PerformanceObserver: FakeFrames,
      observer: () => ({ emit: (_e, f) => events.push(f) }),
      now: () => t,
      setInterval: (fn, ms) => { intervals.set(++id, { fn, ms }); return id; },
      clearInterval: (h) => { intervals.delete(h as number); },
      setTimeout: (fn, ms) => { hold = { fn, at: t + ms }; return 1; },
      clearTimeout: () => { hold = null; },
    });
    // The jank window and the climb check are both 5 s: one tick runs every timer.
    const windowTick = () => { for (const i of [...intervals.values()]) i.fn(); };
    /** One 5 s window with long frames of these durations. */
    const window = (...durations: number[]) => {
      feed({ getEntries: () => durations.map((duration) => ({ duration })) });
      t += JANK_WINDOW_MS;
      if (hold && t >= hold.at) { const fn = hold.fn; hold = null; fn(); }
      windowTick();
    };
    return { factory, events, stop, observed, window, disconnected: () => disconnected, intervals, levels: () => events.map((f) => f.level) };
  }

  it('jank held REACTION_POWER_CPU_HOLD_MS drops the level; the signals carry jank', () => {
    const p = withJank();
    expect(p.observed).toEqual([{ type: 'long-animation-frame', buffered: false }]);
    p.window(1200, 800);
    p.window(2000);
    expect(p.levels()).toEqual([]);
    p.window(2000);
    expect(p.events.at(-1)).toMatchObject({ level: 'reduced', jank: 'serious' });
    p.window(4000);
    p.window(4000);
    p.window(4000);
    expect(p.levels()).toEqual(['reduced', 'minimal']);
  });

  it('a single long block shorter than the hold never drops the level', () => {
    const p = withJank();
    p.window(3000);
    for (let i = 0; i < 6; i++) p.window();
    expect(p.levels()).toEqual([]);
  });

  it('relief counts at once: the climb starts with the first calm window', () => {
    const p = withJank({ powerUpMs: 10_000 });
    p.window(2000);
    p.window(2000);
    p.window(2000);
    expect(p.levels()).toEqual(['reduced']);
    p.window();
    p.window();
    p.window();
    expect(p.levels()).toEqual(['reduced', 'full']);
    expect(p.events.at(-1)).toMatchObject({ jank: 'nominal' });
  });

  it('stop disconnects the observer and clears the window timer', () => {
    const p = withJank();
    p.stop();
    expect(p.disconnected()).toBe(true);
    expect(p.intervals.size).toBe(0);
  });

  it('no PerformanceObserver: no jank field, the other signals still work', () => {
    const p = setup();
    p.push({ lowPowerMode: true });
    expect(p.events[0]?.[1]).not.toHaveProperty('jank');
  });

  it('minimal from the battery side, then the CPU reads critical: same level, now solo (one more anim.power)', () => {
    const p = withPressure({ powerCpuHoldMs: 0 });
    p.push({ lowPowerMode: true });
    p.cpu('critical');
    expect(p.events.map(([, f]) => [f.level, f.solo])).toEqual([['minimal', false], ['minimal', true]]);
  });

  /** A page renderer under the ladder whose plays the test sees. */
  function pagePlays(over: Partial<typeof DEFAULT_REACTION_CONFIG> = {}) {
    const p = setup(over);
    const stops: (() => void)[] = [];
    const fake: ReactionRenderer = {
      kind: 'static',
      play: () => { const stop = vi.fn(); stops.push(stop); return { stop, done: new Promise(() => undefined) }; },
      stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }),
      limit: () => undefined,
      dispose: () => undefined,
    };
    p.factory.register('thorvg-worker', () => fake);
    const renderer = pageRenderer(p.factory, undefined);
    const play = (file: 'hover.json' | 'center.json') =>
      renderer.play({ host: document.createElement('span'), reactKey: 'like', file, src: file, width: 24, height: 24, loop: false, size: 'small' });
    return { ...p, play, stops };
  }

  it('reduced reaches the page renderer as hover off; REACTION_POWER_LADDER=0 keeps hover', () => {
    const p = pagePlays();
    expect(p.play('hover.json')).not.toBeNull();
    p.push({ thermal: 'fair' });
    expect(p.stops[0]).toHaveBeenCalledTimes(1);
    expect(p.play('hover.json')).toBeNull();
    expect(p.play('center.json')).not.toBeNull();
    const off = new ReactionRendererFactory(DEFAULT_REACTION_CONFIG);
    off.register('thorvg-worker', () => ({ kind: 'static', play: () => ({ stop: () => undefined, done: new Promise(() => undefined) }), stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }), dispose: () => undefined }));
    expect(pageRenderer(off, undefined).play({ host: document.createElement('span'), reactKey: 'like', file: 'hover.json', src: 'h', width: 24, height: 24, loop: false, size: 'small' })).not.toBeNull();
  });

  it('web: the battery when there is no desktop source', async () => {
    const battery = Object.assign(new EventTarget(), { charging: false });
    const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, powerLadder: true });
    const events: unknown[] = [];
    startPagePower(factory, { getBattery: async () => battery, observer: () => ({ emit: (_e, f) => events.push(f) }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([{ level: 'reduced', from: 'full', target: 'reduced', solo: false, onBattery: true }]);
  });
});
