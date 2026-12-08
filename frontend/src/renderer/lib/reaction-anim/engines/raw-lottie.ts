import type { LottieAnimation, LottieConfig } from '../workers/lottie-player';

// raw-worker (renderer benchmark): a Lottie player written here, with no engine. It parses the JSON and draws each frame
// with Canvas 2D calls on the worker's OffscreenCanvas, so the bench can compare "our own few hundred lines" against ThorVG,
// tlottie and lottie-web. It plays only what the reaction packs use (scripts survey, 6 Dec): shape, precomp and null layers;
// groups; paths, ellipses, rectangles; solid and gradient fills and strokes with dashes; trim paths; parenting; layer
// opacity; split position; alpha mattes. No masks, expressions, text, images, repeaters, time remap or 3D: a file that
// uses them still plays, without those parts.
//
// Time follows lottie-web (checked against it frame by frame): a layer is in range while ip <= T < op and its keyframes
// are read at T, its comp's time; st only moves a precomp's own clock, whose layers run at (T - st) / sr.

type Pt = [number, number];
/** One path: vertices with in/out tangents relative to their vertex, as Lottie stores them. */
export interface Bezier { closed: boolean; v: Pt[]; i: Pt[]; o: Pt[] }
/** 2D affine matrix [a, b, c, d, e, f], as setTransform takes it. */
type Mat = [number, number, number, number, number, number];

interface Ease { x: number | number[]; y: number | number[] }
interface Keyframe { t: number; s?: unknown; e?: unknown; i?: Ease; o?: Ease; h?: number; to?: number[]; ti?: number[] }
interface Prop { a?: number; k: unknown }
interface Transform {
  a?: Prop; s?: Prop; r?: Prop; rz?: Prop; o?: Prop; sk?: Prop; sa?: Prop;
  p?: Prop & { s?: boolean; x?: Prop; y?: Prop };
}
interface Shape {
  ty: string; hd?: boolean; it?: Shape[];
  ks?: Prop; p?: Prop; s?: Prop; e?: Prop; d?: number | DashItem[]; r?: Prop | number;
  c?: Prop; o?: Prop; w?: Prop; lc?: number; lj?: number; ml?: number; t?: number; m?: number;
  g?: { p: number; k: Prop }; h?: Prop; a?: Prop;
}
interface DashItem { n: string; v: Prop }
interface Layer {
  ty: number; ind?: number; parent?: number; ip: number; op: number; st?: number; sr?: number; hd?: boolean;
  ks: Transform; shapes?: Shape[]; refId?: string; w?: number; h?: number; tt?: number; td?: number;
  sc?: string; sw?: number; sh?: number;
}
interface Root { fr: number; ip: number; op: number; w: number; h: number; layers: Layer[]; assets?: { id: string; layers?: Layer[] }[] }

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
const DEG = Math.PI / 180;

// ---- values ---------------------------------------------------------------------------------------------------------

const isKeyframes = (k: unknown): k is Keyframe[] =>
  Array.isArray(k) && k.length > 0 && typeof k[0] === 'object' && k[0] !== null && 't' in (k[0] as object);

