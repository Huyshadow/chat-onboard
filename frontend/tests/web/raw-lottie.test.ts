import { describe, expect, it } from 'vitest';
import { RawLottie, trimPath, valueAt, type Bezier } from '../../src/renderer/features/chat/adapters/reaction-anim/raw-lottie';
import type { LottieConfig } from '../../src/renderer/features/chat/adapters/reaction-anim/lottie-player';

/** Records what the player asks of a 2D context; transforms are tracked so a test can read where a point landed. */
class FakeContext {
  readonly calls: string[] = [];
  readonly fills: { style: unknown; alpha: number; rule: string | undefined; points: [number, number][] }[] = [];
  readonly strokes: { style: unknown; alpha: number; width: number; dash: number[] }[] = [];
  m: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  globalAlpha = 1;
  fillStyle: unknown = '#000';
  strokeStyle: unknown = '#000';
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  miterLimit = 10;
  globalCompositeOperation = 'source-over';
  private dash: number[] = [];
  private points: [number, number][] = [];
  constructor(readonly canvas: { width: number; height: number }) {}
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.m = [a, b, c, d, e, f];
  }
  private at(x: number, y: number): [number, number] {
    const [a, b, c, d, e, f] = this.m;
    return [Math.round((a * x + c * y + e) * 1000) / 1000, Math.round((b * x + d * y + f) * 1000) / 1000];
  }
  clearRect() { this.calls.push('clear'); }
  beginPath() { this.points = []; }
  moveTo(x: number, y: number) { this.points.push(this.at(x, y)); }
  lineTo(x: number, y: number) { this.points.push(this.at(x, y)); }
  bezierCurveTo(_a: number, _b: number, _c: number, _d: number, x: number, y: number) { this.points.push(this.at(x, y)); }
  closePath() {}
  rect() {}
  clip() { this.calls.push('clip'); }
  save() {}
  restore() {}
  setLineDash(d: number[]) { this.dash = d; }
  lineDashOffset = 0;
  fill(rule?: string) {
    this.calls.push('fill');
    this.fills.push({ style: this.fillStyle, alpha: this.globalAlpha, rule, points: this.points });
  }
  stroke() {
    this.calls.push('stroke');
    this.strokes.push({ style: this.strokeStyle, alpha: this.globalAlpha, width: this.lineWidth, dash: this.dash });
  }
  drawImage() { this.calls.push('drawImage'); }
  createLinearGradient() { return { kind: 'linear', stops: [] as [number, string][], addColorStop(o: number, c: string) { this.stops.push([o, c]); } }; }
  createRadialGradient() { return { kind: 'radial', stops: [] as [number, string][], addColorStop(o: number, c: string) { this.stops.push([o, c]); } }; }
}

const square = (x = 0, y = 0, size = 10) => ({
  ty: 'sh', ks: { a: 0, k: { c: true, i: [[0, 0], [0, 0], [0, 0], [0, 0]], o: [[0, 0], [0, 0], [0, 0], [0, 0]], v: [[x, y], [x + size, y], [x + size, y + size], [x, y + size]] } },
});
const fill = (rgb: number[], opacity = 100) => ({ ty: 'fl', c: { a: 0, k: [...rgb, 1] }, o: { a: 0, k: opacity }, r: 1 });
const tr = (over: object = {}) => ({ ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 }, ...over });
const ks = (over: object = {}) => ({ p: { a: 0, k: [0, 0, 0] }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 }, ...over });
const shapeLayer = (shapes: object[], over: object = {}) => ({ ty: 4, ind: 1, ip: 0, op: 60, st: 0, ks: ks(), shapes, ...over });
const comp = (layers: object[], over: object = {}) => ({ v: '5.7.0', fr: 60, ip: 0, op: 60, w: 100, h: 100, layers, assets: [], ...over });

function make(json: object, size = 100) {
  const ctx = new FakeContext({ width: size, height: size });
  const canvas = { width: size, height: size, getContext: () => ctx } as unknown as OffscreenCanvas;
  const config: LottieConfig = { canvas, data: JSON.stringify(json), autoplay: false, loop: false, renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: 1 } };
  return { anim: new RawLottie(config, { buffer: (w, h) => new FakeContext({ width: w, height: h }) as unknown as OffscreenCanvasRenderingContext2D }), ctx };
}

