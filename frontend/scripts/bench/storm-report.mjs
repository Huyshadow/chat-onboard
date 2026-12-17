#!/usr/bin/env node
// The reaction storm bench as one HTML page: every storm run under .run/bench (storm.sh writes them) with its FPS, CPU, GPU, memory,
// interaction and receive numbers. It opens on "Latest": the newest runs of today's build (CURRENT below), one number per metric
// against the targets, and the list of benchmarks we have; "Comparisons" shows each bench's before against after. Self-contained.
//   node scripts/bench/storm-report.mjs [--open] [--out <file>] [--bench <dir>]   default .run/bench → .run/bench/storm-report.html
// Numbers are the medians of the ok runs; every run is a dot too. A run that skipped or failed is listed with its reason.
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const args = process.argv.slice(2);
const BENCH = path.resolve(args.includes('--bench') ? args[args.indexOf('--bench') + 1] : path.join(ROOT, '.run/bench'));
const out = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(BENCH, 'storm-report.html'));

// Which bench a run folder is, and what its two sides mean (storm.sh STORM_COMPARE / STORM_NOISE).
const COMPARES = {
  rules: { title: 'Receive rules', before: '#277 rules', after: 'New rules' },
  stagger: { title: 'Start stagger', before: 'All at once', after: '80 ms apart' },
  clock: { title: 'Worker clock', before: '60 fps timer', after: 'Worker rAF' },
  latest: { title: 'Full share', before: 'Drop all', after: 'Play the latest' },
  receive: { title: 'Receive strategy', before: 'Restart, no share', after: 'Trailing + share' },
  cooldown: { title: 'Cooldown', before: 'No rest', after: '2 s rest' },
  workers: { title: 'Worker pool', before: 'Pool 2', after: 'Pool 2 → 4' },
};
function benchOf(dir) {
  const heavy = dir.endsWith('-heavy');
  const compare = dir.replace(/-heavy$/, '').replace(/^storm-?/, '') || 'receive';
  const c = COMPARES[compare] ?? { title: compare, before: 'Before', after: 'After' };
  return { dir, compare, noise: heavy ? 'Message storm' : 'Reaction storm', ...c };
}

// [key, label, unit, better, section]; `better` is the direction that is good (null = neither).
const METRICS = [
  ['measures.pageFpsMin', 'Page FPS, min', 'fps', 'up', 'FPS'],
  ['measures.pageFpsP5', 'Page FPS, p5', 'fps', 'up', 'FPS'],
  ['measures.pageFpsAvg', 'Page FPS, average', 'fps', 'up', 'FPS'],
  ['measures.playFpsMin', 'Burst FPS, min (frames of the plays)', 'fps', 'up', 'FPS'],
  ['measures.playFpsP10', 'Burst FPS, p10 (frames of the plays)', 'fps', 'up', 'FPS'],
  ['measures.shortStops', 'Plays cut short', '', 'down', 'FPS'],
  ['measures.longTasks', 'Long tasks (> 50 ms)', '', 'down', 'FPS'],
  ['measures.droppedPct', 'Dropped frames', '%', 'down', 'FPS'],
  ['cpu.totalMsPerS', 'Main + worker trace', 'ms/s', 'down', 'Thread traces'],
  ['cpu.totalCores', 'Combined thread coverage', 's/s', 'down', 'Thread traces'],
  ['cpu.mainPct', 'Main trace coverage', '%', 'down', 'Thread traces'],
  ['cpu.perWorkerMsPerS', 'Average trace per worker', 'ms/s', 'down', 'Thread traces'],
  ['cpu.perWorkerPct', 'Estimated coverage per worker', '%', 'down', 'Thread traces'],
  ['measures.mainMsPerS', 'Main thread trace', 'ms/s', 'down', 'Thread traces'],
  ['measures.workerMsPerS', 'Dedicated worker trace', 'ms/s', 'down', 'Thread traces'],
  ['measures.cpuDropMsPerS', 'Trace time drop after tap', 'ms/s', 'up', 'Thread traces'],
  ['measures.gpuMsPerS', 'Viz + GPU main trace', 'ms/s', 'down', 'Thread traces'],
  ['measures.gpuPct', 'Device GPU load (Mac)', '%', 'down', 'GPU'],
  ['measures.footprintPeakMb', 'Memory, real (footprint) peak', 'MB', 'down', 'Memory'],
  ['measures.footprintMb', 'Memory, real (footprint) at end', 'MB', 'down', 'Memory'],
  ['measures.rendererFootprintMb', 'Memory, renderer process at end', 'MB', 'down', 'Memory'],
  ['measures.gpuFootprintMb', 'Memory, GPU process at end', 'MB', 'down', 'Memory'],
  ['measures.v8WorkersMb', 'Memory, worker JS heaps at end', 'MB', 'down', 'Memory'],
  ['measures.workerIsolates', 'Worker isolates at end', '', 'down', 'Memory'],
  ['measures.workingSetMb', 'Memory, working set (counts shared pages)', 'MB', 'down', 'Memory'],
  ['measures.heapPeakMb', 'Memory, page JS heap peak (no workers)', 'MB', 'down', 'Memory'],
  ['measures.domPeak', 'DOM nodes, peak', '', 'down', 'Memory'],
  ['measures.canvasPeak', 'Canvases, peak', '', 'down', 'Memory'],
  ['measures.inputP95', 'Input delay, p95', 'ms', 'down', 'Interaction'],
  ['measures.inp', 'INP (interaction to next paint)', 'ms', 'down', 'Interaction'],
  ['measures.maxFreezeMs', 'Longest freeze', 'ms', 'down', 'Interaction'],
  ['measures.framesLost', 'Frames lost while interacting', '', 'down', 'Interaction'],
  ['scenarioRun.inputs', 'Inputs made', '', null, 'Interaction'],
  ['scenarioRun.failedActions', 'Actions that failed', '', 'down', 'Interaction'],
  ['scroll.fastFps', 'FPS during fast flings (3000 px/s)', 'fps', 'up', 'Scroll'],
  ['scroll.slowFps', 'FPS during slow reading (400 px/s)', 'fps', 'up', 'Scroll'],
  ['scroll.bounceFps', 'FPS during short bounces', 'fps', 'up', 'Scroll'],
  ['scroll.stillFps', 'FPS while still (settle + rest)', 'fps', 'up', 'Scroll'],
  ['scroll.fastMaxGapMs', 'Longest frame gap in a fling', 'ms', 'down', 'Scroll'],
  ['scroll.slowMaxGapMs', 'Longest frame gap while reading', 'ms', 'down', 'Scroll'],
  ['scroll.fastStarts', 'Plays started during a fling (should be ~0)', '', 'down', 'Scroll'],
  ['scroll.offStarts', 'Plays started while off screen', '', 'down', 'Scroll'],
  ['scroll.slowStarts', 'Plays started while reading', '', null, 'Scroll'],
  ['scroll.bounceStarts', 'Plays started in a bounce', '', null, 'Scroll'],
  ['scroll.stillStarts', 'Plays started while still', '', null, 'Scroll'],
  ['scroll.stillPeak100', 'Most plays started within 100 ms while still (bunch-up)', '', 'down', 'Scroll'],
  ['scroll.cut', 'Plays cut short (stopped)', '', null, 'Scroll'],
  ['scroll.cycles', 'Scroll cycles run', '', null, 'Scroll'],
  ['receive.played', 'Received plays started', '', null, 'Receive'],
  ['receive.dropped', 'Received plays dropped', '', null, 'Receive'],
  ['receive.late', 'Latest taps played when a slot freed', '', null, 'Receive'],
  ['receive.peak.small', 'Most small plays at once', '', null, 'Receive'],
  ['receive.peak.big', 'Most big plays at once', '', null, 'Receive'],
  ['renderer.refused', 'Plays refused by the renderer', '', 'down', 'Receive'],
  ['renderer.peakWorkers', 'Workers, peak', '', null, 'Receive'],
  ['scenarioRun.reactions', 'Reactions sent by the storm', '', null, 'Receive'],
  ['storm.targetsOnScreen', 'Flooded messages on screen', '', null, 'Receive'],
];
const SECTIONS = ['FPS', 'Thread traces', 'GPU', 'Memory', 'Interaction', 'Scroll', 'Receive'];
// The targets in the task: page FPS min 59 today, burst FPS must not drop below ~55.
const LINES = { 'measures.pageFpsMin': { at: 59, label: 'baseline 59' }, 'measures.playFpsP10': { at: 55, label: 'floor 55' }, 'measures.playFpsMin': { at: 55, label: 'floor 55' } };