// Cubic-bezier easing as CSS has it: control points (x1, y1), (x2, y2); solve x(t) = p, return y(t).
function ease(x1: number, y1: number, x2: number, y2: number, p: number): number {
  if (x1 === y1 && x2 === y2) return p;
  const at = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  let lo = 0;
  let hi = 1;
  let t = p;
  for (let n = 0; n < 24; n++) {
    const x = at(x1, x2, t);
    if (Math.abs(x - p) < 1e-5) break;
    if (x < p) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return at(y1, y2, t);
}

const pick = (v: number | number[] | undefined, i: number, fallback: number) =>
  v === undefined ? fallback : Array.isArray(v) ? (v[Math.min(i, v.length - 1)] ?? fallback) : v;

function lerp(a: unknown, b: unknown, p: (i: number) => number, i = 0): unknown {
  if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * p(i);
  if (Array.isArray(a) && Array.isArray(b)) {
    // A shape keyframe holds [shape]; a vector holds numbers, eased per dimension.
    return a.map((x, j) => lerp(x, b[j] ?? x, p, typeof x === 'number' ? j : i));
  }
  if (a && b && typeof a === 'object' && 'v' in a) {
    const s = a as { c: boolean; v: unknown; i: unknown; o: unknown };
    const e = b as typeof s;
    return { c: s.c, v: lerp(s.v, e.v, p), i: lerp(s.i, e.i, p), o: lerp(s.o, e.o, p) };
  }
  return a;
}

// Spatial keyframes (position with to/ti) move along a cubic, at constant speed: the eased progress is a share of its length.
const spatial = new WeakMap<Keyframe, { pts: number[][]; lens: number[] }>();
function along(kf: Keyframe, from: number[], to: number[], p: number): number[] {
  let table = spatial.get(kf);
  if (!table) {
    const c1 = from.map((x, j) => x + (kf.to?.[j] ?? 0));
    const c2 = to.map((x, j) => x + (kf.ti?.[j] ?? 0));
    const pts: number[][] = [];
    const lens: number[] = [0];
    for (let n = 0; n <= 24; n++) {
      const t = n / 24;
      const u = 1 - t;
      pts.push(from.map((x, j) => u * u * u * x + 3 * u * u * t * (c1[j] ?? 0) + 3 * u * t * t * (c2[j] ?? 0) + t * t * t * (to[j] ?? 0)));
      if (n > 0) lens.push((lens[n - 1] ?? 0) + Math.hypot(...pts[n]!.map((x, j) => x - (pts[n - 1]![j] ?? 0))));
    }
    table = { pts, lens };
    spatial.set(kf, table);
  }
  const want = p * (table.lens.at(-1) ?? 0);
  let n = 1;
  while (n < table.lens.length - 1 && (table.lens[n] ?? 0) < want) n++;
  const l0 = table.lens[n - 1] ?? 0;
  const l1 = table.lens[n] ?? l0;
  const f = l1 > l0 ? (want - l0) / (l1 - l0) : 0;
  return table.pts[n - 1]!.map((x, j) => x + ((table.pts[n]![j] ?? x) - x) * f);
}

/** The value of an animated property at frame `t` (static values come back as stored). */
export function valueAt(prop: Prop | undefined, t: number): unknown {
  if (!prop) return undefined;
  const k = prop.k;
  if (!isKeyframes(k)) return k;
  const first = k[0]!;
  if (t <= first.t) return first.s ?? first.e;
  for (let j = 0; j < k.length - 1; j++) {
    const a = k[j]!;
    const b = k[j + 1]!;
    if (t >= b.t) continue;
    const from = a.s;
    const to = a.e ?? b.s ?? from;
    if (a.h === 1) return from;
    const span = b.t - a.t;
    const raw = span > 0 ? (t - a.t) / span : 1;
    const p = (i: number) => (a.o && a.i ? ease(pick(a.o.x, i, 0), pick(a.o.y, i, 0), pick(a.i.x, i, 1), pick(a.i.y, i, 1), raw) : raw);
    if ((a.to || a.ti) && Array.isArray(from) && Array.isArray(to) && typeof from[0] === 'number') {
      return along(a, from as number[], to as number[], p(0));
    }
    return lerp(from, to, p);
  }
  const last = k[k.length - 1]!;
  return last.s ?? k[k.length - 2]?.e ?? first.s;
}

const num = (prop: Prop | undefined, t: number, fallback: number): number => {
  const v = valueAt(prop, t);
  const n = Array.isArray(v) ? v[0] : v;
  return typeof n === 'number' ? n : fallback;
};
const vec = (prop: Prop | undefined, t: number, fallback: number[]): number[] => {
  const v = valueAt(prop, t);
  return Array.isArray(v) ? (v as number[]) : typeof v === 'number' ? [v, v] : fallback;
};

// ---- matrices -------------------------------------------------------------------------------------------------------

const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const rotate = (rad: number): Mat => [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0];

/** position · rotation · skew · scale · −anchor, as After Effects applies a transform. */
function local(ks: Transform | undefined, t: number): Mat {
  if (!ks) return IDENTITY;
  const p = ks.p?.s ? [num(ks.p.x, t, 0), num(ks.p.y, t, 0)] : vec(ks.p, t, [0, 0]);
  const a = vec(ks.a, t, [0, 0]);
  const s = vec(ks.s, t, [100, 100]);
  const r = num(ks.r ?? ks.rz, t, 0);
  let m: Mat = [1, 0, 0, 1, p[0] ?? 0, p[1] ?? 0];
  if (r) m = mul(m, rotate(r * DEG));
  const sk = num(ks.sk, t, 0);
  if (sk) {
    const sa = num(ks.sa, t, 0) * DEG;
    m = mul(mul(mul(m, rotate(sa)), [1, 0, Math.tan(-sk * DEG), 1, 0, 0]), rotate(-sa));
  }
  m = mul(m, [(s[0] ?? 100) / 100, 0, 0, (s[1] ?? 100) / 100, 0, 0]);
  return mul(m, [1, 0, 0, 1, -(a[0] ?? 0), -(a[1] ?? 0)]);
}

// ---- paths ----------------------------------------------------------------------------------------------------------

const KAPPA = 0.5522847498;

function shapePath(item: Shape, t: number): Bezier | null {
  if (item.ty === 'sh') {
    let v = valueAt(item.ks, t);
    if (Array.isArray(v)) v = v[0];
    if (!v || typeof v !== 'object' || !('v' in v)) return null;
    const s = v as { c?: boolean; v: Pt[]; i?: Pt[]; o?: Pt[] };
    if (!s.v.length) return null;
    return { closed: !!s.c, v: s.v, i: s.i ?? s.v.map(() => [0, 0]), o: s.o ?? s.v.map(() => [0, 0]) };
  }
  const [cx = 0, cy = 0] = vec(item.p, t, [0, 0]);
  const [w = 0, h = 0] = vec(item.s, t, [0, 0]);
  const rx = w / 2;
  const ry = h / 2;
  let out: Bezier;
  if (item.ty === 'el') {
    out = {
      closed: true,
      v: [[cx, cy - ry], [cx + rx, cy], [cx, cy + ry], [cx - rx, cy]],
      i: [[-rx * KAPPA, 0], [0, -ry * KAPPA], [rx * KAPPA, 0], [0, ry * KAPPA]],
      o: [[rx * KAPPA, 0], [0, ry * KAPPA], [-rx * KAPPA, 0], [0, -ry * KAPPA]],
    };
  } else if (item.ty === 'rc') {
    // Roundness is not drawn: the packs have no rectangles at all.
    out = { closed: true, v: [[cx + rx, cy - ry], [cx + rx, cy + ry], [cx - rx, cy + ry], [cx - rx, cy - ry]], i: [[0, 0], [0, 0], [0, 0], [0, 0]], o: [[0, 0], [0, 0], [0, 0], [0, 0]] };
  } else {
    return null;
  }
  // d = 3: drawn the other way round (it matters to trim paths).
  if (item.d === 3) out = { closed: true, v: [...out.v].reverse(), i: [...out.o].reverse(), o: [...out.i].reverse() };
  return out;
}

type Seg = [Pt, Pt, Pt, Pt];
const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];

