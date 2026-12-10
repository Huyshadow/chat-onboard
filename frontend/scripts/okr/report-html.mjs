// The HTML page of an OKR run: scripts/okr/report.html with the run's checks, fps/latency series, tap ledger and git state filled
// in, written to .run/okr-runs/<run_id>/report.html and copied to .run/okr-report.html (the latest). all.sh runs it after the KR
// table; by hand: `node scripts/okr/report-html.mjs [run_id]` (default: OKR_RUN_ID, else the run .run/kr1 points to).
// "Was" values come from the newest earlier run of the same client that has checks. Plain Node, no dependency.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentRunId, loadEvents, reconcile } from './ledger.mjs';

const RUNS_DIR = '.run/okr-runs';
const KR_ROWS = { 'kr1-animation': 'animation', 'kr2-spam': 'spam', 'kr3-sync': 'sync', 'kr4-o2o': 'o2o', 'kr5-dal': 'dal' };
const here = path.dirname(fileURLToPath(import.meta.url));

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const ndjson = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

function checksOf(id) {
  const dir = path.join(RUNS_DIR, id, 'checks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('kr1-report')).sort().map((f) => {
    const c = readJson(path.join(dir, f));
    return { row: c.row, name: c.name, status: c.status, value: c.value ?? null, unit: c.unit ?? null, samples: c.samples ?? null, threshold: c.threshold, measured: c.measured };
  });
}

/** meta.json (written by all.sh), else guessed from the checks: a desktop run's live checks name the desktop app. */
function metaOf(id) {
  const file = path.join(RUNS_DIR, id, 'meta.json');
  if (existsSync(file)) return readJson(file);
  const live = checksOf(id).filter((c) => c.row !== 'dal');
  return { client: live.some((c) => /^desktop\b|desktop app/.test(c.measured ?? '')) ? 'desktop' : 'web' };
}

function ledgerOf(id) {
  try {
    const { events, files } = loadEvents(id);
    if (files.length === 0) return {};
    const l = reconcile(events);
    const ms = (v) => (Number.isFinite(v) ? v : null);
    return {
      taps: l.taps, applied: l.applied, lost: l.lost.length, doubled: l.doubled.length, never_converged: l.neverConverged.length,
      diverged: l.diverged?.length ?? 0, p50: ms(l.convergeP.p50), p95: ms(l.convergeP.p95), p99: ms(l.convergeP.p99),
    };
  } catch (e) {
    process.stderr.write(`okr report: ledger: ${e instanceof Error ? e.message : String(e)}\n`);
    return {};
  }
}

function git(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

const id = process.argv[2] || currentRunId();
if (!id || !existsSync(path.join(RUNS_DIR, id))) {
  process.stderr.write(`okr report: no run folder for '${id ?? ''}' under ${RUNS_DIR}\n`);
  process.exit(1);
}
const meta = metaOf(id);
const client = meta.client ?? 'web';
const series = path.join(RUNS_DIR, id, 'series');
const run = {
  client, id, checks: checksOf(id), ledger: ledgerOf(id),
  series: {
    kr1: ndjson(path.join(series, 'kr1-fps.ndjson')).map((r) => r.fps),
    kr1storm: ndjson(path.join(series, 'kr1-storm-fps.ndjson')).map((r) => r.fps),
    kr2: ndjson(path.join(series, 'kr2-fps.ndjson')).map((r) => r.fps),
    kr4: ndjson(path.join(series, 'kr4-fps.ndjson')).map((r) => r.fps),
    kr3: ndjson(path.join(series, 'kr3-legs.ndjson')).map((r) => r.latency_ms),
  },
};

// The run before: same client, older id (ids start with the ISO time), with checks.
const previous = readdirSync(RUNS_DIR).filter((d) => d < id && checksOf(d).length > 0 && metaOf(d).client === client).sort().at(-1);
const base = {};
if (previous) base[client] = Object.fromEntries(checksOf(previous).filter((c) => c.value != null).map((c) => [`${c.row}/${c.name}`, c.value]));

const origin = git('remote', 'get-url', 'origin');
// Without meta.json (runs before it existed): the KRs whose rows left a check.
const krs = meta.krs ?? Object.keys(KR_ROWS).filter((k) => run.checks.some((c) => c.row === KR_ROWS[k]));
const page = {
  ...meta, krs, rows: krs.map((k) => KR_ROWS[k]).filter(Boolean),
  branch: git('rev-parse', '--abbrev-ref', 'HEAD'), sha: git('rev-parse', '--short=8', 'HEAD'), dirty: Boolean(git('status', '--porcelain', '--untracked-files=no')),
  repo: origin?.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, ''),
  // The run id starts with its local start time (YYYY-MM-DDTHH-MM-SS); meta.json has it exactly.
  when: new Date(meta.startedAt ?? id.slice(0, 19).replace(/T(\d\d)-(\d\d)-(\d\d)$/, 'T$1:$2:$3')).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
  previous: previous ? { [client]: previous } : {},
};

// '</' is escaped so a measured string can never close the page's <script>.
const json = (v) => JSON.stringify(v).replace(/<\//g, '<\\/');
const html = readFileSync(path.join(here, 'report.html'), 'utf8')
  .replace('/*RUNS*/[]', () => json([run]))
  .replace('/*BASE*/{}', () => json(base))
  .replace('/*META*/{}', () => json(page));
const out = path.join(RUNS_DIR, id, 'report.html');
writeFileSync(out, html);
copyFileSync(out, '.run/okr-report.html');
console.log(`okr: HTML report ${path.resolve(out)} (latest: ${path.resolve('.run/okr-report.html')})`);
