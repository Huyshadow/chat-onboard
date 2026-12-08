import { describe, expect, it } from 'vitest';
import { createReactQueues } from '../../../src/chat/application/reactions/react-queues';
import {
  createReactSyncSchedule, REACT_SYNC_CHATS, REACT_SYNC_EVERY_MS, REACT_SYNC_FIRST_MS,
} from '../../../src/chat/application/reactions/react-sync-schedule';
import type { ReactPuller } from '../../../src/chat/application/reactions/react-pull';
import type { AppliedReact } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// Spec §6: the scheduled sync. 30 s after start, then every 10 min, it picks the chats not synced for 24 h (never synced first,
// oldest first) and catches each one up on the background queue: with the react log that is the same thing for every chat (the log
// from its cursor, paged), so there is no delta or snapshot. At most 20 chats a run.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-02T12:00:00Z');

interface Chat { conv: number; last: number | null }
type CatchUp = ReactPuller['catchUp'];
type CatchUpOpts = Parameters<CatchUp>[1];

/** The device's store: `chats` is conv_state; due = null first, then the oldest, only those last synced over 24 h ago. */
function fakeStore(chats: Chat[], sorted = true) {
  let dueCalls = 0;
  return {
    chats,
    dueCalls: () => dueCalls,
    async dueReactChats(now: number, limit: number) {
      dueCalls += 1;
      const due = chats.filter((c) => c.last === null || c.last < now - DAY);
      if (sorted) due.sort((a, b) => Number(a.last !== null) - Number(b.last !== null) || (a.last ?? 0) - (b.last ?? 0) || a.conv - b.conv);
      return due.slice(0, limit).map((c) => ({ conv: c.conv, lastReactSyncAt: c.last }));
    },
  };
}

/** The receiver's catch-up: records each call, and answers `ok` unless a test says otherwise. */
function fakeCatchUp() {
  const calls: { conv: number; reason: string; stamp: boolean }[] = [];
  let failing = false;
  let status = new Map<number, 'forbidden' | 'aborted'>();
  const applied = new Map<number, AppliedReact[]>();
  const catchUp: CatchUp = async (conv, opts: CatchUpOpts) => {
    calls.push({ conv, reason: opts.reason, stamp: opts.stamp });
    if (failing) {
      failing = false;
      throw new Error('offline');
    }
    const a = applied.get(conv);
    if (a) opts.onApplied?.(a);
    return { status: status.get(conv) ?? 'ok', cursor: 0, seen: new Map() };
  };
  return {
    calls, catchUp,
    failNext: () => { failing = true; },
    answerWith: (conv: number, s: 'forbidden' | 'aborted') => { status.set(conv, s); },
    clear: () => { status = new Map(); },
    apply: (conv: number, a: AppliedReact[]) => applied.set(conv, a),
  };
}

function setup(chats: Chat[], opts: { open?: number[]; sorted?: boolean } = {}) {
  const clock = createFakeScheduler();
  const store = fakeStore(chats, opts.sorted);
  const net = fakeCatchUp();
  const queues = createReactQueues({ setTimer: clock.schedule });
  const applied: AppliedReact[][] = [];
  const failed: { err: unknown; conv?: number }[] = [];
  let canRun = true;
  const open = new Set<number>(opts.open ?? []);
  const schedule = createReactSyncSchedule({
    store, queues, catchUp: net.catchUp, now: () => NOW + clock.now(), setTimer: clock.schedule,
    canRun: () => canRun, isOpen: (conv) => open.has(conv),
    applied: (a) => applied.push(a), failed: (err, conv) => failed.push({ err, ...(conv !== undefined && { conv }) }),
  });
  /** One run to its end: the queue's 1 s gaps pass on the fake clock. */
  const runOnce = async () => {
    let done = false;
    void schedule.runOnce().then(() => { done = true; });
    for (let i = 0; i < 40 && !done; i++) {
      await flush();
      clock.advance(1_000);
    }
    await flush();
    expect(done).toBe(true);
  };
  return { clock, store, net, queues, schedule, applied, failed, runOnce, open, setCanRun: (v: boolean) => { canRun = v; } };
}

const many = (n: number, last: (i: number) => number | null): Chat[] => Array.from({ length: n }, (_, i) => ({ conv: i + 1, last: last(i) }));

