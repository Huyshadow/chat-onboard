import { describe, expect, it } from 'vitest';
import { createReactPuller, REACT_DIVERGE_MS, type ReactLogPort, type ReactPullDeps } from '../../../src/chat/application/reactions/react-pull';
import { createReactSyncSchedule } from '../../../src/chat/application/reactions/react-sync-schedule';
import { createReactQueues } from '../../../src/chat/application/reactions/react-queues';
import { foldLogRows, type MsgReactRows } from '../../../src/shared/domain/react-state';
import { noopObserver, type ReactObserver } from '../../../src/shared/observe/event';
import type { AppliedReact, LogPage, LogRow } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The receiver's sync events (protocol v11): signal_recv, signal_skipped, pull_start/end (with since, rows, last_seq), verify, converged,
// resync_required, restore, clear_mismatch. A SIGNAL's commit_ms and the seq it names are the join key (`rev` carries the same seq, the
// name the OKR ledger joins on); converge_ms is the paint time minus commit_ms (same host only).

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const WALL = 1_800_000_000_000;

const row = (seq: number, msg: number, user = 'alice', key = '👍', op: 'add' | 'clear' = 'add', amount = 1): LogRow =>
  ({ seq, msg, user, key, op, amount, at: '2026-12-03T10:00:00Z' });

interface Opts {
  observe?: ReactObserver;
  /** The pages the server answers, by call (default: nothing new). */
  serve?: (conv: number, since: number, call: number) => LogPage | Error;
  /** Extra receiver deps (queueDepth). */
  deps?: Partial<ReactPullDeps>;
  /** The store takes this long (fake ms) to apply a page. */
  storeMs?: number;
  /** A store that does not take the page: what a divergence looks like (the rows are not applied, the rev stays). */
  keep?: boolean;
}

function setup(held: Record<number, number> = { 901: 2, 905: 5 }, opts: Opts = {}) {
  const clock = createFakeScheduler();
  const events: { event: string; [k: string]: unknown }[] = [];
  const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
  const state = new Map<number, { rev: number; rows: MsgReactRows }>(Object.entries(held).map(([k, v]) => [Number(k), { rev: v, rows: [] }]));
  const cursor = new Map<number, number>();
  const calls: { conv: number; since: number }[] = [];
  const resyncs: number[] = [];
  const api: ReactLogPort = {
    async log(conv, since) {
      calls.push({ conv, since });
      const out = opts.serve?.(conv, since, calls.length) ?? { status: 'OK', rows: [], lastSeq: since, logStartSeq: 1, more: false } as LogPage;
      if (out instanceof Error) throw out;
      return out;
    },
  };
  const applied: AppliedReact[][] = [];
  const puller = createReactPuller({
    api,
    store: {
      reactLastSeq: async (c) => cursor.get(c) ?? 0,
      knownRevs: async (_c, ids) => ids.filter((id) => state.has(id)).map((id) => ({ msg: id, rev: state.get(id)!.rev })),
      markReactStale: async () => undefined,
      markReactResync: async (c, start) => { resyncs.push(start); cursor.set(c, Math.max(0, start - 1)); },
      reactStates: async () => [],
      applyReactLog: async (conv, rows, lastSeq, o) => {
        const out: AppliedReact[] = [];
        if (opts.storeMs) clock.advance(opts.storeMs);
        if (opts.keep) return out;
        for (const id of new Set(rows.map((r) => r.msg))) {
          const m = state.get(id);
          if (!m) continue;
          const fold = foldLogRows(m.rows, m.rev, rows.filter((r) => r.msg === id), 'bob');
          if (fold.rev <= m.rev) continue;
          m.rows = fold.rows;
          m.rev = fold.rev;
          out.push({ conv, serverId: id, rev: fold.rev, added: o?.play ? fold.up : [], ...(fold.mismatches > 0 && { mismatch: fold.mismatches }) });
        }
        cursor.set(conv, Math.max(cursor.get(conv) ?? 0, lastSeq));
        return out;
      },
    },
    setTimer: clock.schedule,
    me: () => 'bob',
    now: () => WALL + clock.now(),
    applied: (a) => applied.push(a),
    observe: opts.observe ?? recorder,
    ...opts.deps,
  });
  return { clock, events, calls, puller, applied, state, cursor, resyncs };
}
type Seen = { event: string; [k: string]: unknown };
const find = (events: Seen[], name: string) => events.filter((e) => e.event === name);
const ok = (rows: LogRow[], more = false, lastSeq = rows.at(-1)?.seq ?? 0): LogPage => ({ status: 'OK', rows, lastSeq, logStartSeq: 1, more });

