import { describe, expect, it } from 'vitest';
import { createReactPuller, type ReactPullApi } from '../../../src/chat/application/react-pull';
import { createReactSyncSchedule } from '../../../src/chat/application/react-sync-schedule';
import { createReactQueues } from '../../../src/chat/application/react-queues';
import { noopObserver, type ReactObserver } from '../../../src/shared/observe/event';
import type { AppliedReact, PullReq, PullRes, PulledMsg } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The receiver's sync events: signal_recv, signal_skipped, pull_start/end, verify, converged. A SIGNAL's commit_ms and the
// rev it names are the join key; converge_ms is the paint time minus commit_ms (same host only).

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const WALL = 1_800_000_000_000;

function setup(held: Record<number, number> = { 901: 2, 905: 5 }, opts: { observe?: ReactObserver; reply?: (req: PullReq) => PulledMsg[]; next?: (req: PullReq) => number | undefined } = {}) {
  const clock = createFakeScheduler();
  const events: { event: string; [k: string]: unknown }[] = [];
  const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
  const revs = new Map(Object.entries(held).map(([k, v]) => [Number(k), v]));
  const calls: PullReq[] = [];
  const api: ReactPullApi = {
    async pull(req) {
      calls.push(req);
      const conv = req.chats[0]!.conv;
      return { status: 'OK', synced_at: '2026-12-02T08:00:00Z', chats: [{ conv, msgs: opts.reply ? opts.reply(req) : [], ...(opts.next?.(req) !== undefined && { next_after: opts.next!(req)! }) }] } satisfies PullRes;
    },
  };
  const applied: AppliedReact[][] = [];
  const puller = createReactPuller({
    api,
    store: {
      knownRevs: async (_c, ids) => ids.filter((id) => revs.has(id)).map((id) => ({ msg: id, rev: revs.get(id)! })),
      staleReacts: async () => [],
      markReactStale: async () => undefined,
      applyReactState: async (conv, msgs) => {
        const out: AppliedReact[] = [];
        for (const m of msgs) {
          if (m.rev <= (revs.get(m.msg) ?? Infinity)) continue;
          revs.set(m.msg, m.rev);
          out.push({ conv, serverId: m.msg, rev: m.rev, added: Object.keys(m.counts) });
        }
        return out;
      },
    },
    setTimer: clock.schedule,
    me: () => 'bob',
    now: () => WALL + clock.now(),
    applied: (a) => applied.push(a),
    observe: opts.observe ?? recorder,
  });
  return { clock, events, calls, puller, applied, revs };
}
type Seen = { event: string; [k: string]: unknown };
const find = (events: Seen[], name: string) => events.filter((e) => e.event === name);

describe('signals', () => {
  it('a SIGNAL for a rev already held: signal_recv, then signal_skipped rev_held, and no pull', async () => {
    const t = setup();
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [{ msg: 905, rev: 5, by: 'alice', commit_ms: WALL - 40 }] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_recv')).toEqual([{ event: 'react.signal_recv', conv_id: 1, msg_id: 905, rev: 5, commit_ms: WALL - 40 }]);
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 905, rev: 5, reason: 'rev_held' }]);
    expect(t.calls).toEqual([]);
    expect(find(t.events, 'react.pull_start')).toEqual([]);
  });

  it('a SIGNAL superseded by a newer one for the same message in the window is skipped as throttled', async () => {
    const t = setup({ 901: 2 }, { reply: () => [{ msg: 901, rev: 4, counts: { '👍': 2 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [{ msg: 901, rev: 3, by: 'alice', commit_ms: WALL - 90 }] }, 'bob');
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [{ msg: 901, rev: 4, by: 'alice', commit_ms: WALL - 60 }] }, 'bob');
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, reason: 'throttled' }]);
    t.clock.advance(300);
    await flush();
    expect(t.calls).toHaveLength(1);
  });
});

