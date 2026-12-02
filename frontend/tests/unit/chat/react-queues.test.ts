import { describe, expect, it } from 'vitest';
import { createReactQueues, REACT_BACKGROUND_GAP_MS } from '../../../src/chat/application/react-queues';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The two pull queues (spec §6 queues): priority work runs at once and blocks the resend; background work is one job at a time,
// REACT_BACKGROUND_GAP_MS apart, and does not start while priority has work.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

/** A job the test finishes by hand. */
function held(log: string[], name: string) {
  let finish!: () => void;
  let fail!: (err: Error) => void;
  const job = () => {
    log.push(`start:${name}`);
    return new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  };
  return { job, finish: () => finish(), fail: (e: Error) => fail(e) };
}

function setup(promoted: number[] = []) {
  const clock = createFakeScheduler();
  const queues = createReactQueues({ setTimer: clock.schedule, promoted: (conv) => promoted.push(conv) });
  return { clock, queues, log: [] as string[] };
}

describe('priority', () => {
  it('starts the job at once and settles when it is done', async () => {
    const t = setup();
    const a = held(t.log, 'a');
    let done = false;
    void t.queues.priority(a.job).then(() => { done = true; });
    expect(t.log).toEqual(['start:a']);
    await flush();
    expect(done).toBe(false);
    a.finish();
    await flush();
    expect(done).toBe(true);
  });

  it('hands a failing job to its caller and keeps working for the next', async () => {
    const t = setup();
    const a = held(t.log, 'a');
    const result = t.queues.priority(a.job).then(() => 'ok', (e: Error) => e.message);
    a.fail(new Error('offline'));
    expect(await result).toBe('offline');
    await t.queues.priority(async () => { t.log.push('b'); });
    expect(t.log).toEqual(['start:a', 'b']);
  });
});

describe('background', () => {
  it('waits while priority has work, then starts', async () => {
    const t = setup();
    const p = held(t.log, 'p');
    void t.queues.priority(p.job);
    t.queues.background(async () => { t.log.push('bg'); });
    t.clock.advance(60_000);
    await flush();
    expect(t.log).toEqual(['start:p']);
    p.finish();
    await flush();
    expect(t.log).toEqual(['start:p', 'bg']);
  });

  it('runs one job at a time, REACT_BACKGROUND_GAP_MS apart', async () => {
    const t = setup();
    const a = held(t.log, 'a');
    t.queues.background(a.job);
    t.queues.background(async () => { t.log.push('b'); });
    await flush();
    expect(t.log).toEqual(['start:a']);
    a.finish();
    await flush();
    t.clock.advance(REACT_BACKGROUND_GAP_MS - 1);
    await flush();
    expect(t.log).toEqual(['start:a']);
    t.clock.advance(1);
    await flush();
    expect(t.log).toEqual(['start:a', 'b']);
  });

  it('a failing job does not stop the queue', async () => {
    const t = setup();
    t.queues.background(async () => { throw new Error('offline'); });
    t.queues.background(async () => { t.log.push('next'); });
    await flush();
    t.clock.advance(REACT_BACKGROUND_GAP_MS);
    await flush();
    expect(t.log).toEqual(['next']);
  });

  it('a priority job that arrives meanwhile holds the next background job back', async () => {
    const t = setup();
    t.queues.background(async () => { t.log.push('a'); });
    t.queues.background(async () => { t.log.push('b'); });
    await flush();
    const p = held(t.log, 'p');
    void t.queues.priority(p.job);
    t.clock.advance(REACT_BACKGROUND_GAP_MS);
    await flush();
    expect(t.log).toEqual(['a', 'start:p']);
    p.finish();
    await flush();
    expect(t.log).toEqual(['a', 'start:p', 'b']);
  });
});

describe('promote and idle', () => {
  it('promote tells the owner of the queued work that the chat moved to priority', () => {
    const promoted: number[] = [];
    const t = setup(promoted);
    t.queues.promote(7);
    expect(promoted).toEqual([7]);
  });

  it('idle settles when no priority job runs and no background job runs or waits', async () => {
    const t = setup();
    await t.queues.idle(); // nothing queued: already idle
    const a = held(t.log, 'a');
    void t.queues.priority(a.job);
    t.queues.background(async () => { t.log.push('bg'); });
    let idle = false;
    void t.queues.idle().then(() => { idle = true; });
    await flush();
    expect(idle).toBe(false);
    a.finish();
    await flush();
    expect(t.log).toEqual(['start:a', 'bg']);
    expect(idle).toBe(true);
  });

  it('priorityBusy is true only while a priority job runs (a background job or a pending gap does not count)', async () => {
    const t = setup();
    expect(t.queues.priorityBusy()).toBe(false);
    const p = held(t.log, 'p');
    void t.queues.priority(p.job);
    expect(t.queues.priorityBusy()).toBe(true);
    p.finish();
    await flush();
    expect(t.queues.priorityBusy()).toBe(false);
    const b = held(t.log, 'b');
    t.queues.background(b.job);
    await flush();
    expect(t.queues.priorityBusy()).toBe(false);
    b.finish();
    await flush();
    expect(t.queues.priorityBusy()).toBe(false);
  });
});
