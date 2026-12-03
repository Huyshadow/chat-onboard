import { describe, expect, it } from 'vitest';
import { createReactPuller, type ReactPullApi } from '../../../src/chat/application/react-pull';
import type { AppliedReact, PullReq, PullRes, PulledMsg, ReactSignal } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The receiver (R0 to R6): a SIGNAL collects into a dirty set for a chat that is open, one debounced pull per chat; any other chat
// marks the messages stale. The store's rule `rev <= local skips` is the contract test of reaction-storage; here it is a fake.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

/** A device's store for the puller: the rev it holds per message and which ones are stale (1) or stale with a badge (2). */
function fakeStore(held: Record<number, Record<number, number>>) {
  const revs = new Map<number, Map<number, number>>(Object.entries(held).map(([c, m]) => [Number(c), new Map(Object.entries(m).map(([id, r]) => [Number(id), r]))]));
  const stale = new Map<number, Map<number, 1 | 2>>();
  const marks: { conv: number; items: { serverId: number; badge: boolean }[] }[] = [];
  const applyOpts: { conv: number; syncedAt?: number }[] = [];
  const chat = <T,>(m: Map<number, Map<number, T>>, conv: number) => { if (!m.has(conv)) m.set(conv, new Map()); return m.get(conv)!; };
  return {
    stale, marks, revs, applyOpts,
    async knownRevs(conv: number, ids: number[]) { return ids.filter((id) => chat(revs, conv).has(id)).map((id) => ({ msg: id, rev: chat(revs, conv).get(id)! })); },
    async staleReacts(conv: number) { return [...chat(stale, conv).keys()].map((serverId) => ({ serverId, rev: chat(revs, conv).get(serverId) ?? 0 })); },
    async markReactStale(conv: number, items: { serverId: number; badge: boolean }[]) {
      marks.push({ conv, items });
      for (const i of items) chat(stale, conv).set(i.serverId, i.badge ? 2 : (chat(stale, conv).get(i.serverId) ?? 1));
    },
    async applyReactState(conv: number, msgs: PulledMsg[], opts?: { checked?: number[]; syncedAt?: number }): Promise<AppliedReact[]> {
      applyOpts.push({ conv, ...(opts?.syncedAt !== undefined && { syncedAt: opts.syncedAt }) });
      const out: AppliedReact[] = [];
      for (const m of msgs) {
        const known = chat(revs, conv).get(m.msg);
        if (known === undefined || m.rev <= known) continue;
        chat(revs, conv).set(m.msg, m.rev);
        out.push({ conv, serverId: m.msg, rev: m.rev, added: Object.keys(m.counts) });
      }
      for (const id of [...msgs.map((m) => m.msg), ...(opts?.checked ?? [])]) chat(stale, conv).delete(id);
      return out;
    },
  };
}

/** An API whose answers the test holds: every call waits for `answer`. */
function fakeApi() {
  const calls: PullReq[] = [];
  const waiting: ((res: PullRes) => void)[] = [];
  let failing = false;
  const api: ReactPullApi = {
    pull(req) {
      calls.push(req);
      if (failing) {
        failing = false;
        return Promise.reject(new Error('offline'));
      }
      return new Promise<PullRes>((resolve) => waiting.push(resolve));
    },
  };
  const answer = (conv: number, msgs: { msg: number; rev: number; counts?: Record<string, number> }[]) => {
    const resolve = waiting.shift();
    if (!resolve) throw new Error('no pull is waiting');
    resolve({ status: 'OK', synced_at: '2026-12-02T08:00:00Z', chats: [{ conv, msgs: msgs.map((m) => ({ msg: m.msg, rev: m.rev, counts: m.counts ?? { '👍': 1 }, mine: [] })) }] });
  };
  return { api, calls, answer, inFlight: () => waiting.length, failNext: () => { failing = true; } };
}

function setup(held: Record<number, Record<number, number>> = { 1: { 901: 2, 905: 0, 910: 4 } }) {
  const clock = createFakeScheduler();
  const store = fakeStore(held);
  const net = fakeApi();
  const applied: { applied: AppliedReact[]; effects: Map<string, 'big'> }[] = [];
  const failed: unknown[] = [];
  const marked: number[] = [];
  const puller = createReactPuller({
    api: net.api, store, setTimer: clock.schedule, now: clock.now, me: () => 'bob',
    applied: (a, effects) => applied.push({ applied: a, effects }), failed: (_c, err) => failed.push(err), marked: (conv) => marked.push(conv),
  });
  const signal = (conv: number, msgs: ReactSignal['msgs']) => puller.signal({ type: 'REACT_SIGNAL', conv, msgs }, 'bob');
  const show = (open: number[], visible: Record<number, number[]> = {}, active: number | null = open[0] ?? null) => puller.view({ active, open, visible });
  return { clock, store, net, applied, failed, marked, puller, signal, show };
}