function segments(b: Bezier): Seg[] {
  const out: Seg[] = [];
  const n = b.v.length;
  const last = b.closed ? n : n - 1;
  for (let k = 0; k < last; k++) {
    const p0 = b.v[k]!;
    const p3 = b.v[(k + 1) % n]!;
    out.push([p0, add(p0, b.o[k] ?? [0, 0]), add(p3, b.i[(k + 1) % n] ?? [0, 0]), p3]);
  }
  return out;
}

const point = ([p0, c1, c2, p3]: Seg, t: number): Pt => {
  const u = 1 - t;
  const f = (j: 0 | 1) => u * u * u * p0[j] + 3 * u * u * t * c1[j] + 3 * u * t * t * c2[j] + t * t * t * p3[j];
  return [f(0), f(1)];
};

/** Length table of a segment: SAMPLES + 1 cumulative lengths at t = n / SAMPLES. */
const SAMPLES = 12;
function lengths(seg: Seg): number[] {
  const out = [0];
  let prev = seg[0];
  for (let n = 1; n <= SAMPLES; n++) {
    const p = point(seg, n / SAMPLES);
    out.push((out[n - 1] ?? 0) + Math.hypot(p[0] - prev[0], p[1] - prev[1]));
    prev = p;
  }
  return out;
}
/** The t at which the segment is `len` long: the table finds the cell, a finer walk inside it finds the point. */
function tAt(seg: Seg, table: number[], len: number): number {
  let n = 1;
  while (n < SAMPLES && (table[n] ?? 0) < len) n++;
  const t0 = (n - 1) / SAMPLES;
  let at = table[n - 1] ?? 0;
  let prev = point(seg, t0);
  for (let k = 1; k <= FINE; k++) {
    const t = t0 + k / (SAMPLES * FINE);
    const p = point(seg, t);
    const step = Math.hypot(p[0] - prev[0], p[1] - prev[1]);
    if (at + step >= len) return t - (step > 0 ? (1 - (len - at) / step) / (SAMPLES * FINE) : 0);
    at += step;
    prev = p;
  }
  return n / SAMPLES;
}
const FINE = 16;

