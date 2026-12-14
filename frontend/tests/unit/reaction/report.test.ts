import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ledgerLine, recordCheck, renderLedger, renderMarkdown, summarize, writeReport, type Check, type LedgerSummary, type Row } from '../../helpers/reaction/report';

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

  describe('ledger rows', () => {
    const ledger: LedgerSummary = {
      taps: 12, applied: 11, lost: ['op-9'], doubled: [], neverConverged: [[7, 4], [8, 2]],
      convergeP: { p50: 120, p95: Infinity, p99: Infinity }, backendLines: 4,
    };

    it('prints the ledger line the runner shows after the KR table', () => {
      expect(ledgerLine(ledger)).toBe('lost 1 · doubled 0 · never converged 2');
    });

    it('renders a row per count, the lost ids and the convergence percentiles', () => {
      const md = renderLedger(ledger);
      expect(md).toContain('| taps | 12 |');
      expect(md).toContain('| applied | 11 |');
      expect(md).toContain('| lost | 1 (op-9) |');
      expect(md).toContain('| doubled | 0 |');
      expect(md).toContain('| never converged | 2 (conv 7@4, conv 8@2) |');
      expect(md).toContain('| converge p50 / p95 / p99 | 120 / never / never ms |');
      expect(md.trimEnd().split('\n').at(-1)).toBe('lost 1 · doubled 0 · never converged 2');
    });

    it('a ledger that counted divergences prints them on the line and as a row', () => {
      const withDiverged: LedgerSummary = { ...ledger, diverged: [{ device: 'A', msg: 7, local_rev: 2, server_rev: 7 }] };
      expect(ledgerLine(withDiverged)).toBe('lost 1 · doubled 0 · never converged 2 · diverged 1');
      expect(renderLedger(withDiverged)).toContain('| diverged | 1 (A:7@2→7) |');
      expect(renderLedger(withDiverged).trimEnd().split('\n').at(-1)).toBe('lost 1 · doubled 0 · never converged 2 · diverged 1');
      expect(renderLedger({ ...ledger, diverged: [] })).toContain('| diverged | 0 |');
    });

    it('says so when the backend logs were not read', () => {
      expect(renderLedger({ ...ledger, backendLines: 0 })).toContain('no backend log lines');
    });

    it('renderMarkdown puts the ledger after the KR table, and writeReport saves it', () => {
      const rows = summarize([], expected);
      const md = renderMarkdown(rows, ledger);
      expect(md.indexOf('| dal |')).toBeLessThan(md.indexOf('| Ledger |'));
      expect(renderMarkdown(rows)).not.toContain('Ledger');
      const out = join(dir, 'out');
      writeReport(out, rows, [], ledger);
      expect(readFileSync(join(out, 'kr1-report.md'), 'utf8')).toBe(md);
      expect(JSON.parse(readFileSync(join(out, 'kr1-report.json'), 'utf8')).ledger).toMatchObject({ taps: 12, lost: ['op-9'] });
    });
  });
});