describe('valueAt', () => {
  it('returns a static value as is', () => {
    expect(valueAt({ a: 0, k: [1, 2] }, 5)).toEqual([1, 2]);
    expect(valueAt({ a: 0, k: 7 }, 5)).toBe(7);
  });
  it('interpolates between keyframes with linear easing and clamps outside them', () => {
    const p = { a: 1, k: [{ t: 10, s: [0], o: { x: [0], y: [0] }, i: { x: [1], y: [1] } }, { t: 20, s: [100] }] };
    expect(valueAt(p, 0)).toEqual([0]);
    expect(valueAt(p, 15)).toEqual([50]);
    expect(valueAt(p, 30)).toEqual([100]);
  });
  it('holds a keyframe marked h until the next one', () => {
    const p = { a: 1, k: [{ t: 0, s: [0], h: 1 }, { t: 10, s: [100] }] };
    expect(valueAt(p, 9.9)).toEqual([0]);
    expect(valueAt(p, 10)).toEqual([100]);
  });
  it('eases with the keyframe bezier', () => {
    // ease-in: slow at the start, so halfway in time is well under halfway in value.
    const p = { a: 1, k: [{ t: 0, s: [0], o: { x: [0.9], y: [0] }, i: { x: [1], y: [1] } }, { t: 10, s: [100] }] };
    const [v] = valueAt(p, 5) as number[];
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(30);
  });
  it('reads the old format end value (e) of the previous keyframe', () => {
    const p = { a: 1, k: [{ t: 0, s: [0], e: [10], o: { x: [0], y: [0] }, i: { x: [1], y: [1] } }, { t: 10 }] };
    expect(valueAt(p, 5)).toEqual([5]);
    expect(valueAt(p, 10)).toEqual([10]);
  });
});

