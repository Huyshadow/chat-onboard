import { describe, expect, it, vi } from 'vitest';
import { ReactionRendererFactory } from '../../src/renderer/lib/reaction-anim/core/renderer-factory';
import type { ReactionRenderer, RenderLimits } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { pageReceiveBudget, pageRenderer } from '../../src/renderer/lib/reaction-anim/page-wiring';
import { POWER_CHECK_MS, startPagePower, type PagePowerDeps } from '../../src/renderer/lib/reaction-anim/page-power';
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
    expect(p.events).toEqual([['anim.power', { level: 'minimal', from: 'full', target: 'minimal', lowPowerMode: true }]]);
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

  it('the page CPU pressure joins the machine signals', () => {
    let observe!: (records: { state: 'nominal' | 'fair' | 'serious' | 'critical' }[]) => void;
    class FakePressure {
      constructor(cb: typeof observe) { observe = cb; }
      observe = () => Promise.resolve();
      disconnect() {}
    }
    const p = setup({}, { PressureObserver: FakePressure });
    p.push({ onBattery: false });
    observe([{ state: 'critical' }]);
    expect(p.events.at(-1)?.[1]).toMatchObject({ level: 'minimal', cpu: 'critical', onBattery: false });
  });

  it('web: the battery when there is no desktop source', async () => {
    const battery = Object.assign(new EventTarget(), { charging: false });
    const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, powerLadder: true });
    const events: unknown[] = [];
    startPagePower(factory, { getBattery: async () => battery, observer: () => ({ emit: (_e, f) => events.push(f) }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([{ level: 'reduced', from: 'full', target: 'reduced', onBattery: true }]);
  });
});
