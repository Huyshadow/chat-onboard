// Standalone: no relative imports, erasable TypeScript only (runs with node --experimental-strip-types).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type Row = 'animation' | 'spam' | 'sync' | 'o2o' | 'dal';
export type CheckStatus = 'pass' | 'fail' | 'deferred';

export interface Check {
  row: Row;
  name: string;
  measured: string;
  threshold: string;
  status: CheckStatus;
  tier: 'vitest' | 'playwright';
  /** The number behind `measured` (the prose stays for people), so runs can be compared: e.g. 556 with unit 'ms'. */
  value?: number;
  unit?: string;
  /** How many samples the value stands on (72 latencies for a p95). */
  samples?: number;
}

export interface RowSummary {
  row: Row;
  status: CheckStatus | 'missing';
  details: string;
}

const ROW_ORDER: Row[] = ['animation', 'spam', 'sync', 'o2o', 'dal'];

/** The run this process belongs to: OKR_RUN_ID from the runner (common.sh), else a new `YYYY-MM-DDTHH-MM-SS-<4hex>`.
 * The 4 random hex keep two runs started in the same second from overwriting each other's folder. */
export function runId(): string {
  return process.env.OKR_RUN_ID || `${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}-${randomBytes(2).toString('hex')}`;
}

/** Where the checks of this run go: KR1_DIR when the runner sets it, else .run/okr-runs/<runId>/checks.
 * .run/kr1 is a symlink to the latest run's checks (common.sh), so a reader of the old path still finds them. */
export function reportDir(): string {
  if (process.env.KR1_DIR) return process.env.KR1_DIR;
  // Keep a made-up id for the rest of the process, or the next call (and series.ts) would pick another folder.
  process.env.OKR_RUN_ID = runId();
  return join('.run', 'okr-runs', process.env.OKR_RUN_ID, 'checks');
}

export function recordCheck(c: Check): void {
  const dir = reportDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${c.row}--${c.name}.json`), `${JSON.stringify(c, null, 2)}\n`);
}

export function summarize(checks: Check[], expected: Record<Row, string[]>): RowSummary[] {
  return ROW_ORDER.map((row) => {
    const mine = checks.filter((c) => c.row === row);
    const have = new Set(mine.map((c) => c.name));
    const absent = expected[row].filter((n) => !have.has(n));
    const failed = mine.filter((c) => c.status === 'fail');
    if (failed.length > 0) {
      return { row, status: 'fail', details: failed.map((c) => `${c.name}: ${c.measured} (needs ${c.threshold})`).join('; ') };
    }
    if (absent.length > 0) return { row, status: 'missing', details: `missing: ${absent.join(', ')}` };
    const deferred = mine.filter((c) => c.status === 'deferred');
    if (deferred.length > 0) return { row, status: 'deferred', details: `deferred: ${deferred.map((c) => c.name).join(', ')}` };
    return { row, status: 'pass', details: mine.map((c) => `${c.name}: ${c.measured}`).join('; ') };
  });
}

export function renderMarkdown(rows: RowSummary[]): string {
  const lines = ['| KR1 line | Status | Details |', '| --- | --- | --- |'];
  for (const r of rows) lines.push(`| ${r.row} | ${r.status} | ${r.details.replace(/\|/g, '\\|')} |`);
  return `${lines.join('\n')}\n`;
}

export function writeReport(outDir: string, rows: RowSummary[], checks: Check[]): void {
  mkdirSync(outDir, { recursive: true });
  const report = { generatedAt: new Date().toISOString(), rows, checks };
  writeFileSync(join(outDir, 'kr1-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'kr1-report.md'), renderMarkdown(rows));
}

function main(): void {
  // Run by hand with no runner env: read the latest run through the .run/kr1 symlink, do not start a new empty run.
  const dir = process.env.KR1_DIR || process.env.OKR_RUN_ID ? reportDir() : '.run/kr1';
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    // no reports yet: every row is missing
  }
  const checks = files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Check);
  const expected = JSON.parse(readFileSync(join(dirname(process.argv[1] ?? ''), 'kr1-checks.json'), 'utf8')) as Record<Row, string[]>;
  const rows = summarize(checks, expected);
  process.stdout.write(renderMarkdown(rows));
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  if (outIdx >= 0 && !outDir) throw new Error('--out requires a directory');
  if (outDir) writeReport(outDir, rows, checks);
  process.exit(rows.every((r) => r.status === 'pass' || r.status === 'deferred') ? 0 : 1);
}

// No import.meta: Playwright loads this file as CommonJS when a spec imports recordCheck.
if (basename(process.argv[1] ?? '') === 'report.ts') main();