/** The part of a cubic between t0 and t1 (de Casteljau, twice). */
function split(seg: Seg, t0: number, t1: number): Seg {
  const cut = ([p0, c1, c2, p3]: Seg, t: number): [Seg, Seg] => {
    const l = (a: Pt, b: Pt): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const a = l(p0, c1);
    const b = l(c1, c2);
    const c = l(c2, p3);
    const d = l(a, b);
    const e = l(b, c);
    const f = l(d, e);
    return [[p0, a, d, f], [f, e, c, p3]];
  };
  const right = t0 > 0 ? cut(seg, t0)[1] : seg;
  if (t1 >= 1) return right;
  return cut(right, t0 < 1 ? (t1 - t0) / (1 - t0) : 0)[0];
}

function toBezier(segs: Seg[]): Bezier {
  const v: Pt[] = [segs[0]![0]];
  const i: Pt[] = [[0, 0]];
  const o: Pt[] = [];
  for (const [p0, c1, c2, p3] of segs) {
    o.push([c1[0] - p0[0], c1[1] - p0[1]]);
    v.push(p3);
    i.push([c2[0] - p3[0], c2[1] - p3[1]]);
  }
  o.push([0, 0]);
  return { closed: false, v, i, o };
}

/** The pieces of `b` between lengths [from, to] (0 <= from < to <= its length). */
function piece(b: Bezier, from: number, to: number): Bezier | null {
  const out: Seg[] = [];
  let at = 0;
  for (const seg of segments(b)) {
    const table = lengths(seg);
    const len = table[SAMPLES] ?? 0;
    const s = Math.max(from, at);
    const e = Math.min(to, at + len);
    if (e > s && len > 0) out.push(split(seg, tAt(seg, table, s - at), tAt(seg, table, e - at)));
    at += len;
  }
  return out.length ? toBezier(out) : null;
}

const pathLength = (b: Bezier) => segments(b).reduce((sum, seg) => sum + (lengths(seg)[SAMPLES] ?? 0), 0);

/** Trim paths, per input path: its kept pieces (null = the range is full, keep every path as is). */
function trimEach(paths: Bezier[], start: number, end: number, offset: number, mode: number): Bezier[][] | null {
  let s = Math.min(start, end) / 100;
  let e = Math.max(start, end) / 100;
  if (e - s >= 1) return null;
  if (e - s <= 0) return paths.map(() => []);
  const shift = offset / 360;
  s += shift;
  e += shift;
  // Normalise to s in [0, 1): a range past 1 wraps to the start.
  const turn = Math.floor(s);
  s -= turn;
  e -= turn;
  const ranges: [number, number][] = e > 1 ? [[s, 1], [0, e - 1]] : [[s, e]];
  const cut = (b: Bezier, total: number, base: number, len: number): Bezier[] => {
    const out: Bezier[] = [];
    for (const [a, z] of ranges) {
      const from = Math.max(a * total - base, 0);
      const to = Math.min(z * total - base, len);
      if (to > from) {
        const p = piece(b, from, to);
        if (p) out.push(p);
      }
    }
    return out;
  };
  if (mode === 1) {
    const lens = paths.map(pathLength);
    const total = lens.reduce((x, y) => x + y, 0);
    let base = 0;
    return paths.map((b, j) => {
      const out = cut(b, total, base, lens[j] ?? 0);
      base += lens[j] ?? 0;
      return out;
    });
  }
  return paths.map((b) => {
    const len = pathLength(b);
    return cut(b, len, 0, len);
  });
}

/**
 * Trim paths: keep start%..end% of the paths, shifted by `offset` degrees. Mode 1 trims them as one path laid end to end,
 * mode 2 each on its own. A full range keeps the paths as they are; an empty one drops them.
 */
export function trimPath(paths: Bezier[], start: number, end: number, offset: number, mode: number): Bezier[] {
  return trimEach(paths, start, end, offset, mode)?.flat() ?? paths;
}

// ---- drawing --------------------------------------------------------------------------------------------------------

