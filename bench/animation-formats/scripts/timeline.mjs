// One source of truth for the reaction animation. Every format is generated from this.
// Canvas is 128x128 units, 2 s loop.

export const SIZE = 128;
export const DURATION = 2; // seconds
export const HEART_CENTER = [64, 70];
export const BURST_CENTER = [64, 64];
export const HEART_COLOR = '#ff3b5c';
export const PARTICLE_COLORS = ['#ff3b5c', '#ffb02e'];
export const PARTICLE_RADIUS = 5;
export const PARTICLE_DISTANCE = 54;

// Cubic-bezier easings, [x1, y1, x2, y2] (same meaning as CSS cubic-bezier()).
export const EASE_IN_OUT = [0.42, 0, 0.58, 1];
export const EASE_OUT = [0, 0, 0.58, 1];

// Keyframes: { t: seconds, v: value }. Easing applies to the segment that starts at a key.
export const heartScale = [
  { t: 0.0, v: 1.0 },
  { t: 0.3, v: 1.25 },
  { t: 0.6, v: 0.92 },
  { t: 0.9, v: 1.0 },
  { t: 2.0, v: 1.0 },
];
export const heartRotation = [ // degrees, the "slight wobble"
  { t: 0.0, v: 0 },
  { t: 0.3, v: -6 },
  { t: 0.6, v: 4 },
  { t: 0.9, v: 0 },
  { t: 2.0, v: 0 },
];

// Particles: visible from BURST_START to BURST_END, flying out and fading.
export const BURST_START = 0.2;
export const BURST_END = 1.0;
export const particles = Array.from({ length: 8 }, (_, k) => {
  const a = (k * Math.PI) / 4 - Math.PI / 2;
  return {
    color: PARTICLE_COLORS[k % 2],
    dx: Math.round(Math.cos(a) * PARTICLE_DISTANCE * 100) / 100,
    dy: Math.round(Math.sin(a) * PARTICLE_DISTANCE * 100) / 100,
  };
});
// Within the burst: progress 0 → 1 with EASE_OUT; opacity 1 → 0, scale 1 → 0.4.
export const PARTICLE_END_SCALE = 0.4;

// Heart outline centred on (0,0): vertices with in/out tangents relative to the vertex
// (the Lottie shape model; SVG and canvas paths are derived from it).
export const heartPath = {
  v: [[0, 34], [-40, -10], [-20, -34], [0, -20], [20, -34], [40, -10]],
  i: [[14, -12], [0, 20], [-12, 0], [-4, -10], [-12, 0], [0, -14]],
  o: [[-14, -12], [0, -14], [12, 0], [4, -10], [12, 0], [0, 20]],
};

export function heartSvgPath() {
  const { v, i, o } = heartPath;
  let d = `M${v[0][0]} ${v[0][1]}`;
  for (let k = 0; k < v.length; k++) {
    const a = v[k], b = v[(k + 1) % v.length];
    const c1 = [a[0] + o[k][0], a[1] + o[k][1]];
    const c2 = [b[0] + i[(k + 1) % v.length][0], b[1] + i[(k + 1) % v.length][1]];
    d += `C${c1[0]} ${c1[1]} ${c2[0]} ${c2[1]} ${b[0]} ${b[1]}`;
  }
  return d + 'Z';
}

// Solve a CSS cubic-bezier for y at x (Newton + bisection fallback).
export function bezier([x1, y1, x2, y2], x) {
  const cx = (t) => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3;
  const cy = (t) => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
  let lo = 0, hi = 1, t = x;
  for (let n = 0; n < 40; n++) {
    const xt = cx(t);
    if (Math.abs(xt - x) < 1e-6) break;
    if (xt < x) lo = t; else hi = t;
    t = (lo + hi) / 2;
  }
  return cy(t);
}

export function sample(keys, time, easing = EASE_IN_OUT) {
  if (time <= keys[0].t) return keys[0].v;
  for (let k = 0; k < keys.length - 1; k++) {
    const a = keys[k], b = keys[k + 1];
    if (time <= b.t) return a.v + (b.v - a.v) * bezier(easing, (time - a.t) / (b.t - a.t));
  }
  return keys[keys.length - 1].v;
}

