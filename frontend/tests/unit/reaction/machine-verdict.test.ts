import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { machineDuring } from '../../helpers/reaction/machine';

// helpers/reaction/machine.ts: a slow second excuses an fps check only when the machine was saturated on EVERY slow second.
describe('machineDuring', () => {
  let dir: string;
  const before = process.env.KR1_DIR;
  const T0 = 1_000_000;
  /** One sampler row per second, the row for second i taken at its end; busy % per second as given. */
  const write = (busy: number[], load1 = 9.5) => {
    const rows = busy.map((b, i) => JSON.stringify({ at: T0 + (i + 1) * 1000 + 30, busy: b, load1, cores: 8, top: [['node', 150], ['WindowServer', 40]] }));
    writeFileSync(join(dir, 'series', 'machine.ndjson'), `${rows.join('\n')}\n`);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'machine-'));
    mkdirSync(join(dir, 'series'));
    process.env.KR1_DIR = join(dir, 'checks');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.KR1_DIR; else process.env.KR1_DIR = before;
  });

  it('is busy when every slow second fell on a saturated machine', () => {
    write([95, 40, 92, 30]);
    const v = machineDuring(T0, [39, 60, 44, 60], 50);
    expect(v.busy).toBe(true);
    expect(v.text).toContain('s1 39 fps @ cores 95% load 9.5');
    expect(v.text).toContain('busiest node 150%');
  });

  it('is not busy when one slow second had cores to spare: that one is the app', () => {
    write([95, 40, 60, 30]);
    expect(machineDuring(T0, [39, 60, 44, 60], 50).busy).toBe(false);
  });

  it('is busy on a high load with the cores free: threads waiting for the disk (Spotlight indexing)', () => {
    write([30, 30, 30, 30], 14.8);
    expect(machineDuring(T0, [39, 60, 44, 60], 50).busy).toBe(true);
  });

  it('is not busy without a slow second, however loaded the machine', () => {
    write([99, 99, 99, 99]);
    expect(machineDuring(T0, [60, 60, 60, 60], 50).busy).toBe(false);
  });

  it('says so when nothing was sampled', () => {
    expect(machineDuring(T0, [39, 60], 50)).toEqual({ busy: false, text: 'machine: not sampled' });
  });
});