describe('signals that no pull will answer are skipped with a reason (the ledger exempts them)', () => {
  const signal = (rev: number, msg = 901) => ({ type: 'REACT_SIGNAL' as const, conv: 1, msgs: [{ msg, rev, by: 'alice', commit_ms: WALL - 10 }] });

  it('a SIGNAL for a chat that is not on screen: signal_recv, then signal_skipped chat_closed', async () => {
    const t = setup({ 901: 2 });
    t.puller.signal(signal(3), 'bob'); // no view: the chat is not open
    await flush();
    expect(find(t.events, 'react.signal_recv')).toHaveLength(1);
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, reason: 'chat_closed' }]);
    expect(t.calls).toEqual([]);
  });

  it('a SIGNAL for a message this device does not hold: signal_skipped not_held, and the held one is still pulled', async () => {
    const t = setup({ 901: 2 }, { reply: () => [{ msg: 901, rev: 4, counts: { '👍': 1 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [
      { msg: 901, rev: 4, by: 'alice', commit_ms: WALL - 10 },
      { msg: 777, rev: 1, by: 'alice', commit_ms: WALL - 10 },
    ] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 777, rev: 1, reason: 'not_held' }]);
    expect(find(t.events, 'react.converged')).toEqual([expect.objectContaining({ msg_id: 901, rev: 4 })]);
  });

  it('a chat that closes between the pages of one pull: what the later pages owed is skipped as chat_closed', async () => {
    // The answer is cut after 901 (next_after), so 902 waits for the second page; the chat closes before that call.
    const t = setup({ 901: 2, 902: 2 }, {
      reply: (req) => req.chats[0]!.msgs.filter((m) => m.msg <= 901).map((m) => ({ msg: m.msg, rev: m.rev + 1, counts: { '👍': 1 }, mine: [] })),
      next: () => 901,
    });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [
      { msg: 901, rev: 3, by: 'alice', commit_ms: WALL - 10 },
      { msg: 902, rev: 3, by: 'alice', commit_ms: WALL - 10 },
    ] }, 'bob');
    await flush();
    expect(t.calls).toHaveLength(1); // page one is done; page two waits for the spacing
    t.puller.view({ active: null, open: [], visible: {} });
    t.clock.advance(5_000);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 902, rev: 3, reason: 'chat_closed' }]);
    expect(find(t.events, 'react.converged').map((e) => e.msg_id)).toEqual([901]);
    expect(t.calls).toHaveLength(1);
  });

  it('a chat that closes before the pull of a collected SIGNAL starts: that SIGNAL is skipped as chat_closed', async () => {
    const t = setup({ 901: 2 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(signal(3), 'bob'); // collected for the next microtask's pull
    t.puller.view({ active: null, open: [], visible: {} });
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, reason: 'chat_closed' }]);
    expect(t.calls).toEqual([]);
  });
});