describe('a chat on screen', () => {
  it('pulls at once, with no wait: signals of the same tick go in the one pull, asking for each message once at the rev this device holds', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    expect(t.net.calls).toEqual([]); // nothing in view, nothing stale: nothing to ask
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    t.signal(1, [{ msg: 905, rev: 1, by: 'alice' }]);
    t.signal(1, [{ msg: 901, rev: 4, by: 'carol' }]);
    await flush(); // the clock never moves: an idle receiver does not wait for more work
    expect(t.clock.now()).toBe(0);
    expect(t.net.calls).toEqual([{ chats: [{ conv: 1, active: true, msgs: [{ msg: 901, rev: 2 }, { msg: 905, rev: 0 }] }] }]);
    t.net.answer(1, [{ msg: 901, rev: 4, counts: { '👍': 2 } }, { msg: 905, rev: 1 }]);
    await flush();
    expect(t.applied.map((a) => a.applied)).toEqual([[{ conv: 1, serverId: 901, rev: 4, added: ['👍'] }, { conv: 1, serverId: 905, rev: 1, added: ['👍'] }]]);
  });

  it('does not ask for a rev this device already holds (its own ACK, an earlier pull)', async () => {
    const t = setup();
    t.show([1]);
    t.signal(1, [{ msg: 901, rev: 2, by: 'alice' }, { msg: 910, rev: 3, by: 'alice' }]);
    await flush();
    expect(t.net.calls).toEqual([]);
  });

  it('one pull in flight per chat: the signals that come during it give exactly one more pull after it', async () => {
    const t = setup();
    t.show([1]);
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.signal(1, [{ msg: 905, rev: 1, by: 'alice' }]);
    await flush();
    t.signal(1, [{ msg: 910, rev: 5, by: 'alice' }]);
    t.signal(1, [{ msg: 910, rev: 5, by: 'alice' }]); // the same SIGNAL twice is one id at one rev
    await flush();
    expect(t.net.calls).toHaveLength(1); // still waiting for the first answer
    t.net.answer(1, [{ msg: 901, rev: 3 }]);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.clock.advance(99);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.clock.advance(1);
    await flush();
    expect(t.net.calls).toHaveLength(2);
    expect(t.net.calls[1]!.chats[0]!.msgs).toEqual([{ msg: 905, rev: 0 }, { msg: 910, rev: 4 }]);
    t.net.answer(1, [{ msg: 905, rev: 1 }, { msg: 910, rev: 5 }]);
    await flush();
    expect(t.net.calls).toHaveLength(2);
  });

  it('keeps the big effect with the dirty id and hands it to applied once that rev is applied (D4)', async () => {
    const t = setup();
    t.show([1]);
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice', effect: 'big' }, { msg: 905, rev: 1, by: 'alice' }]);
    t.signal(1, [{ msg: 905, rev: 2, by: 'carol', effect: 'big' }]);
    t.signal(1, [{ msg: 905, rev: 3, by: 'carol' }]); // the last SIGNAL of a message decides its effect
    await flush();
    t.net.answer(1, [{ msg: 901, rev: 3 }, { msg: 905, rev: 3 }]);
    await flush();
    expect([...t.applied[0]!.effects]).toEqual([['1:901', 'big']]);
  });

  it('a failed pull is not lost: the messages are stale, and the next view pulls them', async () => {
    const t = setup();
    t.show([1]);
    t.net.failNext();
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }, { msg: 905, rev: 1, by: 'alice' }]);
    await flush();
    expect(t.failed).toHaveLength(1);
    expect([...t.store.stale.get(1)!.keys()]).toEqual([901, 905]);
    t.show([1], { 1: [] }); // the view keeps its request queued through the retry backoff
    t.clock.advance(1_000);
    await flush();
    expect(t.net.calls).toHaveLength(2);
    expect(t.net.calls[1]!.chats[0]!.msgs).toEqual([{ msg: 901, rev: 2 }, { msg: 905, rev: 0 }]);
    t.net.answer(1, [{ msg: 901, rev: 3 }, { msg: 905, rev: 1 }]);
    await flush();
    t.clock.advance(60_000); // the answer ended the retry that the failure had set
    await flush();
    expect(t.net.calls).toHaveLength(2);
  });
});