describe('signals', () => {
  it('a SIGNAL for a message that is on screen: signal_recv with the seq under both names, then a pull and converged', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since === 0 ? ok([]) : ok([row(3, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice', commit_ms: WALL + 200 - 40 }] }, 'bob');
    t.clock.advance(200);
    await flush();
    expect(find(t.events, 'react.signal_recv')).toEqual([{ event: 'react.signal_recv', conv_id: 1, msg_id: 901, rev: 3, seq: 3, commit_ms: WALL + 200 - 40, by: 'alice' }]);
    expect(find(t.events, 'react.converged')).toEqual([{ event: 'react.converged', conv_id: 1, msg_id: 901, rev: 3, seq: 3, converge_ms: 40, same_host: true }]);
  });

  it('a SIGNAL superseded by a newer one for the same message in the window is skipped as throttled', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since < 2 ? ok([]) : ok([row(3, 901), row(4, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice', commit_ms: WALL - 90 }] }, 'bob');
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 4, msgs: [{ msg: 901, by: 'alice', commit_ms: WALL - 60 }] }, 'bob');
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, seq: 3, reason: 'throttled' }]);
    t.clock.advance(300);
    await flush();
    expect(t.calls.filter((c) => c.since === 2)).toHaveLength(1);
  });
});

