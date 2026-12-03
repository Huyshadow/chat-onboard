import { describe, expect, it } from 'vitest';
import type { ReactionApplyOptions, ReactionSyncCheckpoint } from '../../../src/chat/application/reaction-cache';
import { createReactQueues } from '../../../src/chat/application/react-queues';
import {
  createReactSyncSchedule, REACT_SYNC_EVERY_MS, REACT_SYNC_FIRST_MS,
} from '../../../src/chat/application/react-sync-schedule';
import type { AppliedReact, PullReq, PullRes, PulledChat, PulledMsg } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// Spec §6: the scheduled sync. 30 s after start, then every 10 min, it picks the chats not synced for 24 h (never synced first,
// oldest first) and asks for them on the background queue: a delta (since) when the last sync is at most 7 d old, a snapshot of the
// newest 200 messages otherwise. At most 3 calls a run. The server's `synced_at` (not the client's clock) is the chat's next since.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SERVER_TIME = '2026-12-02T08:00:00Z';
const NOW = Date.parse('2026-12-02T12:00:00Z');

interface Chat { conv: number; last: number | null; checkpoint?: ReactionSyncCheckpoint }

/** The device's store: `chats` is conv_state; due = null first, then the oldest, only those last synced over 24 h ago. */
function fakeStore(chats: Chat[], stale: Record<number, { serverId: number; rev: number }[]> = {}, sorted = true) {
  const applyOpts: { conv: number; msgs: number[]; syncedAt?: number; snapshot?: boolean; checked?: number[] }[] = [];
  let dueCalls = 0;
  let failApply = false;
  return {
    chats, applyOpts,
    dueCalls: () => dueCalls,
    failApplyNext: () => { failApply = true; },
    async dueReactChats(now: number, limit: number) {
      dueCalls += 1;
      const due = chats.filter((c) => c.last === null || c.last < now - DAY);
      if (sorted) due.sort((a, b) => Number(a.last !== null) - Number(b.last !== null) || (a.last ?? 0) - (b.last ?? 0) || a.conv - b.conv);
      return due.slice(0, limit).map((c) => ({ conv: c.conv, lastReactSyncAt: c.last, ...(c.checkpoint && { checkpoint: c.checkpoint }) }));
    },
    async staleReacts(conv: number) { return stale[conv] ?? []; },
    async applyReactState(conv: number, msgs: PulledMsg[], opts?: ReactionApplyOptions): Promise<AppliedReact[]> {
      if (failApply) {
        failApply = false;
        throw new Error('disk full');
      }
      applyOpts.push({ conv, msgs: msgs.map((m) => m.msg), ...(opts?.syncedAt !== undefined && { syncedAt: opts.syncedAt }), ...(opts?.snapshot && { snapshot: true }), ...(opts?.checked && { checked: opts.checked }) });
      const c = chats.find((item) => item.conv === conv);
      if (c && opts?.syncedAt !== undefined) c.last = opts.syncedAt;
      if (c && opts?.checkpoint === null) delete c.checkpoint;
      else if (c && opts?.checkpoint) c.checkpoint = opts.checkpoint;
      return msgs.map((m) => ({ conv, serverId: m.msg, rev: m.rev, added: [] }));
    },
  };
}

/** The server: answers each call at once with `answer` (default: every chat is current and has message 10 at rev 5). */
function fakeApi() {
  const calls: PullReq[] = [];
  let failures = 0;
  let failing: ((req: PullReq) => boolean) | null = null;
  const pages = new Map<number, PulledChat[]>();
  const status = new Map<number, 'LOG_EXPIRED' | 'FORBIDDEN'>();
  return {
    calls,
    failNext: () => { failures = 1; },
    failWhen: (pred: ((req: PullReq) => boolean) | null) => { failing = pred; },
    page: (conv: number, answers: PulledChat[]) => { pages.set(conv, answers); },
    answerWith: (conv: number, s: 'LOG_EXPIRED' | 'FORBIDDEN') => { status.set(conv, s); },
    clearAnswer: (conv: number) => { status.delete(conv); },
    api: {
      async pull(req: PullReq): Promise<PullRes> {
        calls.push(req);
        if (failures > 0 || failing?.(req)) {
          failures = 0;
          throw new Error('offline');
        }
        const chats = req.chats.map((c): PulledChat => {
          const page = pages.get(c.conv)?.shift();
          if (page) return page;
          const s = status.get(c.conv);
          // LOG_EXPIRED is the answer to a delta only: a snapshot needs no log.
          return s && !(s === 'LOG_EXPIRED' && req.mode === 'snapshot') ? { conv: c.conv, status: s } : { conv: c.conv, msgs: [{ msg: 10, rev: 5, counts: { '👍': 1 }, mine: [] }] };
        });
        return { status: 'OK', synced_at: SERVER_TIME, chats };
      },
    },
  };
}

