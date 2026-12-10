// Standalone: no relative imports, erasable TypeScript only (runs with node --experimental-strip-types).
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// A series is the raw rows behind a number (one row per sample, per frame, per tap), kept next to the checks of the same run:
//   .run/okr-runs/<run_id>/checks/<row>--<name>.json    the verdicts (report.ts)
//   .run/okr-runs/<run_id>/series/<name>.ndjson          the rows (this file), one JSON object per line
// With KR1_DIR set (a scratch run), the series folder sits beside it: <KR1_DIR>/../series.

export function seriesDir(): string {
  if (process.env.KR1_DIR) return join(process.env.KR1_DIR, '..', 'series');
  // No run id from the runner: make one and keep it for the process, so report.ts and this file land in the same run folder.
  const id = (process.env.OKR_RUN_ID ??= `${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}-${randomBytes(2).toString('hex')}`);
  return join('.run', 'okr-runs', id, 'series');
}

/** Appends `rows` to the series `name` of this run, one JSON line each. Two calls with the same name add to the same file. */
export function recordSeries(name: string, rows: readonly object[]): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`series name must be a plain file stem: ${name}`);
  const dir = seriesDir();
  mkdirSync(dir, { recursive: true });
  if (rows.length === 0) return;
  appendFileSync(join(dir, `${name}.ndjson`), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}