describe('when it runs', () => {
  it('first run 30 s after start, then every 10 min', async () => {
    const t = setup(many(1, () => NOW - 2 * DAY));
    t.schedule.start();
    t.clock.advance(REACT_SYNC_FIRST_MS - 1);
    await flush();
    expect(t.store.dueCalls()).toBe(0);
    t.clock.advance(1);
    await flush();
    expect(t.store.dueCalls()).toBe(1);
    t.clock.advance(REACT_SYNC_EVERY_MS - 1);
    await flush();
    expect(t.store.dueCalls()).toBe(1);
    t.clock.advance(1);
    await flush();
    expect(t.store.dueCalls()).toBe(2);
    t.clock.advance(REACT_SYNC_EVERY_MS);
    await flush();
    expect(t.store.dueCalls()).toBe(3);
  });

  it('stop cancels the next run', async () => {
    const t = setup(many(1, () => NOW - 2 * DAY));
    t.schedule.start();
    t.schedule.stop();
    t.clock.advance(REACT_SYNC_FIRST_MS + REACT_SYNC_EVERY_MS);
    await flush();
    expect(t.store.dueCalls()).toBe(0);
  });

  it('skips the run when canRun() is false (background, low power, metered, priority busy)', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    t.setCanRun(false);
    await t.runOnce();
    expect(t.store.dueCalls()).toBe(0);
    expect(t.net.calls).toEqual([]);
    t.setCanRun(true);
    await t.runOnce();
    expect(t.net.calls).toHaveLength(3);
  });

  it('a run that comes due while another is running does not start a second one', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    const a = t.schedule.runOnce();
    const b = t.schedule.runOnce();
    for (let i = 0; i < 20; i++) { await flush(); t.clock.advance(1_000); }
    await Promise.all([a, b]);
    expect(t.store.dueCalls()).toBe(1);
  });

  it('a catch-up waits behind a priority pull on the shared queues', async () => {
    const t = setup(many(1, () => NOW - 2 * DAY));
    let release!: () => void;
    void t.queues.priority(() => new Promise<void>((resolve) => { release = resolve; }));
    void t.schedule.runOnce();
    await flush();
    t.clock.advance(60_000);
    await flush();
    expect(t.net.calls).toEqual([]);
    release();
    await flush();
    expect(t.net.calls).toHaveLength(1);
  });
});

describe('which chats', () => {
  it('picks the chats not synced for 24 h, at most 20 a run, in the order the store gives (never synced first, oldest first)', async () => {
    const t = setup([
      { conv: 99, last: NOW - HOUR }, // synced an hour ago: not due
      ...many(70, (i) => NOW - 2 * DAY + i * 1000).map((c, i) => ({ conv: 100 + i, last: c.last })),
    ]);
    await t.runOnce();
    expect(t.net.calls.map((c) => c.conv)).toEqual(Array.from({ length: REACT_SYNC_CHATS }, (_, i) => 100 + i));
    expect(t.net.calls.every((c) => c.reason === 'scheduled' && c.stamp)).toBe(true);
  });

  it('chats past the 2 d hard limit go first', async () => {
    // The store hands the 3 d old chat last; the schedule puts it first.
    const t = setup([...many(24, () => NOW - 30 * HOUR), { conv: 50, last: NOW - 3 * DAY }], { sorted: false });
    await t.runOnce();
    expect(t.net.calls[0]!.conv).toBe(50);
    expect(t.net.calls).toHaveLength(REACT_SYNC_CHATS);
  });

  it('a chat that is open is left to the priority pull', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY), { open: [2] });
    await t.runOnce();
    expect(t.net.calls.map((c) => c.conv)).toEqual([1, 3]);
  });

  it('a chat that was opened while its turn waited is left out, and the run goes on with the next', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    let release!: () => void;
    void t.queues.priority(() => new Promise<void>((resolve) => { release = resolve; }));
    void t.schedule.runOnce();
    await flush();
    t.open.add(1);
    release();
    for (let i = 0; i < 20; i++) { await flush(); t.clock.advance(1_000); }
    expect(t.net.calls.map((c) => c.conv)).toEqual([2, 3]);
  });
});

describe('what a catch-up does', () => {
  it('what it applied is reported to the Page, without animation (a scheduled sync never plays)', async () => {
    const t = setup(many(2, () => NOW - 2 * DAY));
    t.net.apply(1, [{ conv: 1, serverId: 5, rev: 9, added: ['👍'] }]);
    await t.runOnce();
    expect(t.applied).toEqual([[{ conv: 1, serverId: 5, rev: 9, added: [] }]]);
  });

  it('FORBIDDEN (I left the chat): that chat is not asked again', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    t.net.answerWith(2, 'forbidden');
    await t.runOnce();
    t.net.calls.length = 0;
    await t.runOnce();
    expect(t.net.calls.map((c) => c.conv)).toEqual([1, 3]);
  });

  it('a failed catch-up is reported with its chat and ends the run; the next run asks for the same chats again', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    t.net.failNext();
    await t.runOnce();
    expect(t.failed).toHaveLength(1);
    expect(t.failed[0]!.conv).toBe(1);
    expect(t.net.calls.map((c) => c.conv)).toEqual([1]);
    t.net.calls.length = 0;
    await t.runOnce();
    expect(t.net.calls.map((c) => c.conv)).toEqual([1, 2, 3]);
  });

  it('a catch-up the gate stopped (the app went to the background) ends the run when it cannot go on', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    t.net.answerWith(1, 'aborted');
    t.setCanRun(false);
    await t.runOnce();
    expect(t.net.calls).toEqual([]);
  });

  it('stop() ends a run between its chats', async () => {
    const t = setup(many(4, () => NOW - 2 * DAY));
    const run = t.schedule.runOnce();
    await flush();
    t.schedule.stop();
    for (let i = 0; i < 20; i++) { await flush(); t.clock.advance(1_000); }
    await run;
    expect(t.net.calls.length).toBeLessThan(4);
  });

  it('canRun() turning false between two chats ends the run', async () => {
    const t = setup(many(4, () => NOW - 2 * DAY));
    const run = t.schedule.runOnce();
    await flush();
    t.setCanRun(false);
    for (let i = 0; i < 20; i++) { await flush(); t.clock.advance(1_000); }
    await run;
    expect(t.net.calls.length).toBeLessThan(4);
  });
});
