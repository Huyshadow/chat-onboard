// Scenario runner + metrics. No UI here; main.js and the Playwright runner both call run().
import { FORMATS, SOURCES } from './formats.js';

export const DEFAULTS = {
  rounds: 3,
  sizePx: 32,
  gridCounts: [1, 10, 50, 100],
  formats: FORMATS.map((f) => f.id),
  scenarios: ['grid', 'churn', 'scroll'],
  warmupMs: 1000,
  measureMs: 5000,
  cooldownMs: 500,
  firstFrameTimeoutMs: 3000,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const heap = () => performance.memory?.usedJSHeapSize ?? null;

export function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
const median = (xs) => quantile(xs.filter((x) => x !== null && x !== undefined), 0.5);

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })])
    .finally(() => clearTimeout(t));
}

// ---------- sources ----------
export async function loadDefaultSources(base = './assets/') {
  const out = {};
  await Promise.all(Object.entries(SOURCES).map(async ([id, s]) => {
    const res = await fetch(base + s.file, { cache: 'no-store' });
    // Vite's dev server answers missing files with index.html, so check the type too.
    if (!res.ok || (res.headers.get('content-type') || '').includes('text/html')) return;
    out[id] = { name: s.file, origin: 'generated', bytes: new Uint8Array(await res.arrayBuffer()) };
  }));
  return out;
}

async function gzipSize(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return (await new Response(stream).arrayBuffer()).byteLength;
}

export async function fileSizes(sources) {
  const out = {};
  for (const [id, s] of Object.entries(sources)) out[id] = { name: s.name, raw: s.bytes.byteLength, gzip: await gzipSize(s.bytes) };
  return out;
}

// ---------- probes ----------
function frameSampler() {
  const deltas = [];
  let last = null, id, on = true;
  const tick = (t) => {
    if (!on) return;
    if (last !== null) deltas.push(t - last);
    last = t;
    id = requestAnimationFrame(tick);
  };
  id = requestAnimationFrame(tick);
  return () => { on = false; cancelAnimationFrame(id); return deltas; };
}

function longTaskProbe() {
  const entries = [];
  let obs = null;
  try {
    obs = new PerformanceObserver((l) => entries.push(...l.getEntries()));
    obs.observe({ type: 'longtask' });
  } catch { /* Safari/Firefox: no longtask */ }
  return () => {
    if (!obs) return null;
    entries.push(...obs.takeRecords());
    obs.disconnect();
    return entries;
  };
}

// ---------- scenarios ----------
function buildScrollList(stage) {
  const scroller = document.createElement('div');
  scroller.className = 'scroller';
  const slots = [];
  for (let i = 0; i < 200; i++) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="msg">Message #${i + 1} — lorem ipsum dolor sit amet</span><span class="reacts"></span>`;
    const bar = row.lastChild;
    for (let k = 0; k < 3; k++) slots.push(bar);
    scroller.appendChild(row);
  }
  stage.appendChild(scroller);
  return { scroller, slots };
}

function autoScroll(scroller, ms) {
  const max = scroller.scrollHeight - scroller.clientHeight;
  const t0 = performance.now();
  let id;
  const step = (t) => {
    const p = Math.min(1, (t - t0) / ms);
    scroller.scrollTop = max * p;
    if (p < 1) id = requestAnimationFrame(step);
  };
  id = requestAnimationFrame(step);
  return () => cancelAnimationFrame(id);
}

async function runOnce(format, source, scenario, cfg, stage) {
  const { sizePx, warmupMs, measureMs, cooldownMs, firstFrameTimeoutMs } = cfg;
  stage.replaceChildren();
  window.gc?.();
  await sleep(50);

  const heap0 = heap();
  const stopLongTasks = longTaskProbe();
  const ctx = await format.prepare(source);
  const live = new Set();
  const pending = [];
  const ttff = [];
  let ttffFail = 0;

  const mount = (parent, loop) => {
    const t0 = performance.now();
    const inst = format.mount(ctx, parent, sizePx, { loop });
    live.add(inst);
    pending.push(withTimeout(inst.ready, firstFrameTimeoutMs)
      .then(() => ttff.push(performance.now() - t0), () => { ttffFail++; }));
    return inst;
  };
  const unmount = (inst) => { if (live.delete(inst)) inst.destroy(); };

  let scroller = null;
  if (scenario.kind === 'grid') {
    const grid = document.createElement('div');
    grid.className = 'grid';
    stage.appendChild(grid);
    for (let i = 0; i < scenario.n; i++) mount(grid, true);
  } else if (scenario.kind === 'scroll') {
    const list = buildScrollList(stage);
    scroller = list.scroller;
    for (const bar of list.slots) mount(bar, true);
  }
  await Promise.all(pending);
  await sleep(warmupMs);

  const stopFrames = frameSampler();
  const animFrames0 = ctx.frames;
  const liveAtStart = live.size;
  const timers = [];
  let stopScroll = () => {};
  if (scenario.kind === 'churn') {
    // A new reaction every 100 ms, plays once, removed after 1 s.
    const t0 = performance.now();
    const iv = setInterval(() => {
      if (performance.now() - t0 >= measureMs) return clearInterval(iv);
      const inst = mount(stage, false);
      timers.push(setTimeout(() => unmount(inst), 1000));
    }, 100);
    timers.push(iv);
  } else if (scenario.kind === 'scroll') {
    stopScroll = autoScroll(scroller, measureMs);
  }
  await sleep(measureMs);
  const deltas = stopFrames();
  const animFrames = ctx.frames - animFrames0;
  stopScroll();
  const heap1 = heap();
  timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
  await Promise.all(pending);
  const longTasks = stopLongTasks();

  for (const inst of [...live]) unmount(inst);
  stage.replaceChildren();
  await format.release(ctx);
  await sleep(cooldownMs);

  const total = deltas.reduce((a, b) => a + b, 0);
  return {
    instances: pending.length,
    ttffP50: quantile(ttff, 0.5),
    ttffP95: quantile(ttff, 0.95),
    ttffFail,
    fpsAvg: deltas.length ? (deltas.length / total) * 1000 : null,
    // Frames the animation's own render loop drew per second, from one sampled instance
    // (Lottie only; not churn, where the sampled instance is unmounted after 1 s).
    // dotLottie freezes offscreen instances, so its sampled (first-row) instance says nothing in scroll.
    animFps: ctx.frames !== undefined && scenario.kind !== 'churn' && liveAtStart
      && !(format.freezesOffscreen && scenario.kind === 'scroll')
      ? animFrames / (measureMs / 1000) : null,
    frameP95: quantile(deltas, 0.95),
    pctOver25: deltas.length ? (deltas.filter((d) => d > 25).length / deltas.length) * 100 : null,
    longTaskCount: longTasks ? longTasks.length : null,
    longTaskMs: longTasks ? longTasks.reduce((a, e) => a + e.duration, 0) : null,
    heapDeltaMB: heap0 !== null && heap1 !== null ? (heap1 - heap0) / 2 ** 20 : null,
  };
}