const get = (o, key) => key.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);

function loadRuns() {
  if (!fs.existsSync(BENCH)) return [];
  const runs = [];
  for (const dir of fs.readdirSync(BENCH).filter((d) => d.startsWith('storm')).sort()) {
    const base = path.join(BENCH, dir);
    if (!fs.statSync(base).isDirectory()) continue;
    const bench = benchOf(dir);
    for (const runDir of fs.readdirSync(base).sort()) {
      const file = path.join(base, runDir, 'result.json');
      if (!fs.existsSync(file)) continue;
      let r;
      try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      const side = /-(before|after)-r\d+$/.exec(runDir)?.[1];
      if (!side) continue;
      const m = r.measures ?? {};
      const cpu = m.mainMsPerS == null && m.workerMsPerS == null ? null : (m.mainMsPerS ?? 0) + (m.workerMsPerS ?? 0);
      // Worker time is the sum over the pool: per worker it is split over the most workers that ran.
      const pool = r.renderer?.peakWorkers || r.workers || null;
      const perWorker = m.workerMsPerS != null && pool ? m.workerMsPerS / pool : null;
      runs.push({
        ...r, cpu: {
          totalMsPerS: cpu, perWorkerMsPerS: perWorker,
          mainPct: m.mainMsPerS != null ? m.mainMsPerS / 10 : null, perWorkerPct: perWorker != null ? perWorker / 10 : null,
          totalCores: cpu != null ? cpu / 1000 : null,
        }, bench, side, sideLabel: bench[side], client: r.target ?? 'web', scenario: r.scenario ?? 'idle',
        folder: `${dir}/${runDir}`, at: r.startedAt ?? fs.statSync(file).mtimeMs, headed: (r.target ?? 'web') === 'web' && r.storm?.targetsOnScreen != null && r.storm.targetsOnScreen < (r.storm.targets ?? 0),
        why: r.status === 'ok' ? '' : String(r.error ?? r.reason ?? r.status ?? ''),
      });
    }
  }
  return runs;
}

const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

// The plays after a fling stops (afterFlingTimeline in drive.ts), averaged bin by bin over the runs; null when no run has one.
function meanTimeline(ts) {
  if (!ts.length) return null;
  const n = Math.max(...ts.map((t) => t.perFling.length));
  const perFling = Array.from({ length: n }, (_, i) => Math.round((ts.reduce((sum, t) => sum + (t.perFling[i] ?? 0), 0) / ts.length) * 100) / 100);
  return { binMs: ts[0].binMs, flings: ts.reduce((sum, t) => sum + t.flings, 0), perFling };
}

function build(runs) {
  const groups = new Map();
  for (const r of runs) {
    const id = `${r.bench.dir}|${r.client}|${r.scenario}`;
    if (!groups.has(id)) groups.set(id, { id, bench: r.bench, client: r.client, scenario: r.scenario, runs: [] });
    groups.get(id).runs.push(r);
  }
  const list = [...groups.values()].sort((a, b) => (a.bench.compare === 'rules' ? 0 : 1) - (b.bench.compare === 'rules' ? 0 : 1)
    || a.bench.noise.localeCompare(b.bench.noise) || a.bench.dir.localeCompare(b.bench.dir) || a.client.localeCompare(b.client)
    || a.scenario.localeCompare(b.scenario));
  return list.map((g) => {
    const sides = {};
    for (const side of ['before', 'after']) {
      const all = g.runs.filter((r) => r.side === side).sort((a, b) => a.repeat - b.repeat);
      const ok = all.filter((r) => r.status === 'ok');
      sides[side] = {
        label: g.bench[side], total: all.length, ok: ok.length,
        values: Object.fromEntries(METRICS.map(([k]) => [k, { median: median(ok.map((r) => get(r, k))), runs: ok.map((r) => get(r, k) ?? null) }])),
        missing: Object.fromEntries(METRICS.map(([k]) => [k, ok.map((r) => get(r.missing ?? {}, k.replace(/^measures\./, ''))).find(Boolean) ?? null])),
        afterFling: meanTimeline(ok.map((r) => r.afterFling).filter(Boolean)),
      };
    }
    const first = g.runs.find((r) => r.status === 'ok') ?? g.runs[0];
    return {
      id: g.id, title: `${g.bench.title} · ${g.bench.noise} · ${g.scenario}`, bench: g.bench.title, noise: g.bench.noise, compare: g.bench.compare,
      client: g.client, scenario: g.scenario, sides,
      conditions: { ...(first?.conditions ?? {}), kind: first?.kind, targets: first?.storm?.targets, noisePerSec: first?.scenarioRun?.noisePerSec, seconds: first?.scenarioRun?.seconds },
    };
  });
}