describe('a pull that failed on a chat that is on screen retries by itself', () => {
  it('after 1 s, then 2, 4, 8, 16 and never more than 30 s, asking for the stale messages', async () => {
    const t = setup();
    t.show([1]);
    t.net.failNext();
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }, { msg: 905, rev: 1, by: 'alice' }]);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    let calls = 1;
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      t.net.failNext();
      t.clock.advance(wait - 1);
      await flush();
      expect(t.net.calls, `nothing before ${wait} ms`).toHaveLength(calls);
      t.clock.advance(1);
      await flush();
      calls += 1;
      expect(t.net.calls, `the retry at ${wait} ms`).toHaveLength(calls);
      expect(t.net.calls.at(-1)!.chats[0]!.msgs).toEqual([{ msg: 901, rev: 2 }, { msg: 905, rev: 0 }]);
    }
    expect(t.failed).toHaveLength(calls);
  });

  it('stops when a retry works, and the next failure starts again from 1 s', async () => {
    const t = setup();
    t.show([1]);
    t.net.failNext();
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    await flush();
    t.net.failNext();
    t.clock.advance(1_000);
    await flush();
    t.clock.advance(2_000); // the second retry is waiting for its answer
    await flush();
    expect(t.net.calls).toHaveLength(3);
    t.net.answer(1, [{ msg: 901, rev: 3 }]);
    await flush();
    t.clock.advance(60_000);
    await flush();
    expect(t.net.calls).toHaveLength(3);
    t.net.failNext();
    t.signal(1, [{ msg: 905, rev: 1, by: 'alice' }]);
    await flush();
    expect(t.net.calls).toHaveLength(4);
    t.clock.advance(1_000);
    await flush();
    expect(t.net.calls).toHaveLength(5);
  });

  it('closing the chat cancels the retry, and a chat that is not on screen is never retried', async () => {
    const t = setup();
    t.show([1]);
    t.net.failNext();
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    await flush();
    t.show([]);
    t.clock.advance(120_000);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    expect(t.clock.pending()).toBe(0);
  });
});

describe('a chat that is not on screen', () => {
  it('marks the messages stale and pulls nothing; the badge only for another member on a message this device holds', async () => {
    const t = setup({ 1: { 901: 2, 905: 0 }, 2: {} });
    t.show([2]);
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }, { msg: 905, rev: 1, by: 'bob' }, { msg: 999, rev: 1, by: 'alice' }]);
    t.clock.advance(1_000);
    await flush();
    expect(t.net.calls).toEqual([]);
    expect(t.store.marks).toEqual([{ conv: 1, items: [{ serverId: 901, badge: true }, { serverId: 905, badge: false }] }]); // 999 is not held
  });

  it('says which chat it marked, so the list reads its badge again; a mark that changed nothing says nothing', async () => {
    const t = setup();
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    await flush();
    expect(t.marked).toEqual([1]);
    t.signal(1, [{ msg: 901, rev: 2, by: 'alice' }]);
    await flush();
    expect(t.marked).toEqual([1]);
  });

  it('a message whose rev this device already holds is not marked', async () => {
    const t = setup();
    t.signal(1, [{ msg: 901, rev: 2, by: 'alice' }]);
    await flush();
    expect(t.store.marks).toEqual([]);
  });

  it('closing a chat mid-pull: its answer still applies, and signals that come after are stale, with no second pull', async () => {
    const t = setup();
    t.show([1]);
    t.signal(1, [{ msg: 901, rev: 3, by: 'alice' }]);
    await flush();
    expect(t.net.inFlight()).toBe(1);
    t.show([]);
    t.signal(1, [{ msg: 905, rev: 4, by: 'alice' }, { msg: 910, rev: 6, by: 'bob' }]);
    await flush();
    expect(t.store.stale.get(1)?.get(905)).toBe(2);
    t.net.answer(1, [{ msg: 901, rev: 3 }]);
    await flush();
    expect(t.applied.map((a) => a.applied.map((x) => x.serverId))).toEqual([[901]]);
    expect(t.store.stale.get(1)?.get(905)).toBe(2);
    expect(t.store.stale.get(1)?.get(910)).toBe(1);
    t.clock.advance(2_000);
    await flush();
    expect(t.net.calls).toHaveLength(1);
  });

  it('closing a chat in the tick of a signal turns what it collected into stale marks and pulls nothing', async () => {
    const t = setup();
    t.show([1]);
    t.signal(1, [{ msg: 905, rev: 1, by: 'alice' }]);
    t.show([]);
    await flush();
    t.clock.advance(1_000);
    await flush();
    expect(t.net.calls).toEqual([]);
    expect(t.store.stale.get(1)?.get(905)).toBe(2);
  });
});