export function scenarioList(cfg) {
  const out = [];
  for (const s of cfg.scenarios) {
    if (s === 'grid') for (const n of cfg.gridCounts) out.push({ id: `grid-${n}`, kind: 'grid', n });
    else out.push({ id: s, kind: s });
  }
  return out;
}

export const METRICS = [
  { key: 'ttffP50', label: 'TTFF p50 ms', better: 'low', digits: 1 },
  { key: 'ttffP95', label: 'TTFF p95 ms', better: 'low', digits: 1 },
  { key: 'ttffFail', label: 'TTFF timeouts', better: 'low', digits: 0 },
  { key: 'fpsAvg', label: 'FPS avg', better: 'high', digits: 1 },
  { key: 'animFps', label: 'Anim FPS (sampled)', better: 'high', digits: 1 },
  { key: 'frameP95', label: 'p95 frame ms', better: 'low', digits: 1 },
  { key: 'pctOver25', label: '% frames >25ms', better: 'low', digits: 1 },
  { key: 'longTaskCount', label: 'Long tasks', better: 'low', digits: 0 },
  { key: 'longTaskMs', label: 'Long task ms', better: 'low', digits: 0 },
  { key: 'heapDeltaMB', label: 'JS heap Δ MB (approx)', better: 'low', digits: 2 },
];

// Runs every format through every scenario `rounds` times (interleaved to spread drift)
// and reports the per-metric median.
export async function run(userCfg = {}, { sources, stage, onProgress = () => {} }) {
  const cfg = { ...DEFAULTS, ...userCfg };
  const formats = FORMATS.filter((f) => cfg.formats.includes(f.id));
  const scenarios = scenarioList(cfg);
  const skipped = {};
  const active = formats.filter((f) => {
    if (f.source && !sources[f.source]) skipped[f.id] = `no ${SOURCES[f.source].file}`;
    else if (f.supported && !f.supported()) skipped[f.id] = 'not supported by this browser';
    else return true;
  });

  const raw = {};
  const total = cfg.rounds * scenarios.length * active.length;
  let done = 0;
  for (let r = 0; r < cfg.rounds; r++) {
    for (const sc of scenarios) {
      for (const f of active) {
        onProgress(`round ${r + 1}/${cfg.rounds} · ${sc.id} · ${f.label} (${++done}/${total})`);
        let res;
        try {
          res = await runOnce(f, f.source ? sources[f.source] : null, sc, cfg, stage);
        } catch (e) {
          res = { error: String(e?.message || e) };
          stage.replaceChildren();
        }
        ((raw[sc.id] ??= {})[f.id] ??= []).push(res);
      }
    }
  }

  const results = [];
  for (const sc of scenarios) {
    for (const f of formats) {
      const runs = raw[sc.id]?.[f.id];
      if (!runs) { results.push({ scenario: sc.id, format: f.id, group: f.group, label: f.label, skipped: skipped[f.id] }); continue; }
      const row = { scenario: sc.id, format: f.id, group: f.group, label: f.label, instances: runs[0].instances };
      const errors = runs.filter((x) => x.error).map((x) => x.error);
      if (errors.length) row.errors = errors;
      for (const m of METRICS) row[m.key] = median(runs.map((x) => x[m.key]));
      results.push(row);
    }
  }

  return {
    meta: {
      date: new Date().toISOString(),
      userAgent: navigator.userAgent,
      devicePixelRatio,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      config: cfg,
      sources: Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, { name: s.name, origin: s.origin }])),
      skipped,
      heapNote: 'performance.memory is Chrome-only and approximate; GIF/video decode memory is not in the JS heap.',
    },
    fileSizes: await fileSizes(sources),
    results,
    raw,
  };
}
