import { describe, expect, it } from 'vitest';
import { createDalProbe, observeApply } from '../../../src/chat/application/observe/dal-observe';

// The chat process's two storage rows for the harness: `perf.sample {dal_q}` once a second (the writer queue's depth and oldest wait),
// and `apply.batch` for each page of incoming updates the store applies.

type Row = { event: string; [k: string]: unknown };

describe('dal probe', () => {
  function rig(stats: () => { depth: number; oldest_ms: number } | undefined) {
    const rows: Row[] = [];
    let fire: (() => void) | null = null;
    let cancelled = 0;
    const probe = createDalProbe({
      observe: { emit: (event, fields) => rows.push({ event, ...fields }) },
      stats,
      setTimer: (fn) => { fire = fn; return () => { cancelled += 1; fire = null; }; },
    });
    return { probe, rows, tick: () => fire?.(), cancelled: () => cancelled };
  }

  it('once a second: perf.sample {dal_q: {depth, oldest_ms}}, and the timer re-arms', () => {
    let depth = 3;
    const t = rig(() => ({ depth, oldest_ms: 80 }));
    t.probe.start();
    t.tick();
    depth = 0;
    t.tick();
    expect(t.rows).toEqual([
      { event: 'perf.sample', dal_q: { depth: 3, oldest_ms: 80 } },
      { event: 'perf.sample', dal_q: { depth: 0, oldest_ms: 80 } },
    ]);
  });

  it('a store with no writer queue to read (a test fake) gives no row', () => {
    const t = rig(() => undefined);
    t.probe.start();
    t.tick();
    expect(t.rows).toEqual([]);
  });

  it('stop() cancels the timer and nothing more is emitted', () => {
    const t = rig(() => ({ depth: 1, oldest_ms: 1 }));
    t.probe.start();
    t.probe.stop();
    t.tick();
    expect(t.rows).toEqual([]);
    expect(t.cancelled()).toBe(1);
  });

  it('a stats() that throws is left out, not thrown', () => {
    const t = rig(() => { throw new Error('closed'); });
    t.probe.start();
    expect(() => t.tick()).not.toThrow();
    expect(t.rows).toEqual([]);
  });
});

describe('observeApply', () => {
  it('apply.batch {n_msgs, store_ms, queue_depth} after the work resolves, and the work\'s result passes through', async () => {
    const rows: Row[] = [];
    let now = 100;
    const result = await observeApply(
      { observe: { emit: (event, fields) => rows.push({ event, ...fields }) }, now: () => now, queueDepth: () => 2 },
      7,
      async () => { now += 30; return 'saved'; },
    );
    expect(result).toBe('saved');
    expect(rows).toEqual([{ event: 'apply.batch', n_msgs: 7, store_ms: 30, queue_depth: 2 }]);
  });

  it('a failed apply is not an apply.batch, and still rejects', async () => {
    const rows: Row[] = [];
    await expect(observeApply({ observe: { emit: (event, fields) => rows.push({ event, ...fields }) }, now: () => 0 }, 1, async () => { throw new Error('disk'); })).rejects.toThrow('disk');
    expect(rows).toEqual([]);
  });

  it('queue_depth is 0 without a reader', async () => {
    const rows: Row[] = [];
    await observeApply({ observe: { emit: (event, fields) => rows.push({ event, ...fields }) }, now: () => 0 }, 1, async () => undefined);
    expect(rows[0]).toMatchObject({ queue_depth: 0 });
  });
});