describe('opening a chat and scrolling', () => {
  it('pulls the messages in view plus the stale ones of that chat, the active chat first', async () => {
    const t = setup({ 1: { 901: 2, 905: 0, 910: 4 }, 2: { 20: 1 } });
    await t.store.markReactStale(1, [{ serverId: 910, badge: true }]);
    t.show([2, 1], { 1: [901, 905], 2: [20] }, 1);
    await flush();
    expect(t.net.calls).toEqual([
      { queue: 'priority', chats: [{ conv: 1, active: true, msgs: [{ msg: 901, rev: 2 }, { msg: 905, rev: 0 }, { msg: 910, rev: 4 }] }] },
      { queue: 'priority', chats: [{ conv: 2, msgs: [{ msg: 20, rev: 1 }] }] },
    ]);
    t.net.answer(1, [{ msg: 910, rev: 5 }]);
    await flush();
    expect(t.store.stale.get(1)?.size).toBe(0);
  });

  it('a scroll pulls the range that came into view', async () => {
    const t = setup({ 1: { 901: 2, 905: 0, 910: 4, 920: 1 } });
    t.show([1], { 1: [901, 905] });
    await flush();
    t.net.answer(1, []);
    await flush();
    t.show([1], { 1: [910, 920] });
    await flush();
    t.clock.advance(100);
    await flush();
    expect(t.net.calls).toHaveLength(2);
    expect(t.net.calls[1]!.chats[0]!.msgs).toEqual([{ msg: 910, rev: 4 }, { msg: 920, rev: 1 }]);
  });

  it('a message this device does not hold is skipped without an error, and the rest applies', async () => {
    const t = setup();
    t.show([1], { 1: [901, 777] });
    await flush();
    expect(t.net.calls[0]!.chats[0]!.msgs).toEqual([{ msg: 901, rev: 2 }]); // 777 is not stored here
    t.net.answer(1, [{ msg: 901, rev: 5 }, { msg: 4242, rev: 1 }]);
    await flush();
    expect(t.applied.map((a) => a.applied.map((x) => x.serverId))).toEqual([[901]]);
    expect(t.failed).toEqual([]);
  });

  it('more than 200 messages in view go out as calls of at most 200', async () => {
    const held = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [i + 1, 0]));
    const t = setup({ 1: held });
    t.puller.view({ active: 1, open: [1], visible: { 1: Array.from({ length: 450 }, (_, i) => i + 1) } });
    await flush();
    // The Page names at most the newest 200 of a chat.
    expect(t.net.calls).toHaveLength(1);
    expect(t.net.calls[0]!.chats[0]!.msgs).toHaveLength(200);
    expect(t.net.calls[0]!.chats[0]!.msgs[0]).toEqual({ msg: 251, rev: 0 });
  });

  it('pullPriority repeats the last view and settles when it is done (reconnect, app start)', async () => {
    const t = setup();
    t.show([1], { 1: [905] });
    await flush();
    t.net.answer(1, [{ msg: 905, rev: 1 }]);
    await flush();
    let done = false;
    void t.puller.pullPriority().then(() => { done = true; });
    t.clock.advance(100);
    await flush();
    expect(t.net.calls).toHaveLength(2);
    expect(done).toBe(false);
    t.net.answer(1, [{ msg: 905, rev: 1 }]);
    await flush();
    expect(done).toBe(true);
  });
});