describe('RawLottie', () => {
  it('reports frames and duration from ip/op/fr and is loaded at once', () => {
    const { anim } = make(comp([], { ip: 0, op: 90, fr: 30 }));
    expect(anim.isLoaded).toBe(true);
    expect(anim.totalFrames).toBe(90);
    expect(anim.duration).toBe(3);
  });

  it('throws on a file that is not Lottie, so the worker answers failed', () => {
    const ctx = new FakeContext({ width: 10, height: 10 });
    const canvas = { width: 10, height: 10, getContext: () => ctx } as unknown as OffscreenCanvas;
    expect(() => new RawLottie({ canvas, data: '{"nope":1}', autoplay: false, loop: false, renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: 1 } })).toThrow();
  });

  it('fills a path in the fill colour, scaled to the canvas', () => {
    const { anim, ctx } = make(comp([shapeLayer([{ ty: 'gr', it: [square(10, 10, 20), fill([1, 0, 0]), tr()] }])]), 200);
    anim.setFrame(0);
    expect(ctx.calls[0]).toBe('clear');
    expect(ctx.fills).toHaveLength(1);
    expect(ctx.fills[0]!.style).toBe('rgba(255,0,0,1)');
    // 100×100 comp on a 200 px canvas: × 2.
    expect(ctx.fills[0]!.points[0]).toEqual([20, 20]);
    expect(ctx.fills[0]!.points[2]).toEqual([60, 60]);
  });

  it('paints later items first: the first fill in a group is on top', () => {
    const { anim, ctx } = make(comp([shapeLayer([{ ty: 'gr', it: [square(), fill([1, 0, 0]), fill([0, 0, 1]), tr()] }])]));
    anim.setFrame(0);
    expect(ctx.fills.map((f) => f.style)).toEqual(['rgba(0,0,255,1)', 'rgba(255,0,0,1)']);
  });

  it('applies a fill to the paths of groups above it, moved by their group transform', () => {
    const inner = { ty: 'gr', it: [square(0, 0, 10), tr({ p: { a: 0, k: [50, 0] } })] };
    const { anim, ctx } = make(comp([shapeLayer([inner, fill([0, 1, 0])])]));
    anim.setFrame(0);
    expect(ctx.fills).toHaveLength(1);
    expect(ctx.fills[0]!.points[0]).toEqual([50, 0]);
  });

  it('multiplies layer, group and fill opacity', () => {
    const layer = shapeLayer([{ ty: 'gr', it: [square(), fill([1, 1, 1], 50), tr({ o: { a: 0, k: 50 } })] }], { ks: ks({ o: { a: 0, k: 50 } }) });
    const { anim, ctx } = make(comp([layer]));
    anim.setFrame(0);
    expect(ctx.fills[0]!.alpha).toBeCloseTo(0.125);
  });

  it('draws the bottom layer first and skips layers outside ip..op', () => {
    const top = shapeLayer([square(), fill([1, 0, 0])], { ind: 1 });
    const bottom = shapeLayer([square(), fill([0, 0, 1])], { ind: 2 });
    const late = shapeLayer([square(), fill([0, 1, 0])], { ind: 3, ip: 30 });
    const { anim, ctx } = make(comp([top, bottom, late]));
    anim.setFrame(0);
    expect(ctx.fills.map((f) => f.style)).toEqual(['rgba(0,0,255,1)', 'rgba(255,0,0,1)']);
  });

  it('moves a layer by its parent transform', () => {
    const parent = { ty: 3, ind: 1, ip: 0, op: 60, st: 0, ks: ks({ p: { a: 0, k: [30, 40, 0] } }) };
    const child = shapeLayer([square(), fill([1, 0, 0])], { ind: 2, parent: 1 });
    const { anim, ctx } = make(comp([parent, child]));
    anim.setFrame(0);
    expect(ctx.fills[0]!.points[0]).toEqual([30, 40]);
  });

  it('plays a precomp on its own clock (st) inside the precomp layer', () => {
    const inner = shapeLayer([square(), fill([1, 0, 0])], { ip: 10, op: 20 });
    const json = comp([{ ty: 0, ind: 1, refId: 'c', ip: 0, op: 60, st: 5, w: 100, h: 100, ks: ks() }], { assets: [{ id: 'c', layers: [inner] }] });
    const { anim, ctx } = make(json);
    anim.setFrame(10); // precomp time 5: inner not in yet
    expect(ctx.fills).toHaveLength(0);
    anim.setFrame(15); // precomp time 10
    expect(ctx.fills).toHaveLength(1);
    expect(ctx.calls).toContain('clip');
  });

  it("reads a layer's keyframes at its comp's time, whatever its st (as lottie-web does)", () => {
    const o = { a: 1, k: [{ t: 0, s: [100], h: 1 }, { t: 10, s: [0], h: 1 }] };
    const layer = shapeLayer([square(), fill([1, 0, 0])], { ip: -40, op: 60, st: -40, ks: ks({ o }) });
    const { anim, ctx } = make(comp([layer]));
    anim.setFrame(5);
    expect(ctx.fills).toHaveLength(1);
    anim.setFrame(15);
    expect(ctx.fills).toHaveLength(1);
  });

  it('strokes with width, dashes and the stroke colour', () => {
    const st = { ty: 'st', c: { a: 0, k: [0, 0, 0, 1] }, o: { a: 0, k: 100 }, w: { a: 0, k: 4 }, lc: 2, lj: 2, d: [{ n: 'd', v: { a: 0, k: 3 } }, { n: 'g', v: { a: 0, k: 2 } }, { n: 'o', v: { a: 0, k: 0 } }] };
    const { anim, ctx } = make(comp([shapeLayer([square(), st])]), 200);
    anim.setFrame(0);
    expect(ctx.strokes).toHaveLength(1);
    expect(ctx.strokes[0]!.width).toBe(4);
    expect(ctx.strokes[0]!.dash).toEqual([3, 2]);
  });

  it('builds linear and radial gradient fills', () => {
    const gf = (t: number) => ({ ty: 'gf', t, s: { a: 0, k: [0, 0] }, e: { a: 0, k: [10, 0] }, o: { a: 0, k: 100 }, r: 1, g: { p: 2, k: { a: 0, k: [0, 1, 0, 0, 1, 0, 0, 1] } } });
    const { anim, ctx } = make(comp([shapeLayer([square(), gf(1), gf(2)])]));
    anim.setFrame(0);
    const styles = ctx.fills.map((f) => f.style as { kind: string; stops: [number, string][] });
    expect(styles.map((s) => s.kind)).toEqual(['radial', 'linear']);
    expect(styles[1]!.stops).toEqual([[0, 'rgba(255,0,0,1)'], [1, 'rgba(0,0,255,1)']]);
  });

  it('cuts out an alpha-inverted matte through two buffers', () => {
    const matte = shapeLayer([square(), fill([1, 1, 1])], { ind: 1, td: 1 });
    const content = shapeLayer([square(), fill([1, 0, 0])], { ind: 2, tt: 2 });
    const { anim, ctx } = make(comp([matte, content]));
    anim.setFrame(0);
    // The matte layer is not drawn on its own; the result is blitted once.
    expect(ctx.fills).toHaveLength(0);
    expect(ctx.calls.filter((c) => c === 'drawImage')).toHaveLength(1);
  });
});

describe('trimPath', () => {
  const line: Bezier = { closed: false, v: [[0, 0], [100, 0]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]] };
  it('keeps the part between start and end', () => {
    const out = trimPath([line], 25, 75, 0, 2);
    expect(out).toHaveLength(1);
    expect(out[0]!.v[0]![0]).toBeCloseTo(25);
    expect(out[0]!.v.at(-1)![0]).toBeCloseTo(75);
  });
  it('drops a path trimmed to nothing and keeps a full one untouched', () => {
    expect(trimPath([line], 40, 40, 0, 2)).toHaveLength(0);
    expect(trimPath([line], 0, 100, 0, 2)).toEqual([line]);
  });
});