describe('signals that no pull will answer are skipped with a reason (the ledger exempts them)', () => {
  const signal = (seq: number, msg = 901) => ({ type: 'REACT_SIGNAL' as const, conv: 1, seq, msgs: [{ msg, by: 'alice', commit_ms: WALL - 10 }] });

  it('a SIGNAL for a chat that is not on screen: signal_recv, then signal_skipped chat_closed, and one background catch-up of the chat', async () => {
    const t = setup({ 901: 2 });
    t.puller.signal(signal(3), 'bob'); // no view: the chat is not open
    await flush();
    expect(find(t.events, 'react.signal_recv')).toHaveLength(1);
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, seq: 3, reason: 'chat_closed' }]);
    // No paint is owed, but the chat's log is caught up on the background queue (the list's reaction line comes from its rows).
    expect(t.calls).toEqual([{ conv: 1, since: 0 }]);
  });

  it('a SIGNAL for a message this device does not hold: signal_skipped not_held, and the held one still converges', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since === 0 ? ok([]) : ok([row(4, 901), row(5, 777)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 3);
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 5, msgs: [
      { msg: 901, by: 'alice', commit_ms: WALL - 10 },
      { msg: 777, by: 'alice', commit_ms: WALL - 10 },
    ] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 777, rev: 5, seq: 5, reason: 'not_held' }]);
    expect(find(t.events, 'react.converged')).toEqual([expect.objectContaining({ msg_id: 901, rev: 5, seq: 5 })]);
  });

  it('a chat that closes between the pages of one pull: what the later pages owed is skipped as chat_closed', async () => {
    // The first page names 901 and says `more`; 902 waits for the second page, and the chat closes before that call.
    const t = setup({ 901: 2, 902: 2 }, { serve: (_c, since) => (since === 0 ? ok([]) : since === 2 ? ok([row(3, 901)], true, 4) : ok([row(4, 902)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 4, msgs: [
      { msg: 901, by: 'alice', commit_ms: WALL - 10 },
      { msg: 902, by: 'alice', commit_ms: WALL - 10 },
    ] }, 'bob');
    t.clock.advance(100);
    await flush();
    expect(t.calls.filter((c) => c.since === 2)).toHaveLength(1); // page one is done; page two waits for the spacing
    t.puller.view({ active: null, open: [], visible: {} });
    t.clock.advance(5_000);
    await flush();
    expect(find(t.events, 'react.signal_skipped').map((e) => [e.msg_id, e.reason])).toEqual([[901, 'chat_closed'], [902, 'chat_closed']]);
    expect(t.calls.filter((c) => c.since === 3)).toEqual([]);
  });

  it('a chat that closes before the pull of a collected SIGNAL starts: that SIGNAL is skipped as chat_closed', async () => {
    const t = setup({ 901: 2 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.calls.length = 0;
    t.puller.signal(signal(3), 'bob'); // collected for the next microtask's pull
    t.puller.view({ active: null, open: [], visible: {} });
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([{ event: 'react.signal_skipped', conv_id: 1, msg_id: 901, rev: 3, seq: 3, reason: 'chat_closed' }]);
    expect(t.calls).toEqual([]);
  });
});

describe('every SIGNAL ends in exactly one of converged or signal_skipped', () => {
  /** The outcome events of one (msg, seq), as the ledger joins them. */
  const outcomes = (events: Seen[], msg: number, rev: number) =>
    events.filter((e) => (e.event === 'react.converged' || e.event === 'react.signal_skipped') && e.msg_id === msg && e.rev === rev);
  // One frame of these messages: its seq is the highest of theirs (the wire has one seq per frame).
  const sig = (msgs: { msg: number; seq: number; commit_ms?: number }[]) => ({
    type: 'REACT_SIGNAL' as const, conv: 1, seq: Math.max(...msgs.map((m) => m.seq)), msgs: msgs.map(({ seq: _seq, ...m }) => ({ by: 'alice', ...m })),
  });
  /** Every signal_recv has one outcome. */
  const expectOneEach = (events: Seen[]) => {
    for (const r of find(events, 'react.signal_recv')) expect(outcomes(events, r.msg_id as number, r.rev as number), `msg ${r.msg_id} seq ${r.rev}`).toHaveLength(1);
  };
  /** The log of `ids` after a cursor of 2: one row each, seq 3 and up. */
  const burst = (ids: number[]) => (_c: number, since: number): LogPage => (since < 2 ? ok([]) : ok(ids.map((id, i) => row(3 + i, id))));

  it('a SIGNAL without commit_ms (a core or a fake CS that does not send it) is painted, and says so: signal_skipped no_commit_time', async () => {
    // The desktop KR5 W2 case: 200 held messages, a burst of SIGNALs that carry no commit time, answered by one pull.
    const ids = Array.from({ length: 200 }, (_, i) => 2 + i);
    const t = setup(Object.fromEntries(ids.map((id) => [id, 1])), { serve: burst(ids) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal(sig(ids.map((msg, i) => ({ msg, seq: 3 + i }))), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_recv')).toHaveLength(200);
    expect(find(t.events, 'react.converged')).toEqual([]); // no commit time, no convergence sample
    expect(find(t.events, 'react.signal_skipped')).toHaveLength(200);
    expect(find(t.events, 'react.signal_skipped').every((e) => e.reason === 'no_commit_time')).toBe(true);
    expectOneEach(t.events);
  });

  it('a mix of SIGNALs with and without commit_ms: one outcome each', async () => {
    const t = setup({ 901: 1, 902: 1 }, { serve: burst([901, 902]) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal(sig([{ msg: 901, seq: 3, commit_ms: WALL - 5 }, { msg: 902, seq: 4 }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.converged').map((e) => e.msg_id)).toEqual([901]);
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 902, rev: 4, reason: 'no_commit_time' })]);
    expectOneEach(t.events);
  });

  it('a SIGNAL for a seq the log has nothing new for (this device already had it): signal_skipped rev_held', async () => {
    const t = setup({ 901: 5 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 5);
    t.puller.signal(sig([{ msg: 901, seq: 5, commit_ms: WALL }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 5, reason: 'rev_held' })]);
    expectOneEach(t.events);
  });

  it('an answer that does not reach the SIGNAL\'s seq: signal_skipped answer_older', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since < 2 ? ok([]) : ok([row(3, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal(sig([{ msg: 901, seq: 4, commit_ms: WALL }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 4, reason: 'answer_older' })]);
    expectOneEach(t.events);
  });

  it('a chat the server answers FORBIDDEN: signal_skipped pull_forbidden', async () => {
    const t = setup({ 901: 1 }, { serve: () => ({ status: 'FORBIDDEN' }) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal(sig([{ msg: 901, seq: 2, commit_ms: WALL }]), 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.signal_skipped')).toEqual([expect.objectContaining({ msg_id: 901, rev: 2, reason: 'pull_forbidden' })]);
    expectOneEach(t.events);
  });

  it('a pull that fails after its chat closed: signal_skipped chat_closed, once', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    let fail: (e: Error) => void = () => undefined;
    const puller = createReactPuller({
      api: { log: () => new Promise((_, reject) => { fail = reject; }) },
      store: {
        reactLastSeq: async () => 0, reactStates: async () => [], markReactResync: async () => undefined, applyReactLog: async () => [],
        knownRevs: async (_c, ids) => ids.map((id) => ({ msg: id, rev: 1 })), markReactStale: async () => undefined,
      },
      setTimer: clock.schedule, me: () => 'bob', now: () => WALL + clock.now(), applied: () => undefined, observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    fail(new Error('offline')); // the open pull fails: the retry is armed
    await flush();
    puller.signal(sig([{ msg: 901, seq: 2, commit_ms: WALL }]), 'bob');
    clock.advance(1_000);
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
    t.puller.signal(sig([{ msg: 901, seq: 2, commit_ms: WALL }, { msg: 777, seq: 3, commit_ms: WALL }]), 'bob');
    t.puller.view({ active: null, open: [], visible: {} }); // closes before the microtask's pull starts
    await flush();
    t.clock.advance(300);
    await flush();
    expectOneEach(t.events);
  });
});

describe('pulls', () => {
  it('pull_start and pull_end bracket one page with the cursor it asked from, the rows and last_seq it got, and converged follows with paint minus commit_ms', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since < 2 ? ok([]) : ok([row(3, 901)], false, 3)) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.events.length = 0;
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice', commit_ms: WALL + 300 - 25 }] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(find(t.events, 'react.pull_start')).toEqual([{ event: 'react.pull_start', conv_id: 1, reason: 'signal', msgs_asked: 1, since: 2 }]);
    const end = find(t.events, 'react.pull_end')[0]!;
    expect(end).toMatchObject({ conv_id: 1, reason: 'signal', msgs_asked: 1, msgs_answered: 1, since: 2, rows: 1, last_seq: 3, status: 'ok' });
    expect(end.bytes as number).toBeGreaterThan(0);
    expect(typeof end.ms).toBe('number');
    expect(find(t.events, 'react.converged')).toEqual([{ event: 'react.converged', conv_id: 1, msg_id: 901, rev: 3, seq: 3, converge_ms: 25, same_host: true }]);
  });

  it('every page of a long log is its own pull_start / pull_end pair, so a crowd shows as its pages', async () => {
    const t = setup({ 901: 0 }, { serve: (_c, since) => (since === 0 ? ok([row(1, 901), row(2, 901)], true, 4) : ok([row(3, 901), row(4, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.clock.advance(200);
    await flush();
    expect(find(t.events, 'react.pull_start').map((e) => e.since)).toEqual([0, 2]);
    expect(find(t.events, 'react.pull_end').map((e) => [e.rows, e.last_seq])).toEqual([[2, 4], [2, 4]]);
  });

  it('a failed call ends with status error', async () => {
    const t = setup({ 901: 0 }, { serve: () => new Error('offline') });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    expect(find(t.events, 'react.pull_end')[0]).toMatchObject({ status: 'error', rows: 0 });
  });

  it('a view pull verifies what is on screen: local rev, the newest seq the log says, match', async () => {
    // 901 is behind (the log has a row at seq 7 for it); 905 is current (no row for it).
    const t = setup({ 901: 2, 905: 5 }, { serve: () => ok([row(7, 901)]) });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901, 905] } });
    await flush();
    expect(find(t.events, 'react.verify')).toEqual([
      { event: 'react.verify', conv_id: 1, msg_id: 901, local_rev: 2, server_rev: 7, match: false },
      { event: 'react.verify', conv_id: 1, msg_id: 905, local_rev: 5, server_rev: 5, match: true },
    ]);
    expect(find(t.events, 'react.pull_start')[0]).toMatchObject({ reason: 'view' });
  });
});

describe('the log\'s own events', () => {
  it('RESYNC_REQUIRED: react.resync_required with what the server said, then react.restore with the seq the pull goes on from', async () => {
    const t = setup({ 901: 2 }, { serve: (_c, since) => (since === 0 ? { status: 'RESYNC_REQUIRED', since: 0, logStartSeq: 50, lastSeq: 80 } : ok([row(50, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.clock.advance(100);
    await flush();
    expect(find(t.events, 'react.resync_required')).toEqual([{ event: 'react.resync_required', conv_id: 1, since: 0, log_start_seq: 50, last_seq: 80 }]);
    expect(find(t.events, 'react.restore')).toEqual([{ event: 'react.restore', conv_id: 1, from_seq: 49 }]);
    expect(t.resyncs).toEqual([50]);
    expect(find(t.events, 'react.pull_start').map((e) => e.since)).toEqual([0, 49]);
    expect(find(t.events, 'react.pull_end')[0]).toMatchObject({ status: 'resync_required', rows: 0, last_seq: 80 });
  });

  it('a clear that asked for more than the rows held: react.clear_mismatch with how many were clamped', async () => {
    const t = setup({ 901: 0 }, { serve: () => ok([row(1, 901, 'carol'), row(2, 901, 'carol', '👍', 'clear', 3)]) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    expect(find(t.events, 'react.clear_mismatch')).toEqual([{ event: 'react.clear_mismatch', conv_id: 1, msg_id: 901, clamped: 1 }]);
  });
});

describe('signal_recv carries who and the server stages', () => {
  it('by and effect, and the frame\'s enqueued_ms / written_ms when the server sent them', async () => {
    const t = setup({ 901: 2 });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice', effect: 'big', commit_ms: WALL - 9 }], enqueued_ms: WALL - 8, written_ms: WALL - 7 }, 'bob');
    expect(find(t.events, 'react.signal_recv')).toEqual([
      { event: 'react.signal_recv', conv_id: 1, msg_id: 901, rev: 3, seq: 3, by: 'alice', effect: 'big', commit_ms: WALL - 9, enqueued_ms: WALL - 8, written_ms: WALL - 7 },
    ]);
  });

  it('a server that sends neither leaves them out (never null)', async () => {
    const t = setup({ 901: 2 });
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice' }] }, 'bob');
    const e = find(t.events, 'react.signal_recv')[0]!;
    expect(e).toMatchObject({ by: 'alice' });
    expect(Object.keys(e).filter((k) => ['enqueued_ms', 'written_ms'].includes(k) && e[k] !== undefined)).toEqual([]);
  });
});

describe('react.diverged', () => {
  const behind = { serve: () => ok([row(7, 901)]) };

  it('a mismatch the pull fixed (the store took the newer seq) is not a divergence', async () => {
    const t = setup({ 901: 2 }, behind);
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    t.clock.advance(REACT_DIVERGE_MS + 1);
    await flush();
    expect(find(t.events, 'react.verify')[0]).toMatchObject({ match: false });
    expect(find(t.events, 'react.diverged')).toEqual([]);
  });

  it('a mismatch still there at the deadline: react.diverged with the local rev and the server seq seen at the mismatch, once', async () => {
    const t = setup({ 901: 2 }, { ...behind, keep: true });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    t.clock.advance(REACT_DIVERGE_MS - 1);
    await flush();
    expect(find(t.events, 'react.diverged')).toEqual([]); // not before the deadline
    t.clock.advance(2);
    await flush();
    expect(find(t.events, 'react.diverged')).toEqual([{ event: 'react.diverged', conv_id: 1, msg_id: 901, local_rev: 2, server_rev: 7 }]);
    t.clock.advance(60_000);
    await flush();
    expect(find(t.events, 'react.diverged')).toHaveLength(1);
  });

  it('a device that moved past the server seq meanwhile is not diverged', async () => {
    const t = setup({ 901: 2 }, { ...behind, keep: true });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    t.state.get(901)!.rev = 9; // another pull (a newer SIGNAL) got there first
    t.clock.advance(REACT_DIVERGE_MS + 1);
    await flush();
    expect(find(t.events, 'react.diverged')).toEqual([]);
  });

  it('a match schedules no check at all', async () => {
    const t = setup({ 905: 5 }, { keep: true });
    t.puller.view({ active: 1, open: [1], visible: { 1: [905] } });
    await flush();
    t.clock.advance(REACT_DIVERGE_MS + 1);
    await flush();
    expect(find(t.events, 'react.verify')[0]).toMatchObject({ match: true });
    expect(find(t.events, 'react.diverged')).toEqual([]);
  });

  it('stop() cancels the pending checks', async () => {
    const t = setup({ 901: 2 }, { ...behind, keep: true });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    t.puller.stop();
    t.clock.advance(REACT_DIVERGE_MS + 1);
    await flush();
    expect(find(t.events, 'react.diverged')).toEqual([]);
  });
});

describe('error events from the pull', () => {
  it('a failed call: error {type, component, retryable, stack_hash, conv_id}, never the message', async () => {
    const boom = new Error('token secret-abc is bad');
    const t = setup({ 901: 2 }, { serve: () => boom });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    const errors = find(t.events, 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: 'pull_failed', component: 'react-pull', retryable: true, conv_id: 1 });
    expect(errors[0]!.stack_hash).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(errors)).not.toContain('secret-abc');
  });
});

describe('error events from the scheduled sync', () => {
  it('a failed scheduled catch-up: error {type: sync_failed, component: react-sync}', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    const NOW = 1_800_000_000_000;
    const schedule = createReactSyncSchedule({
      store: { dueReactChats: async () => [{ conv: 3, lastReactSyncAt: NOW - 2 * 86_400_000 }] },
      queues: createReactQueues({ setTimer: clock.schedule }),
      catchUp: async () => { throw new Error('private body'); },
      now: () => NOW + clock.now(), setTimer: clock.schedule, canRun: () => true, isOpen: () => false, applied: () => undefined,
      observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    let done = false;
    void schedule.runOnce().then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) { await flush(); clock.advance(1_000); }
    const errors = find(events, 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ conv_id: 3, type: 'sync_failed', component: 'react-sync', retryable: true });
    expect(JSON.stringify(errors)).not.toContain('private body');
  });
});

describe('apply.batch', () => {
  it('one event per applied page: how many messages, how long the store took, how deep its queue was', async () => {
    const t = setup({ 901: 2, 902: 2 }, {
      storeMs: 12,
      serve: () => ok([row(3, 901), row(4, 902)]),
      deps: { queueDepth: () => 4 },
    });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901, 902] } });
    await flush();
    expect(find(t.events, 'apply.batch')).toEqual([{ event: 'apply.batch', conv_id: 1, n_msgs: 2, store_ms: 12, queue_depth: 4 }]);
  });

  it('queue_depth is 0 when the store has no queue to report', async () => {
    const t = setup({ 901: 2 }, { serve: () => ok([row(3, 901)]) });
    t.puller.view({ active: 1, open: [1], visible: { 1: [901] } });
    await flush();
    expect(find(t.events, 'apply.batch')[0]).toMatchObject({ n_msgs: 1, queue_depth: 0 });
  });
});

describe('the scheduled sync', () => {
  it('brackets each catch-up with pull_start / pull_end, reason scheduled', async () => {
    const clock = createFakeScheduler();
    const events: Seen[] = [];
    const NOW = 1_800_000_000_000;
    const puller = createReactPuller({
      api: { log: async () => ok([], false, 7) },
      store: {
        reactLastSeq: async () => 7, reactStates: async () => [], markReactResync: async () => undefined, applyReactLog: async () => [],
        knownRevs: async () => [], markReactStale: async () => undefined,
      },
      setTimer: clock.schedule, me: () => 'bob', now: () => NOW + clock.now(), applied: () => undefined, observe: { emit: (event, fields) => events.push({ event, ...fields }) },
    });
    const schedule = createReactSyncSchedule({
      store: { dueReactChats: async () => [{ conv: 3, lastReactSyncAt: NOW - 2 * 86_400_000 }] },
      queues: createReactQueues({ setTimer: clock.schedule }),
      catchUp: (conv, o) => puller.catchUp(conv, o),
      now: () => NOW + clock.now(), setTimer: clock.schedule, canRun: () => true, isOpen: () => false, applied: () => undefined,
    });
    let done = false;
    void schedule.runOnce().then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) { await flush(); clock.advance(1_000); }
    expect(find(events, 'react.pull_start')).toEqual([{ event: 'react.pull_start', conv_id: 3, reason: 'scheduled', msgs_asked: 0, since: 7 }]);
    expect(find(events, 'react.pull_end')[0]).toMatchObject({ conv_id: 3, reason: 'scheduled', since: 7, rows: 0, last_seq: 7, status: 'ok' });
  });
});

describe('observation off', () => {
  it('noopObserver emits nothing and the pull behaves the same', async () => {
    const t = setup({ 901: 2 }, { observe: noopObserver, serve: (_c, since) => (since < 2 ? ok([]) : ok([row(3, 901)])) });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 3, msgs: [{ msg: 901, by: 'alice', commit_ms: WALL }] }, 'bob');
    t.clock.advance(300);
    await flush();
    expect(t.events).toEqual([]);
    expect(t.applied).toHaveLength(1);
  });
});

// `signalAt`: when the SIGNAL reached this process, handed to `applied` as a third argument only while observing, so the page can say
// `ms_since_signal` on `react.effect_play` and `chat_list.update`.
describe('applied() names when the SIGNAL arrived (observing only)', () => {
  const signalOf = (seq: number, msg = 901, effect?: 'big') => ({ type: 'REACT_SIGNAL' as const, conv: 1, seq, msgs: [{ msg, by: 'alice', ...(effect && { effect }), commit_ms: WALL - 10 }] });

  it('an open chat: the third argument maps conv:msg to the SIGNAL recv time, with the big effect beside it', async () => {
    const seen: { signals: Map<string, number> | undefined; effects: Map<string, 'big'> }[] = [];
    const t = setup({ 901: 2 }, {
      serve: (_c, since) => (since === 0 ? ok([]) : ok([row(3, 901)])),
      deps: { applied: (_a, effects, signals) => seen.push({ signals, effects }) },
    });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.clock.advance(50);
    t.puller.signal(signalOf(3, 901, 'big'), 'bob');
    t.clock.advance(300);
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.effects.get('1:901')).toBe('big');
    expect(seen[0]!.signals).toEqual(new Map([['1:901', WALL + 50]]));
  });

  it('a closed chat: its one background catch-up carries the time of the first SIGNAL', async () => {
    const seen: (Map<string, number> | undefined)[] = [];
    const t = setup({ 901: 2 }, {
      serve: (_c, since) => (since === 0 ? ok([row(3, 901)]) : ok([])),
      deps: { applied: (_a, _e, signals) => seen.push(signals) },
    });
    t.clock.advance(20);
    t.puller.signal(signalOf(3), 'bob'); // no view: the chat is closed
    t.clock.advance(10);
    t.puller.signal(signalOf(3), 'bob'); // a second one folds into the same catch-up; the first is the one timed
    await flush();
    t.clock.advance(1000);
    await flush();
    expect(seen).toEqual([new Map([['1:901', WALL + 20]])]);
  });

  it('observing off: applied is called with its two arguments only, as before', async () => {
    const calls: unknown[][] = [];
    const t = setup({ 901: 2 }, {
      observe: noopObserver,
      serve: (_c, since) => (since === 0 ? ok([]) : ok([row(3, 901)])),
      deps: { applied: (...args: unknown[]) => { calls.push(args); } },
    });
    t.puller.view({ active: 1, open: [1], visible: {} });
    await flush();
    t.cursor.set(1, 2);
    t.puller.signal(signalOf(3), 'bob');
    t.clock.advance(300);
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
  });
});

