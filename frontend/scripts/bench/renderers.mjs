// Renderer benchmark runner (docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md, Wiring):
//   pnpm bench:renderers [--only sweep|kinds|kr1|gate] [--resume <run>] [--repeats 3]
// --only gate is the regression gate for the shipped renderer (report.mjs GATE): it exits 1 when the gate fails.
// = bash scripts/test-live.sh bench …, which starts the live backend and builds once, then runs this. Every run is ONE
// Playwright invocation of renderer-bench.spec.ts (or the KR1 spec) with REACTION_* + BENCH_* in its env — never an edit of
// frontend/.env — one at a time (shared containers, one Electron at a time). It keeps going after a failure, writes
// .run/bench/<run>/results.json after every run and report.md at the end, and --resume skips run ids already ok.
// BENCH_KINDS_ONLY=js-sprite,lottie-svg narrows the kinds, BENCH_SCENARIOS_ONLY=interaction,abort-off the scenarios (smoke runs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BENCH_KINDS, buildRunList, checkGate, renderReport } from './report.mjs';

const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const only = arg('--only');
if (only && !['sweep', 'kinds', 'kr1', 'gate'].includes(only)) { console.error(`bench: --only must be sweep, kinds, kr1 or gate, not ${only}`); process.exit(2); }
const repeats = Number(arg('--repeats') ?? 3);
const run = arg('--resume') ?? new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const kinds = process.env.BENCH_KINDS_ONLY ? process.env.BENCH_KINDS_ONLY.split(',').map((k) => k.trim()) : BENCH_KINDS;
const bad = kinds.filter((k) => !BENCH_KINDS.includes(k));
if (bad.length) { console.error(`bench: unknown kinds ${bad.join(', ')}`); process.exit(2); }

const dir = path.resolve('.run/bench', run);
mkdirSync(dir, { recursive: true });
const resultsFile = path.join(dir, 'results.json');
const results = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : [];
const done = new Set(results.filter((r) => r.status === 'ok').map((r) => r.runId));

// The observe collector: desktop runs read the main process's perf.sample (CPU, GPU %, working set) from its log.
const observeUrl = process.env.CHAT_OBSERVE_URL ?? 'http://127.0.0.1:7090';
const observeEnv = { CHAT_OBSERVE: '1', CHAT_OBSERVE_URL: observeUrl, OKR_RUN_ID: `bench-${run}` };
let collector = null;
if (spawnSync('curl', ['--silent', '--fail', '--max-time', '1', `${observeUrl}/metrics`]).status !== 0) {
  const { spawn } = await import('node:child_process');
  collector = spawn(process.execPath, ['scripts/observe/collector.mjs'], { stdio: 'ignore', detached: false });
  await new Promise((r) => setTimeout(r, 1000));
}

const scenarios = process.env.BENCH_SCENARIOS_ONLY ? process.env.BENCH_SCENARIOS_ONLY.split(',').map((s) => s.trim()) : null;
const plan = buildRunList({ repeats, only, kinds }).filter((p) => !scenarios || scenarios.includes(p.scenario));
console.log(`bench ${run}: ${plan.length} runs (${plan.filter((p) => done.has(p.runId)).length} already ok)`);

function kr1Result(p, runDir, status, startedAt) {
  // KR1 writes its checks (fps-noise, longtasks-noise) as JSON files; the report shows their value and measured line.
  const checks = existsSync(runDir) ? readdirSync(runDir).filter((f) => f.endsWith('.json') && f !== 'result.json').map((f) => JSON.parse(readFileSync(path.join(runDir, f), 'utf8'))) : [];
  const fps = checks.find((c) => c.name === 'fps-noise');
  const lt = checks.find((c) => c.name === 'longtasks-noise');
  return {
    runId: p.runId, kind: p.kind, workers: p.workers, target: p.target, scenario: p.scenario, repeat: p.repeat,
    status: fps ? 'ok' : status, ...(fps ? {} : { reason: 'KR1 wrote no fps check' }), startedAt, durationMs: Date.now() - startedAt,
    measures: { pageFpsMin: fps?.value ?? null, longTasks: lt?.value ?? null }, missing: fps ? {} : { pageFpsMin: 'KR1 wrote no fps check' },
    kr1: checks.map((c) => ({ name: c.name, status: c.status, measured: c.measured })),
    shots: existsSync(runDir) ? readdirSync(runDir).filter((f) => f.endsWith('.png')).sort() : [],
  };
}

for (const [i, p] of plan.entries()) {
  if (done.has(p.runId)) continue;
  const runDir = path.join(dir, p.runId);
  mkdirSync(runDir, { recursive: true });
  const startedAt = Date.now();
  console.log(`[${i + 1}/${plan.length}] ${p.runId}`);
  const spec = p.part === 'kr1' ? 'tests/e2e/reaction/live-animation-noise.spec.ts' : 'tests/e2e/reaction/renderer-bench.spec.ts';
  const env = { ...process.env, ...observeEnv, ...p.env, BENCH_RUN: run, KR1_DIR: runDir };
  // A failed run keeps its Playwright trace (the last action before a hang or a timeout) in its own folder.
  const res = spawnSync('pnpm', ['exec', 'playwright', 'test', spec, '--trace', 'retain-on-failure', '--output', path.join(runDir, 'pw')], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(path.join(runDir, 'playwright.log'), `${res.stdout ?? ''}${res.stderr ?? ''}`);
  const resultFile = path.join(runDir, 'result.json');
  let result;
  if (p.part === 'kr1') result = kr1Result(p, runDir, res.status === 0 ? 'ok' : 'failed', startedAt);
  else if (existsSync(resultFile)) result = JSON.parse(readFileSync(resultFile, 'utf8'));
  else result = { runId: p.runId, kind: p.kind, workers: p.workers, target: p.target, scenario: p.scenario, repeat: p.repeat, status: 'failed', reason: `no result.json (playwright exit ${res.status})`, startedAt, durationMs: Date.now() - startedAt };
  result.runId = p.runId;
  const at = results.findIndex((r) => r.runId === p.runId);
  if (at >= 0) results[at] = result;
  else results.push(result);
  writeFileSync(resultsFile, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`  → ${result.status}${result.reason ? `: ${result.reason}` : ''}`);
}

writeFileSync(path.join(dir, 'report.md'), renderReport(results, { run }));
collector?.kill();
const counts = results.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
console.log(`bench ${run}: ${JSON.stringify(counts)}; report: ${path.join(dir, 'report.md')}`);
if (only === 'gate') {
  const g = checkGate(results);
  for (const c of g.checks.filter((c) => !c.pass)) console.log(`gate FAIL ${c.target} ${c.key}: ${c.value ?? `missing (${c.reason})`} not ${c.op} ${c.limit ?? '?'}${c.baseline === null ? '' : ` (thorvg-main ${c.baseline})`}`);
  for (const p of g.problems) console.log(`gate FAIL ${p}`);
  console.log(`gate ${g.pass ? 'PASS' : 'FAIL'}`);
  process.exit(g.pass ? 0 : 1);
}