// Today's build: the app's defaults (reaction-config.ts). A run is "latest" when it ran with all of them (reaction or message storm);
// a run from before a key existed (no startStaggerMs in its conditions) is not.
const CURRENT = { scrollRules: '1', adaptiveRest: '1', countBump: '1', startStaggerMs: '80', receivePlay: 'trailing', receiveLimit: '1', receiveLatest: '1', receiveCooldownMs: '2000', workersMax: '4' };
const CURRENT_KIND = 'thorvg-worker';
const isCurrent = (r) => r.status === 'ok' && r.kind === CURRENT_KIND
  && Object.entries(CURRENT).every(([k, v]) => String(r.conditions?.[k] ?? '') === v);

/** The latest view: per client and scenario, the current runs (medians, every run's value, the after-fling timeline). */
function latestOf(runs) {
  const by = new Map();
  for (const r of runs.filter(isCurrent)) {
    const id = `${r.bench.noise}|${r.client}|${r.scenario}`;
    if (!by.has(id)) by.set(id, { id, noise: r.bench.noise, client: r.client, scenario: r.scenario, runs: [] });
    by.get(id).runs.push(r);
  }
  const order = { scroll: 0, idle: 1, interaction: 2 };
  return [...by.values()].sort((a, b) => b.noise.localeCompare(a.noise) || (order[a.scenario] ?? 9) - (order[b.scenario] ?? 9) || b.client.localeCompare(a.client)).map((g) => ({
    id: g.id, noise: g.noise, client: g.client, scenario: g.scenario, count: g.runs.length,
    from: Math.min(...g.runs.map((r) => r.at)), to: Math.max(...g.runs.map((r) => r.at)),
    headed: g.runs.some((r) => r.headed), onScreen: g.runs[0].storm?.targetsOnScreen ?? null, targets: g.runs[0].storm?.targets ?? null,
    noisePerSec: g.runs[0].scenarioRun?.noisePerSec ?? null,
    values: Object.fromEntries(METRICS.map(([k]) => [k, { median: median(g.runs.map((r) => get(r, k))), runs: g.runs.map((r) => get(r, k) ?? null) }])),
    afterFling: meanTimeline(g.runs.map((r) => r.afterFling).filter(Boolean)),
  }));
}

/** The benchmarks we have: one row per bench folder, with its dates, what ran and its headline findings. */
function benchmarksOf(groups, runs) {
  const by = new Map();
  for (const r of runs) {
    if (!by.has(r.bench.dir)) by.set(r.bench.dir, { ...r.bench, runs: [] });
    by.get(r.bench.dir).runs.push(r);
  }
  return [...by.values()].map((b) => ({
    title: b.title, noise: b.noise, before: b.before, after: b.after, runs: b.runs.length, ok: b.runs.filter((r) => r.status === 'ok').length,
    to: Math.max(...b.runs.map((r) => r.at)),
    // Build's group ids start with the bench folder; the first few good or bad findings of each client and scenario.
    findings: groups.filter((g) => g.id.startsWith(`${b.dir}|`)).flatMap((g) => insightsOf(g).filter((i) => i.tone !== 'neutral').slice(0, 3)
      .map((i) => ({ tone: i.tone, where: `${g.client} · ${g.scenario}`, title: i.title }))),
  })).sort((a, b) => b.to - a.to);
}

// Insights: plain sentences from the medians, one list per group, so the page reads without the charts. Each has a tone
// (good / bad / neutral) and is rebuilt with the data.
const r1 = (v) => (v == null ? null : Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
const pctChange = (b, a) => (b ? Math.round(((a - b) / Math.abs(b)) * 100) : null);
function insightsOf(g) {
  const v = (side, k) => g.sides[side].values[k]?.median ?? null;
  const both = (k) => [v('before', k), v('after', k)];
  const B = g.sides.before.label;
  const A = g.sides.after.label;
  const out = [];
  const add = (tone, title, text) => out.push({ tone, title, text });

  // Smoothness: the targets from the task.
  const [, burstMin] = both('measures.playFpsMin');
  const [, burstP10] = both('measures.playFpsP10');
  const [pfB, pfA] = both('measures.pageFpsMin');
  if (burstMin != null || burstP10 != null) {
    const low = Math.min(...[burstMin, burstP10].filter((x) => x != null));
    add(low >= 55 ? 'good' : 'bad', low >= 55 ? 'Burst FPS holds the 55 floor' : 'Burst FPS below the 55 floor',
      `${A}: burst FPS min ${r1(burstMin)}, p10 ${r1(burstP10)} (floor 55).`);
  }
  if (pfA != null) {
    const d = pfB != null ? pfA - pfB : null;
    add(pfA >= 59 ? 'good' : d != null && d >= 0 ? 'neutral' : 'bad', `Page FPS min ${r1(pfA)}`,
      `${B} ${r1(pfB)} → ${A} ${r1(pfA)}${d ? ` (${d > 0 ? '+' : ''}${r1(d)})` : ''}; the target is 59.`);
  }
  const [ltB, ltA] = both('measures.longTasks');
  if (ltA != null) add(ltA === 0 ? 'good' : 'bad', ltA === 0 ? 'No long tasks' : `${r1(ltA)} long tasks`, `Main-thread tasks over 50 ms: ${r1(ltB)} → ${r1(ltA)}.`);

  // Scroll rules.
  const [fsB, fsA] = both('scroll.fastStarts');
  if (fsA != null) {
    add(fsA <= 2 ? 'good' : 'bad', `Plays during fast flings: ${r1(fsB)} → ${r1(fsA)}`,
      'No new play starts while the thread scrolls at 800 px/s or more; the few left start on the first frame of a fling (speed is known from the second scroll event).');
  }
  const [ofB, ofA] = both('scroll.offStarts');
  const [cutB, cutA] = both('scroll.cut');
  if (cutA != null) {
    add('good', `Off-screen plays stop: ${r1(cutB)} → ${r1(cutA)} cut`,
      `A play whose pill left the screen for 100 ms stops and frees its slot; plays started off screen: ${r1(ofB)} → ${r1(ofA)}.`);
  }
  const [gapB, gapA] = both('scroll.fastMaxGapMs');
  if (gapA != null && gapB != null && Math.abs(gapA - gapB) >= 5) {
    add(gapA < gapB ? 'good' : 'bad', `Longest frame gap in a fling: ${r1(gapB)} → ${r1(gapA)} ms`, 'One frame is 16.7 ms; a longer gap is a visible hitch while scrolling.');
  }
  const [pkB, pkA] = both('scroll.stillPeak100');
  if (pkA != null && pkB != null && pkA !== pkB) {
    add(pkA < pkB ? 'good' : 'bad', `Most plays starting together after a fling: ${r1(pkB)} → ${r1(pkA)}`,
      'The most plays that started within 100 ms of each other while the thread was still; REACTION_START_STAGGER_MS spreads them.');
  }
  const [stB, stA] = both('scroll.stillStarts');
  if (pkA == null && stA != null && stB != null && stA > stB * 1.5) {
    add('bad', `Plays bunch up when the scroll stops: ${r1(stB)} → ${r1(stA)}`,
      'The plays held back during a fling all start 100 ms after it ends, so many pills animate at the same moment. Staggering the starts would spread them.');
  }

  // Trace coverage: totals, and what one thread carries.
  const [wB, wA] = both('measures.workerMsPerS');
  const [mB, mA] = both('measures.mainMsPerS');
  const [pwB, pwA] = both('cpu.perWorkerPct');
  const workers = g.sides.after.values['renderer.peakWorkers']?.median;
  if (wA != null && wB != null) {
    const c = pctChange(wB, wA);
    add(c <= 5 ? 'good' : 'neutral', `Worker traces ${c > 0 ? '+' : ''}${c}% (${r1(wB)} → ${r1(wA)} ms/s in total)`,
      `Shared by ${workers ?? '?'} workers: estimated coverage is ${r1(pwB)}% → ${r1(pwA)}% of the trace window on average. `
      + (c > 5 ? 'Check frame timing separately.' : ''));
  }
  if (mA != null && mB != null) {
    const d = mA - mB;
    add(d <= 10 ? 'good' : 'neutral', `Main thread ${r1(mB / 10)}% → ${r1(mA / 10)}% trace coverage`,
      `${d > 0 ? '+' : ''}${r1(d)} ms/s. The main thread also scrolls and handles typing, so check input delays alongside this trace.`);
  }
  const [gB, gA] = both('measures.gpuMsPerS');
  if (gA != null && gB != null) {
    const c = pctChange(gB, gA);
    add(c <= 5 ? 'good' : 'neutral', `Viz + GPU main trace ${c > 0 ? '+' : ''}${c}% (${r1(gB)} → ${r1(gA)} ms/s)`, 'Elapsed slices on CrGpuMain and VizCompositorThread, including waits.');
  }
  if (g.scenario === 'idle' && wA != null && wB != null && wA > wB * 1.05) {
    add('neutral', 'Why idle costs more',
      'With no scrolling, the rest after a play is 300 ms when the workers are calm instead of a fixed 2 s, so each pill plays more often in a storm. REACTION_RECEIVE_REST_MIN_MS (up to 500 ms) raises that floor.');
  }

  // What this group could not measure.
  const gaps = [...new Set(['measures.footprintPeakMb', 'measures.workingSetMb', 'measures.gpuPct', 'measures.inp'].flatMap((k) => {
    const why = g.sides.after.missing[k] ?? g.sides.before.missing[k];
    return v('after', k) == null && why ? [`${METRICS.find((x) => x[0] === k)[1]}: ${why}`] : [];
  }))];
  if (gaps.length) add('neutral', 'Not measured here', gaps.join('; ') + '.');
  return out;
}

function gitInfo() {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD && git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
  } catch {
    return ['?', '?'];
  }
}