interface PathRef { b: Bezier; m: Mat }
interface Paint { item: Shape; paths: PathRef[]; m: Mat; alpha: number }

const rgb = (c: number[], alpha = 1) =>
  `rgba(${Math.round((c[0] ?? 0) * 255)},${Math.round((c[1] ?? 0) * 255)},${Math.round((c[2] ?? 0) * 255)},${alpha})`;
const CAPS = ['butt', 'butt', 'round', 'square'] as const;
const JOINS = ['miter', 'miter', 'round', 'bevel'] as const;

function trace(ctx: Ctx, b: Bezier) {
  const v = b.v;
  const n = v.length;
  ctx.moveTo(v[0]![0], v[0]![1]);
  const curve = (from: number, to: number) => {
    const p0 = v[from]!;
    const p3 = v[to]!;
    const o = b.o[from] ?? [0, 0];
    const i = b.i[to] ?? [0, 0];
    ctx.bezierCurveTo(p0[0] + o[0], p0[1] + o[1], p3[0] + i[0], p3[1] + i[1], p3[0], p3[1]);
  };
  for (let k = 1; k < n; k++) curve(k - 1, k);
  if (b.closed && n > 1) {
    curve(n - 1, 0);
    ctx.closePath();
  }
}

function gradient(ctx: Ctx, item: Shape, t: number): CanvasGradient | string {
  const [sx = 0, sy = 0] = vec(item.s, t, [0, 0]);
  const [ex = 0, ey = 0] = vec(item.e, t, [0, 0]);
  let g: CanvasGradient;
  if (item.t === 2) {
    const r = Math.hypot(ex - sx, ey - sy);
    const h = Math.max(-0.99, Math.min(0.99, num(item.h, t, 0) / 100));
    const ang = Math.atan2(ey - sy, ex - sx) + num(item.a, t, 0) * DEG;
    g = ctx.createRadialGradient(sx + Math.cos(ang) * h * r, sy + Math.sin(ang) * h * r, 0, sx, sy, r);
  } else {
    g = ctx.createLinearGradient(sx, sy, ex, ey);
  }
  const count = item.g?.p ?? 0;
  const data = vec(item.g?.k, t, []);
  // [offset, r, g, b] × count, then optional [offset, alpha] pairs.
  const alphas: [number, number][] = [];
  for (let j = count * 4; j + 1 < data.length; j += 2) alphas.push([data[j] ?? 0, data[j + 1] ?? 1]);
  const alphaAt = (off: number) => {
    if (!alphas.length) return 1;
    const after = alphas.findIndex(([o]) => o >= off);
    if (after <= 0) return (alphas[after === -1 ? alphas.length - 1 : 0]![1]);
    const [o0, a0] = alphas[after - 1]!;
    const [o1, a1] = alphas[after]!;
    return o1 > o0 ? a0 + ((a1 - a0) * (off - o0)) / (o1 - o0) : a1;
  };
  for (let j = 0; j < count; j++) {
    const off = Math.max(0, Math.min(1, data[j * 4] ?? 0));
    g.addColorStop(off, rgb([data[j * 4 + 1] ?? 0, data[j * 4 + 2] ?? 0, data[j * 4 + 3] ?? 0], alphaAt(off)));
  }
  return g;
}

const setMat = (ctx: Ctx, m: Mat) => ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);

function paint(ctx: Ctx, op: Paint, t: number) {
  const { item } = op;
  const opacity = op.alpha * (num(item.o, t, 100) / 100);
  if (opacity <= 0 || !op.paths.length) return;
  ctx.beginPath();
  for (const ref of op.paths) {
    setMat(ctx, ref.m);
    trace(ctx, ref.b);
  }
  // Styles (line width, gradient points) are in the style's own group space.
  setMat(ctx, op.m);
  ctx.globalAlpha = opacity;
  const style = item.ty === 'gf' || item.ty === 'gs' ? gradient(ctx, item, t) : rgb(vec(item.c, t, [0, 0, 0]));
  if (item.ty === 'fl' || item.ty === 'gf') {
    ctx.fillStyle = style;
    ctx.fill(item.r === 2 ? 'evenodd' : 'nonzero');
    return;
  }
  ctx.strokeStyle = style;
  ctx.lineWidth = num(item.w, t, 1);
  ctx.lineCap = CAPS[item.lc ?? 1] ?? 'butt';
  ctx.lineJoin = JOINS[item.lj ?? 1] ?? 'miter';
  ctx.miterLimit = item.ml ?? 4;
  const dashes = Array.isArray(item.d) ? item.d : [];
  ctx.setLineDash(dashes.filter((d) => d.n !== 'o').map((d) => num(d.v, t, 0)));
  ctx.lineDashOffset = num(dashes.find((d) => d.n === 'o')?.v, t, 0);
  ctx.stroke();
}

