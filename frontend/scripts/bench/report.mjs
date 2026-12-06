// Renderer benchmark: the run list, the worker pick and report.md (docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md).
// Pure functions over the result.json files that tests/e2e/reaction/renderer-bench.spec.ts writes; renderers.mjs runs the list.

export const BENCH_KINDS = ['thorvg-main', 'thorvg-worker', 'cached-blit-shared', 'lottie-svg', 'lottie-canvas', 'tlottie', 'js-sprite'];
export const SCENARIOS = ['idle', 'load', 'interaction', 'abort-off', 'abort-on'];
export const TARGETS = ['web', 'desktop'];
/** The worker kinds and the pool sizes they are swept over (tlottie has no main-thread mode, so no 0). */
export const SWEEP = [
  { kind: 'thorvg-worker', sizes: range(0, 16) },
  { kind: 'cached-blit-shared', sizes: range(0, 16) },
  { kind: 'tlottie', sizes: range(1, 16) },
];
export const CORES = 8;
const DEFAULT_WORKERS = 2;

function range(a, b) {
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

const envOf = (kind, workers, target, scenario, repeat, runId) => ({
  REACTION_RENDERER: kind, REACTION_WORKERS: String(workers), REACTION_INTERACT_STOP: scenario === 'abort-on' ? '1' : '0',
  BENCH_KIND: kind, BENCH_WORKERS: String(workers), BENCH_SCENARIO: scenario, BENCH_REPEAT: String(repeat), BENCH_RUN_ID: runId, OKR_CLIENT: target,
});

/** Every run in the order it is run: the sweep, then every kind × scenario, then KR1 per kind. */
export function buildRunList({ repeats = 3, only, kinds = BENCH_KINDS } = {}) {
  const out = [];
  const add = (part, kind, workers, target, scenario, repeat) => {
    const runId = `${part}-${kind}-w${workers}-${target}-${scenario}-r${repeat}`;
    out.push({ part, runId, kind, workers, target, scenario, repeat, env: envOf(kind, workers, target, scenario, repeat, runId) });
  };
  if (!only || only === 'sweep') {
    for (const target of TARGETS) for (const { kind, sizes } of SWEEP) {
      if (!kinds.includes(kind)) continue;
      for (const w of sizes) for (let r = 1; r <= repeats; r++) add('sweep', kind, w, target, 'load', r);
    }
  }
  if (!only || only === 'kinds') {
    for (const target of TARGETS) for (const kind of kinds) for (const scenario of SCENARIOS) for (let r = 1; r <= repeats; r++) add('kinds', kind, DEFAULT_WORKERS, target, scenario, r);
  }
  if (!only || only === 'kr1') {
    for (const kind of kinds) for (let r = 1; r <= repeats; r++) add('kr1', kind, DEFAULT_WORKERS, 'web', 'kr1', r);
  }
  // The gate is never part of the full run: only --only gate runs it, always under its own conditions.
  if (only === 'gate') {
    for (const target of TARGETS) for (let r = 1; r <= repeats; r++) {
      add('gate', GATE.kind, GATE.workers, target, GATE.scenario, r);
      Object.assign(out.at(-1).env, { BENCH_NOISE: GATE.noise, BENCH_CPU_THROTTLE: String(GATE.cpuThrottle) });
    }
  }
  return out;
}

/** The regression gate for the shipped renderer (thorvg-worker, 2 workers): the interaction scenario under heavy noise and CPU ×4,
 *  checked on the median of the repeats. Limits sit between the 6 Dec heavy-x4 runs of thorvg-worker (passes) and thorvg-main
 *  (fails): desktop play fps 59 vs 49, page fps 46 vs 28, long tasks 1 vs 35, INP 88 vs 144. Web play fps is not gated: headless
 *  Chromium rasterises the worker canvases in software (worker 800 ms/s vs 190 on desktop), so it measures the test machine. */
export const GATE = {
  kind: 'thorvg-worker', workers: DEFAULT_WORKERS, scenario: 'interaction', noise: 'heavy', cpuThrottle: 4,
  limits: {
    desktop: [['playFpsMin', '>=', 55], ['pageFpsMin', '>=', 35], ['longTasks', '<=', 5], ['inp', '<=', 120], ['heapPeakMb', '<=', 60]],
    web: [['pageFpsMin', '>=', 28], ['longTasks', '<=', 5], ['inp', '<=', 120], ['heapPeakMb', '<=', 60]],
  },
};

/** Gate verdict over result.json files: one check per target × limit on the median of the ok runs; a failed run or a run under
 *  other conditions is a problem, and any problem or failed check fails the gate. `kind` lets the report check another renderer. */
export function checkGate(results, kind = GATE.kind) {
  const mine = results.filter((r) => r.kind === kind && r.workers === GATE.workers && r.scenario === GATE.scenario);
  const problems = [];
  for (const r of mine) {
    if (r.status !== 'ok') problems.push(`${r.runId} ${r.status}${r.reason ? `: ${r.reason}` : ''}`);
    const c = r.conditions;
    if (!c || c.noise !== GATE.noise || c.cpuThrottle !== GATE.cpuThrottle) {
      problems.push(`${r.runId} ran under noise ${c?.noise ?? '?'}, CPU ×${c?.cpuThrottle ?? '?'} (gate needs ${GATE.noise}, ×${GATE.cpuThrottle})`);
    }
  }
  const checks = [];
  for (const target of TARGETS) {
    const ok = mine.filter((r) => r.target === target && r.status === 'ok');
    if (!ok.length) { problems.push(`no ok ${target} run`); continue; }
    for (const [key, op, limit] of GATE.limits[target]) {
      const value = median(ok.map((r) => r.measures?.[key]));
      if (value === null) { checks.push({ target, key, op, limit, value, pass: false, reason: ok.map((r) => r.missing?.[key]).find(Boolean) ?? 'no value' }); continue; }
      checks.push({ target, key, op, limit, value, pass: op === '>=' ? value >= limit : value <= limit });
    }
  }
  return { pass: !problems.length && checks.every((c) => c.pass), checks, problems };
}

const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const spread = (xs) => {
  const v = xs.filter((x) => typeof x === 'number');
  return v.length ? { min: Math.min(...v), max: Math.max(...v) } : null;
};

/** Per worker kind × target: rank sizes by play fps min (higher), then main + worker CPU (lower), then heap (lower), on medians;
 *  the pick = the smallest size within 5 % of the best one's fps, or whose fps spread overlaps the best one's. */
export function pickWorkers(results) {
  const groups = new Map();
  for (const r of results) {
    if (r.status !== 'ok' || r.scenario !== 'load') continue;
    const key = `${r.kind}|${r.target}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const sizes = groups.get(key);
    if (!sizes.has(r.workers)) sizes.set(r.workers, []);
    sizes.get(r.workers).push(r.measures ?? {});
  }
  const picks = [];
  for (const [key, sizes] of groups) {
    const [kind, target] = key.split('|');
    const rows = [...sizes].map(([workers, ms]) => ({
      workers,
      fps: median(ms.map((m) => m.playFpsMin)),
      fpsSpread: spread(ms.map((m) => m.playFpsMin)),
      cpu: median(ms.map((m) => (m.mainMsPerS ?? 0) + (m.workerMsPerS ?? 0))),
      mem: median(ms.map((m) => m.heapPeakMb)),
    }));
    const ranked = [...rows].sort((a, b) => (b.fps ?? -1) - (a.fps ?? -1) || (a.cpu ?? 0) - (b.cpu ?? 0) || (a.mem ?? 0) - (b.mem ?? 0) || a.workers - b.workers);
    const top = ranked[0];
    if (!top || top.fps === null) {
      picks.push({ kind, target, picked: null, pickedScore: null, topSize: null, topScore: null, curve: rows });
      continue;
    }
    const eligible = rows.filter((r) => r.fps !== null && (r.fps >= 0.95 * top.fps || (r.fpsSpread && top.fpsSpread && r.fpsSpread.max >= top.fpsSpread.min)));
    const picked = eligible.sort((a, b) => a.workers - b.workers)[0];
    picks.push({ kind, target, picked: picked.workers, pickedScore: picked.fps, topSize: top.workers, topScore: top.fps, curve: rows.sort((a, b) => a.workers - b.workers) });
  }
  return picks;
}

// Report columns: [measure key, header (unit), probe].
export const COLUMNS = [
  ['pageFpsMin', 'page fps min', 'rAF per 1 s'],
  ['pageFpsP5', 'page fps p5', 'rAF per 1 s'],
  ['playFpsMin', 'play fps min', 'play results'],
  ['droppedPct', 'dropped %', 'trace PipelineReporter'],
  ['mainMsPerS', 'main ms/s', 'trace CrRendererMain'],
  ['workerMsPerS', 'worker ms/s', 'trace DedicatedWorker'],
  ['gpuMsPerS', 'GPU ms/s', 'trace Viz/GPU'],
  ['gpuPct', 'GPU %', 'ioreg (desktop)'],
  ['heapPeakMb', 'heap MB', 'CDP JSHeapUsedSize'],
  ['domPeak', 'DOM nodes', 'CDP Nodes'],
  ['workingSetMb', 'working set MB', 'getAppMetrics (desktop)'],
  ['inputP95', 'input p95 ms', 'Event Timing'],
  ['inp', 'INP ms', 'Event Timing'],
  ['longTasks', 'long tasks', 'Long Tasks'],
  ['maxFreezeMs', 'max freeze ms', 'frame times × inputs'],
  ['abortLatencyMs', 'abort ms', 'interact.stop'],
  ['cpuDropMsPerS', 'CPU drop ms/s', 'trace ± 1 s of stop'],
];

const fmt = (n) => (Math.round(n * 10) / 10).toString();

function cell(runs, key) {
  const ok = runs.filter((r) => r.status === 'ok');
  if (!ok.length) {
    const bad = runs.find((r) => r.status !== 'ok');
    return bad ? `${bad.status}${bad.reason ? `: ${bad.reason}` : ''}` : 'not run';
  }
  const values = ok.map((r) => r.measures?.[key]).filter((v) => typeof v === 'number');
  if (!values.length) {
    const why = ok.map((r) => r.missing?.[key]).find(Boolean);
    return `missing (${why ?? 'no value'})`;
  }
  const m = median(values);
  const s = spread(values);
  return values.length > 1 && s.min !== s.max ? `${fmt(m)} (${fmt(s.min)}–${fmt(s.max)})` : fmt(m);
}

const esc = (s) => String(s).replace(/\|/g, '\\|');

export function renderReport(results, { run }) {
  const lines = [`# Reaction renderer benchmark — run ${run}`, ''];
  lines.push('Median of the repeats, (min–max) when they differ. Every column names its probe; a missing value says why. Spec: docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md.', '');
  // The noise mode and CPU throttle the runs used (BENCH_NOISE, BENCH_CPU_THROTTLE): numbers under different conditions never mix.
  const conds = [...new Set(results.filter((r) => r.conditions).map((r) => `noise ${r.conditions.noise}, CPU ×${r.conditions.cpuThrottle}`))];
  if (conds.length) lines.push(`Conditions: ${conds.join('; ')}.`, '');
  const kindRuns = results.filter((r) => r.scenario !== 'kr1' && r.workers === DEFAULT_WORKERS);
  for (const target of TARGETS) {
    for (const scenario of SCENARIOS) {
      const here = kindRuns.filter((r) => r.target === target && r.scenario === scenario);
      if (!here.length) continue;
      lines.push(`## ${target} · ${scenario}`, '');
      lines.push(`| renderer | ${COLUMNS.map(([, h, p]) => `${h} (${p})`).join(' | ')} |`);
      lines.push(`| --- | ${COLUMNS.map(() => '---').join(' | ')} |`);
      for (const kind of BENCH_KINDS) {
        const runs = here.filter((r) => r.kind === kind);
        if (!runs.length) continue;
        lines.push(`| ${kind} | ${COLUMNS.map(([k]) => esc(cell(runs, k))).join(' | ')} |`);
      }
      lines.push('');
    }
  }
  const cached = kindRuns.filter((r) => r.kind === 'cached-blit-shared' && r.status === 'ok');
  if (cached.length) {
    lines.push('## cached-blit-shared: first play vs repeat play', '');
    lines.push('| target · scenario | first-play fps | repeat-play fps | cache (last run) |', '| --- | --- | --- | --- |');
    for (const target of TARGETS) for (const scenario of SCENARIOS) {
      const runs = cached.filter((r) => r.target === target && r.scenario === scenario);
      if (!runs.length) continue;
      lines.push(`| ${target} · ${scenario} | ${esc(cell(runs, 'firstPlay'))} | ${esc(cell(runs, 'repeatPlay'))} | ${esc(JSON.stringify(runs.at(-1).measures?.cache ?? null))} |`);
    }
    lines.push('');
  }
  const picks = pickWorkers(results.filter((r) => r.runId?.startsWith('sweep-') || r.scenario === 'load'));
  if (results.some((r) => r.runId?.startsWith('sweep-'))) {
    lines.push('## Worker count pick', '', `Smallest pool size within 5 % of the best play fps min (or whose spread overlaps it). Sizes over ${CORES} run past this Mac's ${CORES} cores.`, '');
    lines.push('| kind · target | picked | its fps | best size | best fps | curve (size: fps / CPU ms/s / heap MB) |', '| --- | --- | --- | --- | --- | --- |');
    for (const p of picks) {
      const curve = p.curve.map((c) => `${c.workers}${c.workers > CORES ? '*' : ''}: ${c.fps ?? '–'} / ${c.cpu === null ? '–' : fmt(c.cpu)} / ${c.mem ?? '–'}`).join('; ');
      lines.push(`| ${p.kind} · ${p.target} | ${p.picked ?? '–'} | ${p.pickedScore ?? '–'} | ${p.topSize ?? '–'} | ${p.topScore ?? '–'} | ${curve} |`);
    }
    lines.push('', '* over core count. Web and desktop are picked apart; the default is not changed by this run.', '');
  }
  if (results.some((r) => r.runId?.startsWith('gate-'))) {
    const g = checkGate(results);
    lines.push(`## Gate: ${g.pass ? 'PASS' : 'FAIL'}`, '', `${GATE.kind} (${GATE.workers} workers), ${GATE.scenario}, noise ${GATE.noise}, CPU ×${GATE.cpuThrottle}; median of the repeats.`, '');
    lines.push('| target | measure | limit | median | result |', '| --- | --- | --- | --- | --- |');
    for (const c of g.checks) lines.push(`| ${c.target} | ${c.key} | ${c.op} ${c.limit} | ${c.value === null ? `missing (${esc(c.reason)})` : fmt(c.value)} | ${c.pass ? 'pass' : 'FAIL'} |`);
    for (const p of g.problems) lines.push(`- ${esc(p)}`);
    lines.push('');
  }
  lines.push('## Run list', '', '| # | run id | renderer | workers | target | scenario | repeat | start | duration s | status | files |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  results.forEach((r, i) => {
    const status = r.status === 'ok' ? 'ok' : `${r.status}${r.reason ? `: ${r.reason}` : ''}`;
    const start = r.startedAt ? new Date(r.startedAt).toISOString().slice(11, 19) : '';
    lines.push(`| ${i + 1} | ${r.runId} | ${r.kind} | ${r.workers} | ${r.target} | ${r.scenario} | ${r.repeat} | ${start} | ${((r.durationMs ?? 0) / 1000).toFixed(1)} | ${esc(status)} | .run/bench/${run}/${r.runId}/ |`);
  });
  lines.push('', 'KR2–KR5 (spam, sync, 1:1, DAL) do not depend on the renderer: run once with the default (`pnpm test:okr`).', '');
  lines.push('## How far to trust it', '');
  lines.push('- One machine (8-core Apple Silicon); the ranking is the result, not the absolute numbers.');
  lines.push('- Web runs are headless Chromium: GPU numbers there are indicative; desktop runs in a real Electron window.');
  lines.push('- Dropped frames read missing where the trace has no PipelineReporter frames.');
  lines.push('- A worker renderer counts frames it drew, not frames presented; tlottie counts none (play fps missing).');
  lines.push('- Freeze numbers exist only for main-thread renderers; in abort-on they include the time the policy paused plays on purpose.');
  lines.push('- The CPU drop after a tap includes the tap\'s own work (a reaction sent, a new play started).');
  return `${lines.join('\n')}\n`;
}
