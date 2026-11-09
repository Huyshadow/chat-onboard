// Standalone: no relative imports, erasable TypeScript only (runs with node --experimental-strip-types).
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
}

export interface RowSummary {
  row: Row;
  status: CheckStatus | 'missing';
  details: string;
}

const ROW_ORDER: Row[] = ['animation', 'spam', 'sync', 'o2o', 'dal'];

function reportDir(): string {
  return process.env.KR1_DIR ?? '.run/kr1';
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
  const dir = reportDir();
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