/**
 * A shape list in paint order (bottom first) plus every path in it, for the styles of the enclosing group. A style
 * paints the paths above it in its group, sub-groups included; an earlier item is drawn on top of a later one.
 */
function collect(items: Shape[], t: number, m: Mat, alpha: number): { ops: Paint[]; paths: PathRef[] } {
  const topFirst: Paint[][] = [];
  let paths: PathRef[] = [];
  for (const item of items) {
    if (item.hd) continue;
    switch (item.ty) {
      case 'sh':
      case 'el':
      case 'rc': {
        const b = shapePath(item, t);
        if (b) paths.push({ b, m });
        break;
      }
      case 'gr': {
        const it = item.it ?? [];
        const tr = it.find((x) => x.ty === 'tr') as Transform | undefined;
        const child = collect(it, t, mul(m, local(tr, t)), alpha * (num(tr?.o, t, 100) / 100));
        topFirst.push(child.ops);
        paths.push(...child.paths);
        break;
      }
      case 'fl':
      case 'st':
      case 'gf':
      case 'gs':
        topFirst.push([{ item, paths: [...paths], m, alpha }]);
        break;
      case 'tm': {
        const kept = trimEach(paths.map((p) => p.b), num(item.s, t, 0), num(item.e, t, 100), num(item.o, t, 0), item.m ?? 1);
        // Each piece keeps the matrix of the path it was cut from.
        if (kept) paths = paths.flatMap((p, j) => (kept[j] ?? []).map((b) => ({ b, m: p.m })));
        break;
      }
      default:
        break;
    }
  }
  return { ops: topFirst.reverse().flat(), paths };
}

export interface RawLottieDeps {
  /** A scratch context of the canvas size, for mattes (default: a fresh OffscreenCanvas). */
  buffer?(width: number, height: number): Ctx;
}

// Parsed files by text: the worker fetches each clip once and plays it many times.
const parsed = new Map<string, Root>();
function parse(data: string): Root {
  const hit = parsed.get(data);
  if (hit) return hit;
  const json = JSON.parse(data) as Partial<Root>;
  if (!Array.isArray(json.layers) || typeof json.op !== 'number' || typeof json.w !== 'number' || typeof json.h !== 'number') {
    throw new Error('not a Lottie file');
  }
  const root = { fr: 60, ip: 0, ...json } as Root;
  parsed.set(data, root);
  if (parsed.size > 32) parsed.delete(parsed.keys().next().value as string);
  return root;
}

export class RawLottie implements LottieAnimation {
  readonly isLoaded = true;
  readonly totalFrames: number;
  readonly duration: number;
  private readonly root: Root;
  private readonly ctx: Ctx;
  private readonly makeBuffer: (w: number, h: number) => Ctx;
  private readonly buffers: Ctx[] = [];
  private readonly assets = new Map<string, Layer[]>();
  private readonly byInd = new WeakMap<Layer[], Map<number, Layer>>();
  private depth = 0;

  constructor(config: LottieConfig, deps: RawLottieDeps = {}) {
    this.root = parse(config.data);
    const ctx = config.canvas.getContext('2d') as Ctx | null;
    if (!ctx) throw new Error('no 2d context');
    this.ctx = ctx;
    this.makeBuffer = deps.buffer ?? ((w, h) => new OffscreenCanvas(w, h).getContext('2d')!);
    this.totalFrames = Math.max(0, this.root.op - this.root.ip);
    this.duration = this.root.fr > 0 ? this.totalFrames / this.root.fr : 0;
    for (const a of this.root.assets ?? []) if (a.layers) this.assets.set(a.id, a.layers);
  }

  // Loaded in the constructor: a 'load' listener is never needed (the player checks isLoaded first).
  addEventListener(): void {}

  destroy(): void {
    this.buffers.length = 0;
  }