describe('every SIGNAL ends in exactly one of converged or signal_skipped', () => {
  /** The outcome events of one (msg, rev), as the ledger joins them. */
  const outcomes = (events: Seen[], msg: number, rev: number) =>
    events.filter((e) => (e.event === 'react.converged' || e.event === 'react.signal_skipped') && e.msg_id === msg && e.rev === rev);
  const sig = (msgs: { msg: number; rev: number; commit_ms?: number }[]) => ({ type: 'REACT_SIGNAL' as const, conv: 1, msgs: msgs.map((m) => ({ by: 'alice', ...m })) });
  /** Every signal_recv has one outcome. */
  const expectOneEach = (events: Seen[]) => {
    for (const r of find(events, 'react.signal_recv')) expect(outcomes(events, r.msg_id as number, r.rev as number), `msg ${r.msg_id} rev ${r.rev}`).toHaveLength(1);
  };

  it('a SIGNAL without commit_ms (a core or a fake CS that does not send it) is painted, and says so: signal_skipped no_commit_time', async () => {
    // The desktop KR5 W2 case: 200 held messages, a burst of SIGNALs that carry no commit time, answered by pulls.
    const ids = Array.from({ length: 200 }, (_, i) => 2 + i);
    const t = setup(Object.fromEntries(ids.map((id) => [id, 1])), {
      reply: (req) => req.chats[0]!.msgs.map((m) => ({ msg: m.msg, rev: 2, counts: { '👍': 1 }, mine: [] })),
    });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig(ids.map((msg) => ({ msg, rev: 2 }))), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_recv')).toHaveLength(200);
    expect(find(t.events, 'react.converged')).toEqual([]); // no commit time, no convergence sample
    expect(find(t.events, 'react.signal_skipped')).toHaveLength(200);
    expect(find(t.events, 'react.signal_skipped').every((e) => e.reason === 'no_commit_time')).toBe(true);
    expectOneEach(t.events);
  });

  it('a mix of SIGNALs with and without commit_ms: one outcome each', async () => {
    const t = setup({ 901: 1, 902: 1 }, { reply: (req) => req.chats[0]!.msgs.map((m) => ({ msg: m.msg, rev: 2, counts: { '👍': 1 }, mine: [] })) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig([{ msg: 901, rev: 2, commit_ms: WALL - 5 }, { msg: 902, rev: 2 }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.converged').map((e) => e.msg_id)).toEqual([901]);
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 902, rev: 2, reason: 'no_commit_time' })]);
    expectOneEach(t.events);
  });

  it('a SIGNAL for a rev the view pull finds held (nothing applied): signal_skipped rev_held', async () => {
    const t = setup({ 901: 5 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig([{ msg: 901, rev: 5, commit_ms: WALL }]), 'bob');
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } }); // 901 is on screen: asked whatever its rev
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.pull_start').length).toBeGreaterThan(0);
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 5, reason: 'rev_held' })]);
    expectOneEach(t.events);
  });

  it('an answer older than the SIGNAL: signal_skipped answer_older', async () => {
    const t = setup({ 901: 2 }, { reply: () => [{ msg: 901, rev: 3, counts: { '👍': 1 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig([{ msg: 901, rev: 4, commit_ms: WALL }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 4, reason: 'answer_older' })]);
    expectOneEach(t.events);
  });

  it('a chat the server answers FORBIDDEN: signal_skipped pull_forbidden', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    const puller = createReactPuller({
      api: { pull: async (req) => ({ status: 'OK', synced_at: '2026-12-02T08:00:00Z', chats: [{ conv: req.chats[0]!.conv, status: 'FORBIDDEN' }] }) },
      store: { knownRevs: async (_c, ids) => ids.map((id) => ({ msg: id, rev: 1 })), staleReacts: async () => [], markReactStale: async () => undefined, applyReactState: async () => [], allKnownReactRevs: undefined },
      setTimer: clock.schedule, me: () => 'bob', now: () => WALL + clock.now(), applied: () => undefined, observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    puller.signal(sig([{ msg: 901, rev: 2, commit_ms: WALL }]), 'bob');
    clock.advance(300);
    await flush();
    expect(find(events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 2, reason: 'pull_forbidden' })]);
    expectOneEach(events);
  });

  it('a pull that fails after its chat closed: signal_skipped chat_closed, once', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    let fail: (e: Error) => void = () => undefined;
    const puller = createReactPuller({
      api: { pull: () => new Promise((_, reject) => { fail = reject; }) },
      store: { knownRevs: async (_c, ids) => ids.map((id) => ({ msg: id, rev: 1 })), staleReacts: async () => [], markReactStale: async () => undefined, applyReactState: async () => [] },
      setTimer: clock.schedule, me: () => 'bob', now: () => WALL + clock.now(), applied: () => undefined, observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    puller.signal(sig([{ msg: 901, rev: 2, commit_ms: WALL }]), 'bob');
    clock.advance(300);
    await flush();
    puller.view({ active: null, open: [], visible: {} }); // the chat leaves while the call is out
    fail(new Error('offline'));
    await flush();
    expect(find(events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 2, reason: 'chat_closed' })]);
    expectOneEach(events);
  });

  it('a chat that closes before the pull starts: each SIGNAL, held or not, has one outcome', async () => {
    const t = setup({ 901: 1 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig([{ msg: 901, rev: 2, commit_ms: WALL }, { msg: 777, rev: 1, commit_ms: WALL }]), 'bob');
    t.puller.view({ active: null, open: [], visible: {} }); // closes before the microtask's pull starts
    await flush();
    t.clock.advance(300);
    await flush();
    expectOneEach(t.events);
  });
});