function setup(chats: Chat[], opts: { stale?: Record<number, { serverId: number; rev: number }[]>; open?: number[]; sorted?: boolean } = {}) {
  const clock = createFakeScheduler();
  const store = fakeStore(chats, opts.stale, opts.sorted);
  const net = fakeApi();
  const queues = createReactQueues({ setTimer: clock.schedule });
  const applied: AppliedReact[][] = [];
  const failed: { err: unknown; conv?: number }[] = [];
  let canRun = true;
  const open = new Set<number>(opts.open ?? []);
  const schedule = createReactSyncSchedule({
    store, queues, api: net.api, now: () => NOW + clock.now(), setTimer: clock.schedule,
    canRun: () => canRun, isOpen: (conv) => open.has(conv),
    applied: (a) => applied.push(a), failed: (err, conv) => failed.push({ err, ...(conv !== undefined && { conv }) }),
  });
  /** One run to its end: the queue's 1 s gaps pass on the fake clock. */
  const runOnce = async () => {
    let done = false;
    void schedule.runOnce().then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) {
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
    expect(t.net.calls).toHaveLength(1);
  });

  it('a run that comes due while another is running does not start a second one', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    const a = t.schedule.runOnce();
    const b = t.schedule.runOnce();
    await flush();
    await Promise.all([a, b]);
    expect(t.store.dueCalls()).toBe(1);
  });

  it('a call waits behind a priority pull on the shared queues', async () => {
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

describe('which chats, how many calls', () => {
  it('picks the chats not synced for 24 h, 20 per call, at most 3 calls, in the order the store gives (never synced first, oldest first)', async () => {
    const t = setup([
      { conv: 99, last: NOW - HOUR }, // synced an hour ago: not due
      ...many(70, (i) => NOW - 2 * DAY + i * 1000).map((c, i) => ({ conv: 100 + i, last: c.last })),
    ]);
    await t.runOnce();
    expect(t.net.calls.map((c) => c.chats.length)).toEqual([20, 20, 20]);
    expect(t.net.calls.flatMap((c) => c.chats.map((x) => x.conv))).toEqual(Array.from({ length: 60 }, (_, i) => 100 + i));
    expect(t.net.calls.every((c) => c.queue === 'scheduled' && c.mode === undefined)).toBe(true);
  });

  it('chats past the 2 d hard limit go first', async () => {
    // The store hands the 3 d old chat last; the schedule puts it first.
    const t = setup([...many(24, () => NOW - 30 * HOUR), { conv: 50, last: NOW - 3 * DAY }], { sorted: false });
    await t.runOnce();
    expect(t.net.calls[0]!.chats[0]!.conv).toBe(50);
    expect(t.net.calls[0]!.chats).toHaveLength(20);
  });

  it('a chat that is open is left to the priority pull', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY), { open: [2] });
    await t.runOnce();
    expect(t.net.calls[0]!.chats.map((c) => c.conv)).toEqual([1, 3]);
  });

  it('a chat that was opened while its call waited is dropped from the call', async () => {
    const t = setup(many(3, () => NOW - 2 * DAY));
    let release!: () => void;
    void t.queues.priority(() => new Promise<void>((resolve) => { release = resolve; }));
    void t.schedule.runOnce();
    await flush();
    t.open.add(1);
    release();
    await flush();
    expect(t.net.calls[0]!.chats.map((c) => c.conv)).toEqual([2, 3]);
  });
});

