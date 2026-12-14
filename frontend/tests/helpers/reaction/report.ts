// Standalone: no relative imports, erasable TypeScript only (runs with node --experimental-strip-types).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

/** What scripts/okr/ledger.mjs `reconcile` returns (restated here: this file imports nothing relative, because Playwright loads it as CommonJS). */
export interface LedgerSummary {
  taps: number;
  applied: number;
  lost: string[];
  doubled: string[];
  /** [conv, seq] of each SIGNAL a device never painted within the window. */
  neverConverged: Array<[number, number]>;
  /** Absent from a ledger of an older reconcile. */
  diverged?: Array<{ device: string; msg: number; local_rev: number; server_rev: number }>;
  convergeP: { p50: number | null; p95: number | null; p99: number | null };
  backendLines: number;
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

/** `lost 0 · doubled 0 · never converged 0 · diverged 0`: the line a runner prints after the KR table. */
export function ledgerLine(l: LedgerSummary): string {
  return `lost ${l.lost.length} · doubled ${l.doubled.length} · never converged ${l.neverConverged.length}${l.diverged ? ` · diverged ${l.diverged.length}` : ''}`;
}

const SHOWN_IDS = 5;
/** Ids behind a count, cut at five so a bad run is a row, not a page. */
const withIds = (n: number, ids: string[]): string => (n === 0 ? '0' : `${n} (${ids.slice(0, SHOWN_IDS).join(', ')}${n > SHOWN_IDS ? `, +${n - SHOWN_IDS}` : ''})`);
const ms = (v: number | null): string => (v === null ? '-' : v === Infinity ? 'never' : String(v));

/** The ledger rows of a run (taps followed to rows and to every device's paint), then the one-line summary. */
export function renderLedger(l: LedgerSummary): string {
  const lines = [
    '| Ledger | Count |',
    '| --- | --- |',
    `| taps | ${l.taps} |`,
    `| applied | ${l.applied} |`,
    `| lost | ${withIds(l.lost.length, l.lost)} |`,
    `| doubled | ${withIds(l.doubled.length, l.doubled)} |`,
    `| never converged | ${withIds(l.neverConverged.length, l.neverConverged.map(([c, r]) => `conv ${c}@${r}`))} |`,
    ...(l.diverged ? [`| diverged | ${withIds(l.diverged.length, l.diverged.map((d) => `${d.device}:${d.msg}@${d.local_rev}→${d.server_rev}`))} |`] : []),
    `| converge p50 / p95 / p99 | ${ms(l.convergeP.p50)} / ${ms(l.convergeP.p95)} / ${ms(l.convergeP.p99)} ms |`,
  ];
  if (l.backendLines === 0) lines.push('', 'no backend log lines were read: `applied` counts the ACKs, and a commit no core wrote cannot show as lost');
  return `${lines.join('\n')}\n\n${ledgerLine(l)}\n`;
}

export type ReactFormat = 'lottie' | 'svg';

/** Which built-in react set the run used: OKR_REACT_FORMAT from the runner (common.sh), else the marker the import script left in
 * the assets folder (run by hand), else undefined (a folder filled before the marker existed says nothing, so nothing is claimed). */
export function reactFormat(): ReactFormat | undefined {
  const from = process.env.OKR_REACT_FORMAT;
  if (from === 'lottie' || from === 'svg') return from;
  try {
    const marker = readFileSync(resolve(dirname(process.argv[1] ?? ''), '../../../src/renderer/assets/reactions/.format'), 'utf8').trim();
    return marker === 'lottie' || marker === 'svg' ? marker : undefined;
  } catch {
    return undefined;
  }
}

/** The line under the KR table that says which react set the numbers came from: an svg run measures still icons, so its KR1 is not comparable to a Lottie run's. */
export const formatLine = (f: ReactFormat): string =>
  `React format: ${f}${f === 'svg' ? ' (built-ins drawn from idle.svg, no Lottie: KR1 checks that no play started and the icons are images)' : ' (Lottie animations)'}`;

export function renderMarkdown(rows: RowSummary[], ledger?: LedgerSummary, format?: ReactFormat): string {
  const lines = ['| KR1 line | Status | Details |', '| --- | --- | --- |'];
  for (const r of rows) lines.push(`| ${r.row} | ${r.status} | ${r.details.replace(/\|/g, '\\|')} |`);
  return `${lines.join('\n')}\n${format ? `\n${formatLine(format)}\n` : ''}${ledger ? `\n${renderLedger(ledger)}` : ''}`;
}

export function writeReport(outDir: string, rows: RowSummary[], checks: Check[], ledger?: LedgerSummary, format?: ReactFormat): void {
  mkdirSync(outDir, { recursive: true });
  // Infinity (a never-converged sample in a percentile) is not JSON: it is written as "never".
  const json = ledger && { ...ledger, convergeP: Object.fromEntries(Object.entries(ledger.convergeP).map(([k, v]) => [k, v === Infinity ? 'never' : v])) };
  const report = { generatedAt: new Date().toISOString(), ...(format && { reactFormat: format }), rows, checks, ...(json && { ledger: json }) };
  writeFileSync(join(outDir, 'kr1-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'kr1-report.md'), renderMarkdown(rows, ledger, format));
}

/** The ledger of the run: scripts/okr/ledger.mjs over the run's event stream. Loaded here, not at the top, so a spec that only
 * imports recordCheck does not pull it in. Undefined when there is no run id or nothing was recorded for it. */
async function runLedger(): Promise<LedgerSummary | undefined> {
  const mod = (await import(pathToFileURL(resolve(dirname(process.argv[1] ?? ''), '../../../scripts/okr/ledger.mjs')).href)) as {
    currentRunId(): string | undefined;
    loadEvents(runId: string): { events: Record<string, unknown>[]; files: string[] };
    reconcile(events: Record<string, unknown>[]): LedgerSummary;
  };
  const id = mod.currentRunId();
  if (!id) return undefined;
  const { events, files } = mod.loadEvents(id);
  if (files.length === 0) return undefined;
  return mod.reconcile(events);
}

async function main(): Promise<void> {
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
  const ledger = await runLedger().catch((e: unknown) => {
    process.stderr.write(`ledger: ${e instanceof Error ? e.message : String(e)}\n`);
    return undefined;
  });
  const format = reactFormat();
  process.stdout.write(renderMarkdown(rows, ledger, format));
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  if (outIdx >= 0 && !outDir) throw new Error('--out requires a directory');
  if (outDir) writeReport(outDir, rows, checks, ledger, format);
  process.exit(rows.every((r) => r.status === 'pass' || r.status === 'deferred') ? 0 : 1);
}

// No import.meta: Playwright loads this file as CommonJS when a spec imports recordCheck.
if (basename(process.argv[1] ?? '') === 'report.ts') void main();