describe('pulls', () => {
  it('pull_start and pull_end bracket one call with what was asked and answered, and converged follows with paint minus commit_ms', async () => {
    const t = setup({ 901: 2 }, { reply: () => [{ msg: 901, rev: 3, counts: { '👍': 1 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [{ msg: 901, rev: 3, by: 'alice', commit_ms: WALL + 300 - 25 }] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.pull_start')).toEqual([{ event: 'react.pull_start', conv_id: 1, reason: 'signal', msgs_asked: 1 }]);
    const end = find(t.events, 'react.pull_end')[0]!;
    expect(end).toMatchObject({ conv_id: 1, reason: 'signal', msgs_asked: 1, msgs_answered: 1, status: 'ok' });
    expect(end.bytes as number).toBeGreaterThan(0);
    expect(typeof end.ms).toBe('number');
    expect(find(t.events, 'react.converged')).toEqual([{ event: 'react.converged', conv_id: 1, msg_id: 901, rev: 3, converge_ms: 25, same_host: true }]);
  });

  it('a failed call ends with status error', async () => {
    const events: Seen[] = [];
    const clock = createFakeScheduler();
    const puller = createReactPuller({
      api: { pull: async () => { throw new Error('offline'); } },
      store: { knownRevs: async (_c, ids) => ids.map((id) => ({ msg: id, rev: 0 })), staleReacts: async () => [], markReactStale: async () => undefined, applyReactState: async () => [] },
      setTimer: clock.schedule, me: () => 'bob', now: () => WALL + clock.now(), applied: () => undefined, observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    expect(find(events, 'react.pull_end')[0]).toMatchObject({ status: 'error' });
  });

  it('a view pull verifies what is on screen: local rev, server rev, match', async () => {
    // 901 is behind on the server (answered at rev 7); 905 is current (not in the answer).
    const t = setup({ 901: 2, 905: 5 }, { reply: () => [{ msg: 901, rev: 7, counts: { '👍': 1 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901, 905] } });
    await flush();
    const verifies = find(t.events, 'react.verify');
    expect(verifies).toEqual([
      { event: 'react.verify', conv_id: 1, msg_id: 901, local_rev: 2, server_rev: 7, match: false },
      { event: 'react.verify', conv_id: 1, msg_id: 905, local_rev: 5, server_rev: 5, match: true },
    ]);
    expect(find(t.events, 'react.pull_start')[0]).toMatchObject({ reason: 'view' });
  });
});

describe('the scheduled sync', () => {
  it('brackets each call with pull_start / pull_end, reason scheduled_delta', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    const NOW = 1_800_000_000_000;
    const schedule = createReactSyncSchedule({
      store: {
        dueReactChats: async () => [{ conv: 3, lastReactSyncAt: NOW - 2 * 86_400_000 }],
        staleReacts: async () => [{ serverId: 10, rev: 1 }],
        applyReactState: async () => [],
      },
      queues: createReactQueues({ setTimer: clock.schedule }),
      api: { pull: async () => ({ status: 'OK', synced_at: '2026-12-02T08:00:00Z', chats: [{ conv: 3, msgs: [] }] }) },
      now: () => NOW + clock.now(), setTimer: clock.schedule, canRun: () => true, isOpen: () => false, applied: () => undefined,
      observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    let done = false;
    void schedule.runOnce().then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) { await flush(); clock.advance(1_000); }
    expect(find(events, 'react.pull_start')).toEqual([{ event: 'react.pull_start', reason: 'scheduled_delta', msgs_asked: 1 }]);
    expect(find(events, 'react.pull_end')[0]).toMatchObject({ reason: 'scheduled_delta', msgs_asked: 1, msgs_answered: 0, status: 'ok' });
  });
});

describe('observation off', () => {
  it('noopObserver emits nothing and the pull behaves the same', async () => {
    const t = setup({ 901: 2 }, { observe: noopObserver, reply: () => [{ msg: 901, rev: 3, counts: { '👍': 1 }, mine: [] }] });
    t.puller.view({ active: 1, open: [1], visible: {} });
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, msgs: [{ msg: 901, rev: 3, by: 'alice', commit_ms: WALL }] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(t.events).toEqual([]);
    expect(t.applied).toHaveLength(1);
  });
});
