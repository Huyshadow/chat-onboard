import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reportDir, runId } from '../../helpers/reaction/report';
import { recordSeries } from '../../helpers/reaction/series';

describe('series', () => {
  let prevRun: string | undefined;
  let prevDir: string | undefined;
  let id: string;
  beforeEach(() => {
    prevRun = process.env.OKR_RUN_ID;
    prevDir = process.env.KR1_DIR;
    delete process.env.KR1_DIR;
    id = `unit-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    process.env.OKR_RUN_ID = id;
  });
  afterEach(() => {
    rmSync(join('.run', 'okr-runs', id), { recursive: true, force: true });
    if (prevRun === undefined) delete process.env.OKR_RUN_ID;
    else process.env.OKR_RUN_ID = prevRun;
    if (prevDir === undefined) delete process.env.KR1_DIR;
    else process.env.KR1_DIR = prevDir;
  });

  const lines = (name: string) => readFileSync(join('.run', 'okr-runs', id, 'series', `${name}.ndjson`), 'utf8').trimEnd().split('\n');

  it('writes one NDJSON line per row under OKR_RUN_ID', () => {
    recordSeries('kr3-legs', [{ msg: 1, send_ms: 10 }]);
    expect(lines('kr3-legs').map((l) => JSON.parse(l))).toEqual([{ msg: 1, send_ms: 10 }]);
  });

  it('appends on a second call and keeps one series per name', () => {
    recordSeries('kr3-legs', [{ msg: 1 }, { msg: 2 }]);
    recordSeries('kr3-legs', [{ msg: 3 }]);
    recordSeries('kr3-trace', [{ a: 1 }]);
    expect(lines('kr3-legs').map((l) => (JSON.parse(l) as { msg: number }).msg)).toEqual([1, 2, 3]);
    expect(lines('kr3-trace')).toHaveLength(1);
  });

  it('follows KR1_DIR: the series folder sits beside the checks folder', () => {
    process.env.KR1_DIR = join('.run', 'okr-runs', id, 'checks');
    recordSeries('kr2-totals', [{ t: 1, v: 2 }]);
    expect(existsSync(join('.run', 'okr-runs', id, 'series', 'kr2-totals.ndjson'))).toBe(true);
  });

  it('refuses a name that is not a plain file stem', () => {
    expect(() => recordSeries('../evil', [{ a: 1 }])).toThrow();
  });

  it('runId reads OKR_RUN_ID, else makes a time plus 4 hex id that never repeats', () => {
    expect(runId()).toBe(id);
    delete process.env.OKR_RUN_ID;
    const a = runId();
    const b = runId();
    expect(a).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{4}$/);
    expect(a).not.toBe(b);
  });

  it('reportDir defaults to .run/okr-runs/<runId>/checks, and the id sticks for the process', () => {
    expect(reportDir()).toBe(join('.run', 'okr-runs', id, 'checks'));
    delete process.env.OKR_RUN_ID;
    const first = reportDir();
    expect(reportDir()).toBe(first);
    rmSync(join(first, '..'), { recursive: true, force: true });
  });
});