describe('delta or snapshot', () => {
  it('last sync at most 7 d ago: a delta from that time (ISO), with the stale messages and their revs', async () => {
    const last = NOW - 3 * DAY;
    const t = setup([{ conv: 1, last }], { stale: { 1: [{ serverId: 10, rev: 3 }, { serverId: 11, rev: 0 }] } });
    await t.runOnce();
    expect(t.net.calls).toEqual([{
      queue: 'scheduled',
      chats: [{ conv: 1, since: new Date(last).toISOString(), msgs: [{ msg: 10, rev: 3 }, { msg: 11, rev: 0 }] }],
    }]);
    expect(t.store.applyOpts).toEqual([{ conv: 1, msgs: [10], syncedAt: Date.parse(SERVER_TIME), checked: [10, 11] }]);
  });

  it('more than 7 d ago, or never: a snapshot of the newest 200, two chats per call', async () => {
    const t = setup([
      { conv: 1, last: null }, { conv: 2, last: NOW - 8 * DAY }, { conv: 3, last: null }, { conv: 4, last: NOW - 30 * DAY }, { conv: 5, last: null },
    ]);
    await t.runOnce();
    expect(t.net.calls).toEqual([
      { queue: 'scheduled', mode: 'snapshot', chats: [{ conv: 1, max: 200, msgs: [] }, { conv: 3, max: 200, msgs: [] }] },
      { queue: 'scheduled', mode: 'snapshot', chats: [{ conv: 5, max: 200, msgs: [] }, { conv: 4, max: 200, msgs: [] }] },
      { queue: 'scheduled', mode: 'snapshot', chats: [{ conv: 2, max: 200, msgs: [] }] },
    ]);
    expect(t.store.applyOpts.every((a) => a.snapshot === true)).toBe(true);
  });

  it('deltas and snapshots of one run go in separate calls, the call of the first chat first', async () => {
    const t = setup([{ conv: 1, last: NOW - 3 * DAY }, { conv: 2, last: NOW - 9 * DAY }, { conv: 3, last: NOW - 2 * DAY }]);
    await t.runOnce();
    // Past 2 d first: 2 (snapshot), then 1 and 3 (delta).
    expect(t.net.calls.map((c) => [c.mode ?? 'delta', c.chats.map((x) => x.conv)])).toEqual([['snapshot', [2]], ['delta', [1, 3]]]);
  });

  it('apply sets last_react_sync_at to the server synced_at, not the client clock', async () => {
    const t = setup([{ conv: 1, last: NOW - 3 * DAY }, { conv: 2, last: null }]);
    await t.runOnce();
    expect(t.store.applyOpts.map((a) => a.syncedAt)).toEqual([Date.parse(SERVER_TIME), Date.parse(SERVER_TIME)]);
    expect(t.store.chats.map((c) => c.last)).toEqual([Date.parse(SERVER_TIME), Date.parse(SERVER_TIME)]);
    // Nothing is due any more: the next run asks for nothing.
    const calls = t.net.calls.length;
    await t.runOnce();
    expect(t.net.calls).toHaveLength(calls);
  });

  it('retries from the last applied cursor and advances the sync time at the final page', async () => {
    const chat: Chat = { conv: 1, last: NOW - 3 * DAY };
    const t = setup([chat]);
    t.net.page(1, [
      { conv: 1, msgs: [{ msg: 10, rev: 1, counts: {}, mine: [] }], next_after: 10 },
      { conv: 1, msgs: [{ msg: 11, rev: 1, counts: {}, mine: [] }], next_after: 11 },
    ]);
    t.net.failWhen((req) => req.chats[0]?.after === 11);
    await t.runOnce();
    expect(chat.last).toBe(NOW - 3 * DAY);
    expect(chat.checkpoint).toEqual({ after: 11, anchor: SERVER_TIME, kind: 'delta' });

    t.net.failWhen(null);
    t.net.page(1, [{ conv: 1, msgs: [{ msg: 12, rev: 1, counts: {}, mine: [] }] }]);
    await t.runOnce();
    expect(t.net.calls.at(-1)?.chats[0]).toMatchObject({ after: 11, anchor: SERVER_TIME });
    expect(t.store.applyOpts.map((a) => a.msgs)).toEqual([[10], [11], [12]]);
    expect(chat.last).toBe(Date.parse(SERVER_TIME));
    expect(chat.checkpoint).toBeUndefined();
  });

  it('what a call applied is reported once', async () => {
    const t = setup([{ conv: 1, last: NOW - 3 * DAY }, { conv: 2, last: NOW - 3 * DAY }]);
    await t.runOnce();
    expect(t.applied).toEqual([[{ conv: 1, serverId: 10, rev: 5, added: [] }, { conv: 2, serverId: 10, rev: 5, added: [] }]]);
  });
});