  setFrame(frame: number): void {
    const { ctx, root } = this;
    const { width, height } = ctx.canvas;
    setMat(ctx, IDENTITY);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, width, height);
    // Fit the comp in the canvas, centred (xMidYMid meet).
    const scale = Math.min(width / root.w, height / root.h);
    const base: Mat = [scale, 0, 0, scale, (width - root.w * scale) / 2, (height - root.h * scale) / 2];
    this.comp(ctx, root.layers, root.ip + frame, base, 1);
  }

  private index(layers: Layer[]): Map<number, Layer> {
    let map = this.byInd.get(layers);
    if (!map) {
      map = new Map();
      for (const l of layers) if (l.ind !== undefined) map.set(l.ind, l);
      this.byInd.set(layers, map);
    }
    return map;
  }

  /** The layer's matrix in its comp, through its parents. */
  private world(l: Layer, T: number, byInd: Map<number, Layer>): Mat {
    let m = local(l.ks, T);
    let p = l.parent === undefined ? undefined : byInd.get(l.parent);
    for (let hops = 0; p && hops < 32; hops++) {
      m = mul(local(p.ks, T), m);
      p = p.parent === undefined ? undefined : byInd.get(p.parent);
    }
    return m;
  }

  private comp(ctx: Ctx, layers: Layer[], T: number, base: Mat, alpha: number) {
    const byInd = this.index(layers);
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i]!;
      if (l.td) continue; // a matte source: drawn by the layer under it
      const matte = l.tt ? layers[i - 1] : undefined;
      if (matte?.td) this.matted(ctx, l, matte, T, base, alpha, byInd);
      else this.layer(ctx, l, T, base, alpha, byInd);
    }
  }

  private layer(ctx: Ctx, l: Layer, T: number, base: Mat, alpha: number, byInd: Map<number, Layer>) {
    if (l.hd || T < l.ip || T >= l.op) return;
    const o = alpha * (num(l.ks.o, T, 100) / 100);
    if (o <= 0) return;
    const m = mul(base, this.world(l, T, byInd));
    if (l.ty === 4) {
      for (const op of collect(l.shapes ?? [], T, m, o).ops) paint(ctx, op, T);
    } else if (l.ty === 0) {
      const inner = l.refId ? this.assets.get(l.refId) : undefined;
      if (!inner) return;
      ctx.save();
      setMat(ctx, m);
      ctx.beginPath();
      ctx.rect(0, 0, l.w ?? this.root.w, l.h ?? this.root.h);
      ctx.clip();
      this.comp(ctx, inner, (T - (l.st ?? 0)) / (l.sr ?? 1), m, o);
      ctx.restore();
    } else if (l.ty === 1) {
      setMat(ctx, m);
      ctx.globalAlpha = o;
      ctx.fillStyle = l.sc ?? '#000';
      ctx.beginPath();
      ctx.rect(0, 0, l.sw ?? 0, l.sh ?? 0);
      ctx.fill();
    }
  }

  // Track matte: the layer and its matte are drawn on two scratch canvases, the matte cuts the layer (alpha: keep where
  // the matte is; inverted: where it is not; luma is treated as alpha), and the result goes on the canvas in one blit.
  private matted(ctx: Ctx, l: Layer, matte: Layer, T: number, base: Mat, alpha: number, byInd: Map<number, Layer>) {
    if (l.hd || T < l.ip || T >= l.op) return;
    const { width, height } = ctx.canvas;
    const content = this.scratch(this.depth * 2, width, height);
    const mask = this.scratch(this.depth * 2 + 1, width, height);
    this.depth++;
    try {
      this.layer(content, l, T, base, alpha, byInd);
      this.layer(mask, matte, T, base, 1, byInd);
    } finally {
      this.depth--;
    }
    setMat(content, IDENTITY);
    content.globalAlpha = 1;
    content.globalCompositeOperation = l.tt === 2 || l.tt === 4 ? 'destination-out' : 'destination-in';
    content.drawImage(mask.canvas, 0, 0);
    content.globalCompositeOperation = 'source-over';
    setMat(ctx, IDENTITY);
    ctx.globalAlpha = 1;
    ctx.drawImage(content.canvas, 0, 0);
  }

  private scratch(slot: number, width: number, height: number): Ctx {
    let b = this.buffers[slot];
    if (!b || b.canvas.width !== width || b.canvas.height !== height) {
      b = this.makeBuffer(width, height);
      this.buffers[slot] = b;
    }
    setMat(b, IDENTITY);
    b.globalAlpha = 1;
    b.clearRect(0, 0, width, height);
    return b;
  }
}