function page(groups, runs) {
  const [branch, commit] = gitInfo();
  const data = {
    generated: new Date().toISOString(), branch, commit, groups,
    metrics: METRICS.map(([key, label, unit, better, section]) => ({ key, label, unit, better, section })), sections: SECTIONS, lines: LINES,
    insights: Object.fromEntries(groups.map((g) => [g.id, insightsOf(g)])),
    latest: latestOf(runs), current: { ...CURRENT, kind: CURRENT_KIND }, benchmarks: benchmarksOf(groups, runs),
    runs: runs.map((r) => ({
      folder: r.folder, current: isCurrent(r), noise: r.bench.noise, bench: r.bench.title, client: r.client, scenario: r.scenario, side: r.sideLabel, repeat: r.repeat,
      status: r.status, why: r.why, at: r.at, durationMs: r.durationMs, shots: (r.shots ?? []).map((s) => `${r.folder}/${s}`),
    })),
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reaction Storm Bench</title>
<style>
:root {
  color-scheme: light;
  --surface-0: #f4f4f2; --surface-1: #fcfcfb; --border: #e2e1dd; --grid: #ecebe7;
  --text-primary: #0b0b0b; --text-secondary: #52514e; --text-muted: #77766f;
  --series-after: #2a78d6; --series-before: #eb6834;
  --good: #1a7f37; --good-bg: #e6f4ea; --bad: #c62828; --bad-bg: #fdecea; --neutral-bg: #efeeea;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface-0: #121211; --surface-1: #1a1a19; --border: #2f2f2d; --grid: #262624;
    --text-primary: #f0efec; --text-secondary: #c3c2b7; --text-muted: #96958c;
    --series-after: #3987e5; --series-before: #d95926;
    --good: #5cc27a; --good-bg: #16301e; --bad: #ef6b6b; --bad-bg: #3a1c1c; --neutral-bg: #262624;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --surface-0: #121211; --surface-1: #1a1a19; --border: #2f2f2d; --grid: #262624;
  --text-primary: #f0efec; --text-secondary: #c3c2b7; --text-muted: #96958c;
  --series-after: #3987e5; --series-before: #d95926;
  --good: #5cc27a; --good-bg: #16301e; --bad: #ef6b6b; --bad-bg: #3a1c1c; --neutral-bg: #262624;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface-0); color: var(--text-primary); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 2200px; margin: 0 auto; padding: 24px clamp(16px, 3vw, 48px) 64px; }
h1 { font-size: 28px; margin: 0 0 4px; }
h2 { font-size: 17px; margin: 32px 0 12px; }
h3 { font-size: 13px; margin: 0 0 8px; font-weight: 600; }
.sub { color: var(--text-secondary); margin: 0 0 16px; }
.muted { color: var(--text-muted); }
.card { background: var(--surface-1); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
.controls { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; margin: 16px 0; position: sticky; top: 0; z-index: 5;
  background: var(--surface-0); padding: 8px 0; border-bottom: 1px solid var(--border); }
.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
.seg button { border: 0; background: var(--surface-1); color: var(--text-secondary); padding: 5px 10px; font: inherit; cursor: pointer; }
.seg button + button { border-left: 1px solid var(--border); }
.seg button[aria-pressed="true"] { background: var(--text-primary); color: var(--surface-1); }
.legend { display: inline-flex; gap: 14px; align-items: center; color: var(--text-secondary); font-size: 13px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; vertical-align: -1px; }
.insights { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
.insight { border-left: 4px solid var(--border); }
.insight.good { border-left-color: var(--good); } .insight.bad { border-left-color: var(--bad); } .insight.neutral { border-left-color: var(--text-muted); }
.insight .t { font-weight: 650; font-size: 15px; margin-bottom: 4px; }
.insight .t .icon { margin-right: 6px; }
.insight .x { color: var(--text-secondary); font-size: 13.5px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
.tile { padding: 18px 20px; }
.tile .name { color: var(--text-secondary); font-size: 14px; }
.tile .big { font-size: 34px; font-weight: 650; font-variant-numeric: tabular-nums; margin: 2px 0; }
.tile .was { color: var(--text-muted); font-size: 13.5px; font-variant-numeric: tabular-nums; }
.badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 99px; margin-left: 6px; vertical-align: 2px; }
.badge.good { color: var(--good); background: var(--good-bg); }
.badge.bad { color: var(--bad); background: var(--bad-bg); }
.badge.neutral { color: var(--text-secondary); background: var(--neutral-bg); }
.group-head { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; margin: 24px 0 10px; }
.group-head h3 { font-size: 18px; margin: 0; }
.charts { display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 14px; }
.chart svg { display: block; width: 100%; height: auto; overflow: visible; }
.chart.wide { grid-column: 1 / -1; }
.chart .delta { font-size: 12px; font-variant-numeric: tabular-nums; }
.tip { position: fixed; pointer-events: none; z-index: 20; background: var(--surface-1); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 10px; font-size: 12px; box-shadow: 0 4px 16px rgb(0 0 0 / 0.15); max-width: 280px; display: none; }
.tip b { font-variant-numeric: tabular-nums; }
.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-1); }
table { border-collapse: collapse; width: 100%; font-size: 12.5px; font-variant-numeric: tabular-nums; }
th, td { padding: 6px 10px; border-bottom: 1px solid var(--grid); text-align: right; white-space: nowrap; }
th:first-child, td:first-child { text-align: left; position: sticky; left: 0; background: var(--surface-1); }
thead th { color: var(--text-secondary); font-weight: 600; }
tr.section td { text-align: left; font-weight: 650; color: var(--text-secondary); background: var(--surface-0); }
td.good { color: var(--good); } td.bad { color: var(--bad); }
.status-ok { color: var(--good); } .status-bad { color: var(--bad); }
a { color: var(--series-after); }
.intro { margin: 8px 0 4px; line-height: 1.5; }
.good { color: var(--good); } .bad { color: var(--bad); }
button.link { border: 0; background: none; padding: 0; color: var(--series-after); font: inherit; cursor: pointer; text-decoration: underline; }
.empty { padding: 40px; text-align: center; color: var(--text-secondary); }
details summary { cursor: pointer; color: var(--text-secondary); margin: 8px 0; }
@media (max-width: 560px) { .charts { grid-template-columns: 1fr; } .tiles { grid-template-columns: 1fr; } .tile .big { font-size: 26px; } }
</style>
</head>
<body>
<main>
  <h1>Reaction storm bench</h1>
  <p class="sub" id="meta"></p>
  <div id="root"></div>
</main>
<div class="tip" id="tip" role="tooltip"></div>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>
<script>
${CLIENT_JS}
</script>
</body>
</html>`;
}

// Draws the page from the embedded JSON in the browser (so a filter redraws without a rebuild).
const CLIENT_JS = String.raw`
const D = JSON.parse(document.getElementById('data').textContent);
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (v, unit) => v == null ? '—' : (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString() + (unit ? (unit === '%' ? '%' : ' ' + unit) : '');
const metric = Object.fromEntries(D.metrics.map((m) => [m.key, m]));
$('#meta').innerHTML = 'Branch <b>' + esc(D.branch) + '</b> @ ' + esc(D.commit) + ' · generated ' + esc(new Date(D.generated).toLocaleString())
  + ' · ' + D.runs.length + ' runs (' + D.runs.filter((r) => r.status === 'ok').length + ' ok)';

const state = { mode: 'latest', noise: 'all', scenario: 'all', client: 'all', view: 'charts' };
try { Object.assign(state, JSON.parse(localStorage.getItem('storm-report') || '{}')); } catch {}
const uniq = (k) => [...new Set(D.groups.map((g) => g[k]))];

function verdict(m, before, after) {
  if (before == null || after == null || !m.better || before === after) return 'neutral';
  const up = after > before;
  return (m.better === 'up') === up ? 'good' : 'bad';
}
function deltaText(m, before, after) {
  if (before == null || after == null) return '';
  const d = after - before;
  const pct = before !== 0 ? ' (' + (d > 0 ? '+' : '') + Math.round((d / Math.abs(before)) * 100) + '%)' : '';
  return (d > 0 ? '+' : '') + fmt(d, m.unit) + pct;
}

function controls() {
  const seg = (key, label, values) => '<span class="muted">' + label + '</span><span class="seg" role="group" aria-label="' + label + '">'
    + ['all', ...values].map((v) => '<button data-k="' + key + '" data-v="' + esc(v) + '" aria-pressed="' + (state[key] === v) + '">' + esc(v === 'all' ? 'All' : v) + '</button>').join('') + '</span>';
  return '<div class="controls">' + modeSeg() + seg('noise', 'Bench', uniq('noise')) + seg('scenario', 'Scenario', uniq('scenario'))
    + (uniq('client').length > 1 ? seg('client', 'Client', uniq('client')) : '')
    + '<span class="seg" role="group" aria-label="View">' + [['charts', 'Charts'], ['table', 'Table']].map(([v, l]) => '<button data-k="view" data-v="' + v + '" aria-pressed="' + (state.view === v) + '">' + l + '</button>').join('') + '</span>'
    + '<span class="legend"><span><span class="swatch" style="background:var(--series-before)"></span>Before</span><span><span class="swatch" style="background:var(--series-after)"></span>After</span><span class="muted">dot = one run · ring = median</span></span></div>';
}

function modeSeg() {
  return '<span class="seg" role="group" aria-label="Show">' + [['latest', 'Latest'], ['compare', 'Comparisons']].map(([v, l]) => '<button data-k="mode" data-v="' + v + '" aria-pressed="' + (state.mode === v) + '">' + l + '</button>').join('') + '</span>';
}

function tiles(groups) {
  const pick = ['measures.pageFpsMin', 'measures.playFpsP10', 'cpu.totalMsPerS', 'measures.gpuPct', 'measures.footprintMb', 'measures.inp', 'scroll.fastFps', 'scroll.fastStarts'];
  return groups.map((g) => {
    const b = g.sides.before, a = g.sides.after;
    const cells = pick.map((k) => {
      const m = metric[k], bv = b.values[k].median, av = a.values[k].median;
      if (av == null && bv == null) return '';
      const line = D.lines[k];
      const gate = line && av != null ? (av >= line.at ? '<span class="badge good">≥ ' + line.at + '</span>' : '<span class="badge bad">below ' + line.at + '</span>') : '';
      const v = verdict(m, bv, av);
      return '<div class="card tile"><div class="name">' + esc(m.label) + '</div><div class="big">' + fmt(av, m.unit) + gate + '</div>'
        + '<div class="was">' + esc(a.label) + ' · ' + esc(b.label) + ' was ' + fmt(bv, m.unit)
        + (bv != null && av != null ? ' <span class="badge ' + v + '">' + esc(deltaText(m, bv, av)) + '</span>' : '') + '</div></div>';
    }).join('');
    return '<div class="group-head"><h3>' + esc(g.title) + '</h3><span class="muted">' + esc(g.client) + ' · '
      + esc(g.conditions.kind ?? '') + ' · ' + (g.conditions.targets ?? '?') + ' messages · ' + (g.conditions.noisePerSec ?? '?') + ' reactions/s · runs ok '
      + b.ok + '/' + b.total + ' before, ' + a.ok + '/' + a.total + ' after</span></div><div class="tiles">' + cells + '</div>';
  }).join('');
}

// One dot chart per metric: a row per side, each run a dot, the median a ring with its value. Dots need no zero baseline.
function chart(m, g) {
  const rows = [['before', 'var(--series-before)'], ['after', 'var(--series-after)']].map(([side, color]) => ({ side, color, s: g.sides[side], v: g.sides[side].values[m.key] }));
  const all = rows.flatMap((r) => r.v.runs.filter((x) => x != null));
  const line = D.lines[m.key];
  if (!all.length) {
    const why = rows.map((r) => r.s.missing[m.key]).find(Boolean);
    return '<div class="card chart"><h3>' + esc(m.label) + '</h3><div class="muted">No data' + (why ? ': ' + esc(why) : '') + '</div></div>';
  }
  let lo = Math.min(...all, line ? line.at : Infinity), hi = Math.max(...all, line ? line.at : -Infinity);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  if (lo < 0 && Math.min(...all) >= 0) lo = 0;
  const W = 340, L = 92, R = 16, rowH = 30, top = 8, H = top + rows.length * rowH + 22;
  const x = (v) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const ticks = [0, 0.5, 1].map((f) => lo + f * (hi - lo));
  let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(m.label) + '">';
  for (const t of ticks) svg += '<line x1="' + x(t) + '" x2="' + x(t) + '" y1="' + top + '" y2="' + (H - 18) + '" stroke="var(--grid)"/>'
    + '<text x="' + x(t) + '" y="' + (H - 4) + '" font-size="10" text-anchor="middle" fill="var(--text-muted)">' + fmt(t) + '</text>';
  if (line) svg += '<line x1="' + x(line.at) + '" x2="' + x(line.at) + '" y1="' + top + '" y2="' + (H - 18) + '" stroke="var(--text-secondary)" stroke-dasharray="3 3"/>';
  rows.forEach((r, i) => {
    const y = top + i * rowH + rowH / 2;
    svg += '<text x="0" y="' + (y + 4) + '" font-size="11" fill="var(--text-secondary)">' + esc(r.s.label) + '</text>';
    for (const v of r.v.runs) if (v != null) svg += '<circle cx="' + x(v) + '" cy="' + y + '" r="4" fill="' + r.color + '" fill-opacity="0.55" stroke="var(--surface-1)" stroke-width="2"/>';
    if (r.v.median != null) {
      const mx = x(r.v.median);
      svg += '<circle cx="' + mx + '" cy="' + y + '" r="7" fill="none" stroke="' + r.color + '" stroke-width="2"/>'
        + '<text x="' + Math.min(mx, W - R - 24) + '" y="' + (y - 10) + '" font-size="10.5" text-anchor="middle" fill="var(--text-primary)">' + fmt(r.v.median) + '</text>';
    }
    svg += '<rect x="0" y="' + (y - rowH / 2) + '" width="' + W + '" height="' + rowH + '" fill="transparent" data-tip="' + esc(JSON.stringify({ m: m.key, side: r.side, g: g.id })) + '"/>';
  });
  svg += '</svg>';
  const bv = g.sides.before.values[m.key].median, av = g.sides.after.values[m.key].median;
  const v = verdict(m, bv, av);
  return '<div class="card chart"><h3>' + esc(m.label) + (m.unit ? ' <span class="muted">(' + esc(m.unit) + ')</span>' : '')
    + (bv != null && av != null ? ' <span class="badge ' + v + ' delta">' + esc(deltaText(m, bv, av)) + '</span>' : '')
    + (line ? ' <span class="muted" style="font-weight:400">┆ ' + esc(line.label) + '</span>' : '') + '</h3>' + svg + '</div>';
}

// The bunch-up, drawn: plays started in each 50 ms after a fling stops, per fling, before and after side by side.
function flingChart(g) {
  const b = g.sides.before.afterFling, a = g.sides.after.afterFling;
  if (!b && !a) return '';
  return flingBars([['before', b, 'var(--series-before)', g.sides.before.label], ['after', a, 'var(--series-after)', g.sides.after.label]], 'Highest bar: '
    + esc(g.sides.before.label) + ' ' + (b ? fmt(Math.max(...b.perFling)) : '–') + ' → ' + esc(g.sides.after.label) + ' ' + (a ? fmt(Math.max(...a.perFling)) : '–'));
}

// The bars behind flingChart: one series per [side, timeline, color, label]; a single series fills the bin.
function flingBars(series, caption) {
  const live = series.filter((x) => x[1]);
  const t = live[0][1], n = t.perFling.length, bin = t.binMs;
  const hi = Math.max(1, ...live.flatMap((x) => x[1].perFling));
  const W = 880, L = 36, R = 12, top = 12, H = 220, plotH = H - top - 30;
  const barW = Math.max(2, (W - L - R) / n / live.length - 2), slot = (W - L - R) / n;
  const y = (v) => top + plotH - (v / hi) * plotH;
  let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Plays started after a fling stops">';
  for (const f of [0, 0.5, 1]) svg += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(hi * f) + '" y2="' + y(hi * f) + '" stroke="var(--grid)"/>'
    + '<text x="' + (L - 6) + '" y="' + (y(hi * f) + 4) + '" font-size="10" text-anchor="end" fill="var(--text-muted)">' + fmt(hi * f) + '</text>';
  live.forEach(([, tl, color, label], k) => {
    tl.perFling.forEach((v, i) => {
      if (v <= 0) return;
      const x = L + i * slot + 1 + k * (barW + 1);
      svg += '<rect x="' + x + '" y="' + y(v) + '" width="' + barW + '" height="' + (top + plotH - y(v)) + '" rx="1.5" fill="' + color + '">'
        + '<title>' + esc(label) + ': ' + fmt(v) + ' plays per fling, ' + i * bin + '–' + (i + 1) * bin + ' ms</title></rect>';
    });
  });
  for (let i = 0; i <= n; i += 2) svg += '<text x="' + (L + i * slot) + '" y="' + (H - 12) + '" font-size="10" text-anchor="middle" fill="var(--text-muted)">' + i * bin + '</text>';
  svg += '<text x="' + ((W + L) / 2) + '" y="' + H + '" font-size="10.5" text-anchor="middle" fill="var(--text-secondary)">ms after the fling stops</text></svg>';
  return '<div class="card chart wide"><h3>Plays started after a fling stops <span class="muted">(per fling, ' + bin + ' ms bins; one tap draws 2 layers)</span></h3>'
    + '<div class="muted">' + caption + '</div>' + svg + '</div>';
}

// Latest: today's build only. Each tile is the median of its runs, checked against the target where there is one.
const LATEST_TILES = [
  ['measures.pageFpsMin', 59], ['measures.playFpsMin', 55], ['measures.playFpsP10', 55], ['measures.longTasks', null],
  ['scroll.stillPeak100', null], ['scroll.fastStarts', null], ['measures.shortStops', null],
  ['cpu.mainPct', null], ['cpu.perWorkerPct', null], ['measures.gpuMsPerS', null], ['measures.footprintMb', null], ['measures.workingSetMb', null], ['receive.played', null],
];
const SETUPS = [['web', 'scroll'], ['desktop', 'scroll'], ['web', 'idle'], ['desktop', 'idle']];

function latestView() {
  const c = D.current;
  let h = '<div class="card intro"><b>Today’s build</b>: renderer ' + esc(c.kind) + ', worker pool 2 → ' + esc(c.workersMax) + ', scroll rules on (no new play in a fast scroll, 100 ms dwell, off-screen stop), '
    + 'rest after a play 300 ms → 2 s by load, count bump, plays start ' + esc(c.startStaggerMs) + ' ms apart.</div>';
  let noise = null;
  for (const g of D.latest) {
    if (g.noise !== noise) {
      noise = g.noise;
      h += '<h2>' + esc(noise) + '</h2><p class="muted">' + (noise === 'Message storm'
        ? 'New messages arrive and are followed at the bottom, with reactions on them, while two other chats are busy.'
        : '24 of my messages get other members’ reactions at ~180 a second.') + '</p>';
    }
    const tiles = LATEST_TILES.map(([k, target]) => {
      const m = metric[k], v = g.values[k];
      if (!m || v.median == null) return '';
      const gate = target == null ? '' : v.median >= target ? '<span class="badge good">≥ ' + target + ' target</span>' : '<span class="badge bad">below ' + target + '</span>';
      return '<div class="card tile"><div class="name">' + esc(m.label) + '</div><div class="big">' + fmt(v.median, m.unit) + gate + '</div>'
        + '<div class="was">' + (v.runs.length > 1 ? 'runs: ' + v.runs.map((x) => fmt(x)).join(', ') : '1 run') + '</div></div>';
    }).join('');
    const tl = g.afterFling ? flingBars([['now', g.afterFling, 'var(--series-after)', 'Today’s build']], 'Highest bar ' + fmt(Math.max(...g.afterFling.perFling))
      + ' plays per fling: the plays a fast scroll held back start one after another, ' + esc(c.startStaggerMs) + ' ms apart.') : '';
    h += '<div class="group-head"><h3>' + esc(g.client === 'web' ? 'Web' : 'Desktop app') + ' · ' + esc(g.scenario) + '</h3><span class="muted">' + g.count + ' run' + (g.count > 1 ? 's' : '')
      + ' · ' + esc(new Date(g.to).toLocaleString()) + (g.onScreen != null ? ' · ' + g.onScreen + ' of ' + g.targets + ' flooded messages on screen' : '')
      + (g.client === 'web' ? (g.headed ? ' · visible window' : ' · headless') : '') + '</span></div>'
      + (tl ? '<div class="charts">' + tl + '</div>' : '') + '<div class="tiles">' + tiles + '</div>';
  }
  const missing = SETUPS.filter(([cl, sc]) => !D.latest.some((g) => g.noise === 'Reaction storm' && g.client === cl && g.scenario === sc));
  if (missing.length) h += '<div class="card muted" style="margin-top:14px">Not run on today’s build yet: ' + missing.map(([cl, sc]) => cl + ' · ' + sc).join(', ')
    + ' (reaction storm). Run <code>STORM_COMPARE=stagger STORM_CLIENTS="' + [...new Set(missing.map((x) => x[0]))].join(' ') + '" STORM_SCENARIOS="' + [...new Set(missing.map((x) => x[1]))].join(' ') + '" bash scripts/bench/storm.sh</code>.</div>';
  return h + benchmarks();
}

function benchmarks() {
  const icon = { good: '✓', bad: '!' };
  const rows = D.benchmarks.map((b) => '<tr><td><b>' + esc(b.title) + '</b><div class="muted">' + esc(b.noise) + '</div></td><td style="text-align:left">' + esc(b.before) + ' → ' + esc(b.after)
    + '</td><td>' + esc(new Date(b.to).toLocaleDateString()) + '</td><td>' + b.ok + '/' + b.runs + '</td><td style="text-align:left;white-space:normal">'
    + b.findings.map((f) => '<div class="' + f.tone + '">' + icon[f.tone] + ' <span class="muted">' + esc(f.where) + ':</span> ' + esc(f.title) + '</div>').join('') + '</td></tr>').join('');
  return '<h2>Benchmarks we have</h2><div class="table-wrap"><table><thead><tr><th>Benchmark</th><th style="text-align:left">Compares</th><th>Last run</th><th>Runs ok</th>'
    + '<th style="text-align:left">Findings</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
    + '<p class="muted">Each one’s charts: <button class="link" data-k="mode" data-v="compare">Comparisons</button>.</p>';
}

function charts(groups) {
  return groups.map((g) => '<div class="group-head"><h3>' + esc(g.title) + '</h3><span class="muted">' + esc(g.client) + '</span></div>'
    + (flingChart(g) ? '<div class="charts">' + flingChart(g) + '</div>' : '')
    + D.sections.map((sec) => {
      const cards = D.metrics.filter((m) => m.section === sec).map((m) => chart(m, g)).join('');
      return '<h2>' + esc(sec) + '</h2><div class="charts">' + cards + '</div>';
    }).join('')).join('');
}

function table(groups) {
  let h = '<div class="table-wrap"><table><thead><tr><th>Metric</th>' + groups.map((g) => '<th colspan="3">' + esc(g.title) + ' · ' + esc(g.client) + '</th>').join('') + '</tr><tr><th></th>'
    + groups.map((g) => '<th>' + esc(g.sides.before.label) + '</th><th>' + esc(g.sides.after.label) + '</th><th>Δ</th>').join('') + '</tr></thead><tbody>';
  for (const sec of D.sections) {
    h += '<tr class="section"><td colspan="' + (1 + groups.length * 3) + '">' + esc(sec) + '</td></tr>';
    for (const m of D.metrics.filter((x) => x.section === sec)) {
      h += '<tr><td>' + esc(m.label) + (m.unit ? ' <span class="muted">' + esc(m.unit) + '</span>' : '') + '</td>';
      for (const g of groups) {
        const bv = g.sides.before.values[m.key].median, av = g.sides.after.values[m.key].median;
        const why = g.sides.after.missing[m.key] || g.sides.before.missing[m.key];
        const v = verdict(m, bv, av);
        h += '<td title="' + esc(why || '') + '">' + fmt(bv) + '</td><td title="' + esc(why || '') + '">' + fmt(av) + '</td><td class="' + (v === 'neutral' ? '' : v) + '">' + esc(deltaText(m, bv, av)) + '</td>';
      }
      h += '</tr>';
    }
  }
  return h + '</tbody></table></div>';
}

function runList(only) {
  const rows = D.runs.filter((r) => !only || only(r)).slice().sort((a, b) => a.at - b.at).map((r) => '<tr><td>' + esc(r.folder) + '</td><td>' + esc(r.noise) + '</td><td>' + esc(r.scenario) + '</td><td>' + esc(r.side) + '</td><td>' + r.repeat
    + '</td><td class="' + (r.status === 'ok' ? 'status-ok' : 'status-bad') + '">' + esc(r.status) + '</td><td style="text-align:left;white-space:normal">' + esc(r.why)
    + '</td><td>' + (r.durationMs ? Math.round(r.durationMs / 1000) + ' s' : '') + '</td><td style="text-align:left">' + r.shots.map((s) => '<a href="' + esc(s) + '">' + esc(s.split('/').pop()) + '</a>').join(' ') + '</td></tr>').join('');
  return '<h2>' + (only ? 'The runs above' : 'Every run') + '</h2><div class="table-wrap"><table><thead><tr><th>Run</th><th>Bench</th><th>Scenario</th><th>Side</th><th>#</th><th>Status</th><th style="text-align:left">Reason</th><th>Time</th><th style="text-align:left">Screenshots</th></tr></thead><tbody>'
    + rows + '</tbody></table></div>';
}

function conditions(groups) {
  const c = groups[0]?.conditions ?? {};
  return '<details><summary>Conditions and how to read this</summary><div class="card"><p>GPU: ' + esc(c.gpu ?? '?') + ' · CPU throttle ' + esc(c.cpuThrottle ?? '?') + ' · measured window ' + esc(c.seconds ?? '?') + ' s per run.</p>'
    + '<p><b>Page FPS</b> is the whole page’s frame rate; <b>burst FPS</b> is the frame rate of the reaction plays themselves (min and p10 over the plays). '
    + 'The dashed lines are the targets: page FPS min 59 today, burst FPS must stay at or above ~55. <b>Thread traces</b> count elapsed slices per thread, including waits. Concurrent threads can exceed 1000 ms/s in total. CPU utilization and hardware GPU execution time cannot be inferred. Device GPU load covers all apps. '
    + '<b>Interaction</b> numbers exist only in the <i>interaction</i> scenario (typing in the composer and 600 px wheel scrolls during the storm); '
    + '<b>Scroll</b> numbers only in the <i>scroll</i> scenario: cycles of a 3000 px/s fling that takes the flooded messages off screen, 500 ms off, a fling back, '
    + 'a 400 px/s reading scroll, a 120 px bounce and a rest, with the FPS of each kind of phase and the plays that started in it; '
    + 'in <i>idle</i> nothing is typed or scrolled. Each number is the median of the ok runs; hover a row to see every run. A coloured Δ is better (green) or worse (red) after.</p></div></details>';
}

function insights(groups) {
  const icon = { good: '✓', bad: '!', neutral: '•' };
  return '<h2>Insights</h2>' + groups.map((g) => '<div class="group-head"><h3>' + esc(g.title) + '</h3><span class="muted">' + esc(g.client) + '</span></div><div class="insights">'
    + (D.insights[g.id] || []).map((i) => '<div class="card insight ' + i.tone + '"><div class="t"><span class="icon" aria-label="' + i.tone + '">' + icon[i.tone] + '</span>' + esc(i.title)
      + '</div><div class="x">' + esc(i.text) + '</div></div>').join('') + '</div>').join('');
}

function draw() {
  const groups = D.groups.filter((g) => (state.noise === 'all' || g.noise === state.noise) && (state.scenario === 'all' || g.scenario === state.scenario) && (state.client === 'all' || g.client === state.client));
  if (!D.groups.length) { $('#root').innerHTML = '<div class="card empty">No storm runs yet in .run/bench. Run <code>pnpm bench:storm:both</code>.</div>' + runList(); return; }
  if (state.mode === 'latest') { $('#root').innerHTML = '<div class="controls">' + modeSeg() + '</div>' + latestView() + runList((r) => r.current); return; }
  $('#root').innerHTML = controls() + conditions(groups) + insights(groups) + '<h2>Summary</h2>' + tiles(groups) + (state.view === 'table' ? '<h2>All numbers</h2>' + table(groups) : charts(groups)) + runList();
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-k]');
  if (!b) return;
  state[b.dataset.k] = b.dataset.v;
  try { localStorage.setItem('storm-report', JSON.stringify(state)); } catch {}
  draw();
});
const tip = $('#tip');
document.addEventListener('mousemove', (e) => {
  const t = e.target.closest && e.target.closest('[data-tip]');
  if (!t) { tip.style.display = 'none'; return; }
  const { m, side, g } = JSON.parse(t.dataset.tip);
  const grp = D.groups.find((x) => x.id === g), s = grp.sides[side], mm = metric[m], v = s.values[m];
  tip.innerHTML = '<div><b>' + esc(s.label) + '</b> · ' + esc(grp.title) + '</div><div>' + esc(mm.label) + '</div><div>median <b>' + fmt(v.median, mm.unit) + '</b></div><div class="muted">runs: '
    + v.runs.map((x) => fmt(x)).join(', ') + '</div>';
  tip.style.display = 'block';
  tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px';
  tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 8) + 'px';
});
draw();
`;

const runs = loadRuns();
const groups = build(runs);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, page(groups, runs));
const ok = runs.filter((r) => r.status === 'ok').length;
console.log(`storm report: ${out} (${runs.length} runs, ${ok} ok, ${groups.length} groups)`);
if (args.includes('--open')) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [out], { detached: true, stdio: 'ignore' }).unref();