// Full state at time t (seconds), used by the raster renderer.
export function stateAt(time) {
  const burst = time >= BURST_START && time < BURST_END
    ? bezier(EASE_OUT, (time - BURST_START) / (BURST_END - BURST_START))
    : null;
  return {
    heart: { scale: sample(heartScale, time), rotation: sample(heartRotation, time) },
    particles: particles.map((p) => burst === null
      ? { ...p, visible: false }
      : {
        ...p,
        visible: true,
        x: BURST_CENTER[0] + p.dx * burst,
        y: BURST_CENTER[1] + p.dy * burst,
        opacity: 1 - burst,
        scale: 1 + (PARTICLE_END_SCALE - 1) * burst,
      }),
  };
}

// ---------- SVG markup + CSS keyframes (reaction.svg, and the code-only rows on the page) ----------
const pct = (t) => `${+((t / DURATION) * 100).toFixed(3)}%`;
export const cssBezier = (e) => `cubic-bezier(${e.join(',')})`;

// `prefix` namespaces class and keyframe names so the page can inject the CSS once per run.
// Root <svg> needs class `${prefix}r`; the heart group is `${prefix}h`, particles `${prefix}p`.
export function svgParts(prefix = '') {
  const c = (n) => prefix + n;
  const heartFrames = heartScale.map((k, n) =>
    `${pct(k.t)}{transform:rotate(${heartRotation[n].v}deg) scale(${k.v})}`).join('');
  const particleCss = particles.map((p, n) =>
    `.${c(`p${n}`)}{animation-name:${c(`p${n}`)}}@keyframes ${c(`p${n}`)}{` +
    `0%,${pct(BURST_START - 0.0001)}{opacity:0;transform:translate(0,0) scale(1)}` +
    `${pct(BURST_START)}{opacity:1;transform:translate(0,0) scale(1)}` +
    `${pct(BURST_END)},100%{opacity:0;transform:translate(${p.dx}px,${p.dy}px) scale(${PARTICLE_END_SCALE})}}`).join('');
  const css = `.${c('r')} g{transform-box:view-box;transform-origin:0 0}` +
    `.${c('h')}{animation:${c('h')} ${DURATION}s ${cssBezier(EASE_IN_OUT)} infinite}@keyframes ${c('h')}{${heartFrames}}` +
    `.${c('p')}{opacity:0;animation-duration:${DURATION}s;animation-timing-function:${cssBezier(EASE_OUT)};animation-iteration-count:infinite}` +
    particleCss +
    `.${c('once')} .${c('h')},.${c('once')} .${c('p')}{animation-iteration-count:1}`;
  const dots = particles.map((p, n) =>
    `<g class="${c('p')} ${c(`p${n}`)}"><circle r="${PARTICLE_RADIUS}" fill="${p.color}"/></g>`).join('');
  const body = `<g transform="translate(${BURST_CENTER.join(' ')})">${dots}</g>` +
    `<g transform="translate(${HEART_CENTER.join(' ')})"><g class="${c('h')}"><path d="${heartSvgPath()}" fill="${HEART_COLOR}"/></g></g>`;
  return { css, body };
}

// Web Animations API keyframes for the same timeline.
export function waapiKeyframes() {
  const heart = heartScale.map((k, n) => ({
    offset: k.t / DURATION,
    transform: `rotate(${heartRotation[n].v}deg) scale(${k.v})`,
    easing: cssBezier(EASE_IN_OUT),
  }));
  const a = BURST_START / DURATION, b = BURST_END / DURATION;
  const dots = particles.map((p) => [
    { offset: 0, opacity: 0, transform: 'translate(0px,0px) scale(1)' },
    { offset: a - 0.00001, opacity: 0, transform: 'translate(0px,0px) scale(1)' },
    { offset: a, opacity: 1, transform: 'translate(0px,0px) scale(1)', easing: cssBezier(EASE_OUT) },
    { offset: b, opacity: 0, transform: `translate(${p.dx}px,${p.dy}px) scale(${PARTICLE_END_SCALE})` },
    { offset: 1, opacity: 0, transform: `translate(${p.dx}px,${p.dy}px) scale(${PARTICLE_END_SCALE})` },
  ]);
  return { heart, dots };
}
