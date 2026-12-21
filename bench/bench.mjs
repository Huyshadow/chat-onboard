// The perf matrix runner: every cell of bench.config.json (renderer × CPU profile × run, plus the sync/offline cells), one Playwright
// run of frontend/tests/e2e/reaction/perf-matrix.spec.ts per cell, in real headed Chrome. It needs the live stack, so it is started by
//   cd frontend && bash scripts/test-live.sh perf [--runs=3] [--profiles=desktop,mid-mobile] [--only=smooth,tap,sync] [--renderers=a,b] [--resume=<raw file>]
// which brings the backend up, builds the web client once and then runs this. It keeps going after a failed cell, writes
// bench/bench-results/raw-<time>.json after every cell, and --resume skips the cells already ok in that file.
// Scenarios: baseline smooth scale leak tap (page cells), sync offline (one sync cell, desktop profile, primary renderer),
// lab (its own page cell per renderer, desktop only, at DPR 2: the older renderer bench's clip and size), storm (its own page cell,
// desktop, primary renderer: an idle baseline, then other members flood the viewer's messages).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, '../frontend');
const config = JSON.parse(readFileSync(path.join(here, 'bench.config.json'), 'utf8'));
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const list = (name) => arg(name)?.split(',').map((s) => s.trim()).filter(Boolean);

const PAGE = ['baseline', 'smooth', 'scale', 'leak', 'tap'];
const SYNC = ['sync', 'offline'];
const SOLO = ['lab', 'storm'];
const only = list('only') ?? [...PAGE, ...SYNC, ...SOLO];
const bad = only.filter((s) => !PAGE.includes(s) && !SYNC.includes(s) && !SOLO.includes(s));
if (bad.length) { console.error(`bench: unknown scenarios ${bad.join(', ')}`); process.exit(2); }
const runs = Number(arg('runs') ?? config.runs);
const profiles = config.profiles.filter((p) => !list('profiles') || list('profiles').includes(p.id));
const renderers = config.renderers.filter((r) => !list('renderers') || list('renderers').includes(r.id));
const primary = config.primaryRenderer;

const cells = [];
for (let run = 1; run <= runs; run++) {
  for (const p of profiles) {
    for (const r of renderers) {
      // Tap latency is the primary renderer's only (the slide's Tap-to-Feedback), the other page scenarios every renderer's.
      const scenarios = only.filter((s) => PAGE.includes(s) && (s !== 'tap' || r.id === primary));
      if (scenarios.length) cells.push({ mode: 'page', renderer: r.id, profile: p.id, cpu: p.cpu, run, scenarios });
      // lab: a page of its own at DPR 2 (the context's scale is set when the page opens), the older bench was desktop only.
      if (only.includes('lab') && p.id === 'desktop') cells.push({ mode: 'page', renderer: r.id, profile: p.id, cpu: p.cpu, run, scenarios: ['lab'], dpr: config.scenario.labDpr });
      // storm: its own chat (the viewer's flooded messages would push the other scenarios' target away).
      if (only.includes('storm') && p.id === 'desktop' && r.id === primary) cells.push({ mode: 'page', renderer: r.id, profile: p.id, cpu: p.cpu, run, scenarios: ['baseline', 'storm'] });
    }
  }
  const sync = only.filter((s) => SYNC.includes(s));
  if (sync.length && profiles.some((p) => p.id === 'desktop')) cells.push({ mode: 'sync', renderer: primary, profile: 'desktop', cpu: 1, run, scenarios: sync });
}
const key = (c) => `${c.mode}:${c.renderer}:${c.profile}:r${c.run}:${c.scenarios.join('+')}`;

const resume = arg('resume');
const rawFile = resume ? path.resolve(resume) : path.join(here, 'bench-results', `raw-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
mkdirSync(path.dirname(rawFile), { recursive: true });
const raw = existsSync(rawFile) ? JSON.parse(readFileSync(rawFile, 'utf8')) : { startedAt: new Date().toISOString(), config, argv: process.argv.slice(2), cells: [] };
const done = new Set(raw.cells.filter((c) => c.status === 'ok').map((c) => c.key));
console.log(`bench: ${cells.length} cells (${cells.filter((c) => done.has(key(c))).length} already ok) → ${rawFile}`);

for (const [i, c] of cells.entries()) {
  const k = key(c);
  if (done.has(k)) continue;
  const out = path.join(frontend, '.run/perf', `${k.replace(/[:+]/g, '_')}.json`);
  const cell = { ...c, channel: config.channel, ...config.scenario };
  const started = Date.now();
  process.stdout.write(`[${i + 1}/${cells.length}] ${k} … `);
  const res = spawnSync('pnpm', ['exec', 'playwright', 'test', 'tests/e2e/reaction/perf-matrix.spec.ts', '--reporter=line'], {
    cwd: frontend, encoding: 'utf8', maxBuffer: 64 << 20,
    env: { ...process.env, REACTION_RENDERER: c.renderer, PERF_CELL: JSON.stringify(cell), PERF_OUT: out },
  });
  let result;
  try { result = JSON.parse(readFileSync(out, 'utf8')); } catch { result = { status: 'failed', reason: `no result (playwright exit ${res.status})` }; }
  if (res.status !== 0 && result.status === 'ok') result = { ...result, status: 'failed', reason: `playwright exit ${res.status}` };
  const entry = { key: k, ...c, ...result, wallMs: Date.now() - started, log: result.status === 'ok' ? undefined : `${res.stdout ?? ''}${res.stderr ?? ''}`.slice(-4000) };
  const at = raw.cells.findIndex((x) => x.key === k);
  if (at >= 0) raw.cells[at] = entry; else raw.cells.push(entry);
  raw.updatedAt = new Date().toISOString();
  writeFileSync(rawFile, `${JSON.stringify(raw, null, 2)}\n`);
  console.log(`${entry.status === 'ok' ? '✔' : '✖'} ${Math.round(entry.wallMs / 1000)} s${entry.reason ? ` — ${String(entry.reason).split('\n')[0]}` : ''}`);
}
const failed = raw.cells.filter((c) => c.status !== 'ok').length;
console.log(`bench: ${raw.cells.length - failed} ok, ${failed} failed → ${rawFile}`);
process.exit(failed ? 1 : 0);