describe('reconnect and app start (the priority queue)', () => {
  it('pullPriority asks for the active chat first, with active: true, then the other open chats', async () => {
    const t = setup({ 1: { 901: 2, 905: 0 }, 2: { 20: 1 } });
    t.show([2, 1], { 1: [901], 2: [20] }, 1);
    await flush();
    t.net.answer(1, []);
    t.net.answer(2, []);
    await flush();
    t.net.calls.length = 0;
    void t.puller.pullPriority();
    t.clock.advance(100);
    await flush();
    expect(t.net.calls).toEqual([
      { queue: 'priority', chats: [{ conv: 1, active: true, msgs: [{ msg: 901, rev: 2 }] }] },
      { queue: 'priority', chats: [{ conv: 2, msgs: [{ msg: 20, rev: 1 }] }] },
    ]);
  });

  it('pullPriority settles when the pull failed too (the reconnect goes on to resend)', async () => {
    const t = setup();
    t.show([1], { 1: [905] });
    await flush();
    t.net.answer(1, []);
    await flush();
    t.net.failNext();
    let done = false;
    void t.puller.pullPriority().then(() => { done = true; });
    t.clock.advance(100);
    await flush();
    expect(done).toBe(true);
    expect(t.failed).toHaveLength(1);
    expect(t.store.stale.get(1)?.has(905)).toBe(true);
  });

  it('with no view yet there is nothing to pull and pullPriority settles at once', async () => {
    const t = setup();
    await t.puller.pullPriority();
    expect(t.net.calls).toEqual([]);
  });
});

describe('what the scheduled sync asks of the receiver', () => {
  it('says which chats are open, and shares the queues the pulls run on', async () => {
    const t = setup({ 1: { 901: 2 } });
    expect(t.puller.isOpen(1)).toBe(false);
    t.show([1], { 1: [901] });
    expect(t.puller.isOpen(1)).toBe(true);
    // A priority pull of an open chat is work on the same queues: the schedule sees it as busy.
    await flush();
    expect(t.puller.queues.priorityBusy()).toBe(true);
    t.net.answer(1, []);
    await flush();
    expect(t.puller.queues.priorityBusy()).toBe(false);
    t.show([]);
    expect(t.puller.isOpen(1)).toBe(false);
  });
});

// R4: the screen does not wait for the save. The answer's newer states go to `early` the moment it arrives; the DAL write runs beside
// the draw, and a write that fails still lands in the stale marks (the next view pulls the message again).
describe('draw and save together', () => {
  function gated(failSave = false) {
    const clock = createFakeScheduler();
    const store = fakeStore({ 1: { 901: 2, 905: 0 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const save = store.applyReactState.bind(store);
    const net = fakeApi();
    const early: { conv: number; msgs: PulledMsg[] }[] = [];
    const applied: AppliedReact[][] = [];
    const failed: unknown[] = [];
    const puller = createReactPuller({
      api: net.api,
      store: { ...store, applyReactState: async (c, m, o) => { await gate; if (failSave) throw new Error('disk full'); return save(c, m, o); } },
      setTimer: clock.schedule, now: clock.now, me: () => 'bob',
      applied: (a) => applied.push(a), early: (conv, msgs) => early.push({ conv, msgs }), failed: (_c, err) => failed.push(err),
    });
    puller.view({ active: 1, open: [1], visible: { 1: [901, 905] } });
    return { store, net, early, applied, failed, release };
  }

  it('hands the states newer than the stored rev to early while the save is still open', async () => {
    const t = gated();
    await flush();
    t.net.answer(1, [{ msg: 901, rev: 4, counts: { '👍': 2 } }, { msg: 905, rev: 1 }]);
    await flush();
    expect(t.early).toEqual([{ conv: 1, msgs: [{ msg: 901, rev: 4, counts: { '👍': 2 }, mine: [] }, { msg: 905, rev: 1, counts: { '👍': 1 }, mine: [] }] }]);
    expect(t.applied).toEqual([]); // the save has not finished, the animation still waits for it
    t.release();
    await flush();
    expect(t.applied).toHaveLength(1);
  });

  it('leaves out a state this device already holds', async () => {
    const t = gated();
    await flush();
    t.net.answer(1, [{ msg: 901, rev: 2 }, { msg: 905, rev: 1 }]);
    await flush();
    expect(t.early.map((e) => e.msgs.map((m) => m.msg))).toEqual([[905]]);
  });

  it('a save that fails after the draw leaves the messages stale, so the next view pulls them again', async () => {
    const t = gated(true);
    await flush();
    t.net.answer(1, [{ msg: 901, rev: 4 }]);
    await flush();
    expect(t.early).toHaveLength(1);
    t.release();
    await flush();
    expect(t.failed).toHaveLength(1);
    expect(t.applied).toEqual([]);
    expect([...t.store.stale.get(1)!.keys()].sort()).toEqual([901, 905]);
  });
});
