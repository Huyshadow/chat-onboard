import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordCheck, renderMarkdown, summarize, writeReport, type Check, type Row } from '../../helpers/reaction/report';

const expected: Record<Row, string[]> = {
  animation: ['a', 'b'],
  spam: ['c'],
  sync: ['d'],
  o2o: ['e'],
  dal: ['f'],
};

function check(row: Row, name: string, status: Check['status']): Check {
  return { row, name, measured: 'm', threshold: 't', status, tier: 'vitest' };
}

function all(status: Check['status']): Check[] {
  return (Object.keys(expected) as Row[]).flatMap((row) => expected[row].map((name) => check(row, name, status)));
}

describe('report', () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.KR1_DIR;
    dir = mkdtempSync(join(tmpdir(), 'kr1-'));
    process.env.KR1_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.KR1_DIR;
    else process.env.KR1_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it('recordCheck overwrites the same row and name', () => {
    recordCheck(check('spam', 'req-per-sec', 'fail'));
    recordCheck({ ...check('spam', 'req-per-sec', 'pass'), measured: 'latest' });
    expect(readdirSync(dir)).toEqual(['spam--req-per-sec.json']);
    expect(JSON.parse(readFileSync(join(dir, 'spam--req-per-sec.json'), 'utf8'))).toMatchObject({ status: 'pass', measured: 'latest' });
  });

  it('recordCheck round-trips value, unit and samples', () => {
    recordCheck({ ...check('sync', 'p95-convergence', 'pass'), value: 556, unit: 'ms', samples: 72 });
    expect(JSON.parse(readFileSync(join(dir, 'sync--p95-convergence.json'), 'utf8'))).toMatchObject({ value: 556, unit: 'ms', samples: 72 });
  });

  it('summarizes pass, fail, missing and deferred', () => {
    expect(summarize(all('pass'), expected).every((r) => r.status === 'pass')).toBe(true);
    expect(summarize(all('deferred'), expected).every((r) => r.status === 'deferred')).toBe(true);
    expect(summarize([...all('pass').filter((c) => c.name !== 'c'), check('spam', 'c', 'fail')], expected).find((r) => r.row === 'spam')?.status).toBe('fail');
    expect(summarize([], expected).every((r) => r.status === 'missing')).toBe(true);
  });

  it('lists absent names for a partial row', () => {
    const rows = summarize([check('animation', 'a', 'pass')], expected);
    const animation = rows.find((r) => r.row === 'animation');
    expect(animation?.status).toBe('missing');
    expect(animation?.details).toContain('b');
  });

  it('fail outranks missing, missing outranks deferred', () => {
    const rows = summarize([check('animation', 'a', 'fail'), check('spam', 'c', 'deferred'), check('o2o', 'e', 'deferred')], expected);
    expect(rows.find((r) => r.row === 'animation')?.status).toBe('fail');
    expect(rows.find((r) => r.row === 'spam')?.status).toBe('deferred');
    expect(rows.find((r) => r.row === 'dal')?.status).toBe('missing');
  });

  it('renders a markdown table in row order', () => {
    const md = renderMarkdown(summarize([], expected));
    expect(md.startsWith('| KR1 line | Status | Details |')).toBe(true);
    const idx = ['animation', 'spam', 'sync', 'o2o', 'dal'].map((r) => md.indexOf(`| ${r} |`));
    expect(idx.every((i) => i > 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it('writeReport writes kr1-report.json and kr1-report.md', () => {
    const out = join(dir, 'out', 'nested');
    const checks = [check('animation', 'a', 'pass')];
    const rows = summarize(checks, expected);
    writeReport(out, rows, checks);
    const json = JSON.parse(readFileSync(join(out, 'kr1-report.json'), 'utf8')) as { generatedAt: string; rows: unknown; checks: unknown };
    expect(Number.isNaN(Date.parse(json.generatedAt))).toBe(false);
    expect(json.rows).toEqual(rows);
    expect(json.checks).toEqual(checks);
    expect(readFileSync(join(out, 'kr1-report.md'), 'utf8')).toBe(renderMarkdown(rows));
  });
});