describe('LOG_EXPIRED, FORBIDDEN, failures', () => {
  it('LOG_EXPIRED keeps last_react_sync_at and snapshots that chat in the same run', async () => {
    const last = NOW - 3 * DAY;
    const t = setup([{ conv: 1, last }, { conv: 2, last }]);
    t.net.answerWith(1, 'LOG_EXPIRED');
    await t.runOnce();
    expect(t.net.calls.map((c) => [c.mode ?? 'delta', c.chats.map((x) => x.conv)])).toEqual([['delta', [1, 2]], ['snapshot', [1]]]);
    expect(t.net.calls[1]!.chats[0]).toEqual({ conv: 1, max: 200, msgs: [] });
    // Chat 1 was not applied by the delta (it only said LOG_EXPIRED); its snapshot is the one apply, with syncedAt.
    expect(t.store.applyOpts.map((a) => [a.conv, a.snapshot === true, a.syncedAt !== undefined])).toEqual([[2, false, true], [1, true, true]]);
  });

  it('a snapshot that did not happen is still owed: the next run snapshots first, without another delta', async () => {
    const last = NOW - 3 * DAY;
    const t = setup([{ conv: 1, last }]);
    // The delta answers LOG_EXPIRED, then the snapshot call fails.
    t.net.answerWith(1, 'LOG_EXPIRED');
    t.net.failWhen((req) => req.mode === 'snapshot');
    await t.runOnce();
    expect(t.store.chats[0]!.last).toBe(last);
    t.net.clearAnswer(1);
    t.net.failWhen(null);
    await t.runOnce();
    expect(t.net.calls.map((c) => c.mode ?? 'delta')).toEqual(['delta', 'snapshot', 'snapshot']);
    expect(t.store.chats[0]!.last).toBe(Date.parse(SERVER_TIME));
  });

  it('FORBIDDEN (I left the chat): nothing applied, and that chat is not asked again', async () => {
    const last = NOW - 3 * DAY;
    const t = setup([{ conv: 1, last }, { conv: 2, last }]);
    t.net.answerWith(1, 'FORBIDDEN');
    await t.runOnce();
    expect(t.store.applyOpts.map((a) => a.conv)).toEqual([2]);
    // Chat 1 is still due in the store, but this run does not ask again.
    t.store.chats[1]!.last = NOW - 3 * DAY;
    await t.runOnce();
    expect(t.net.calls[1]!.chats.map((c) => c.conv)).toEqual([2]);
  });

  it('a failed call is reported, changes nothing, and ends the run; the next run asks for the same chats again', async () => {
    const last = NOW - 3 * DAY;
    const t = setup(many(45, () => last));
    t.net.failNext();
    await t.runOnce();
    expect(t.failed).toHaveLength(1);
    expect(t.net.calls).toHaveLength(1);
    expect(t.store.applyOpts).toEqual([]);
    expect(t.store.chats.every((c) => c.last === last)).toBe(true);
    await t.runOnce();
    expect(t.net.calls[1]!.chats.map((c) => c.conv)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(t.store.chats.every((c) => c.last === Date.parse(SERVER_TIME))).toBe(true);
  });

  it('a chat whose answer cannot be stored is reported and stays due; the others of the call apply', async () => {
    const last = NOW - 3 * DAY;
    const t = setup([{ conv: 1, last }, { conv: 2, last }]);
    t.store.failApplyNext();
    await t.runOnce();
    expect(t.failed.map((f) => f.conv)).toEqual([1]);
    expect(t.store.chats.map((c) => c.last)).toEqual([last, Date.parse(SERVER_TIME)]);
  });

  it('stop() ends a run between its calls', async () => {
    const t = setup(many(45, () => NOW - 3 * DAY));
    void t.schedule.runOnce();
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.schedule.stop();
    t.clock.advance(5_000);
    await flush();
    expect(t.net.calls).toHaveLength(1);
  });

  it('canRun() turning false between two calls ends the run', async () => {
    const t = setup(many(45, () => NOW - 3 * DAY));
    void t.schedule.runOnce();
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.setCanRun(false);
    t.clock.advance(5_000);
    await flush();
    expect(t.net.calls).toHaveLength(1);
  });
});
