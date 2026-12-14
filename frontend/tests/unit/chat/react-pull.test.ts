import { describe, expect, it } from 'vitest';
import { createReactPuller, type ReactLogPort } from '../../../src/chat/application/reactions/react-pull';
import { foldLogRows, reactViewRows, type MsgReactRows } from '../../../src/shared/domain/react-state';
import type { AppliedReact, LogPage, LogRow, ReactSignal } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The receiver over the react log (protocol v11): a SIGNAL collects into a dirty set for a chat that is open, one debounced log pull
// per chat; any other chat marks the messages stale. Every pull is `GET /reacts/log` from the chat's cursor, paged while `more`, and the
// store folds the rows. The store's own rules (seq <= reaction_rev skipped, the one transaction) are the contract tests of
// reaction-storage; here the store is a fake that runs the real fold.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

const row = (seq: number, msg: number, user = 'alice', key = '👍', op: 'add' | 'clear' = 'add', amount = 1): LogRow =>
  ({ seq, msg, user, key, op, amount, at: '2026-12-03T10:00:00Z' });
const page = (rows: LogRow[], more = false, lastSeq = rows.at(-1)?.seq ?? 0): LogPage => ({ status: 'OK', rows, lastSeq, logStartSeq: 1, more });

/** A device's store for the puller: per chat the cursor, per message its rows, rev and whether it is mine; stale marks. */
function fakeStore(held: Record<number, number[]> = { 1: [901, 905, 910] }, me = 'bob') {
  const msgs = new Map<number, Map<number, { rev: number; rows: MsgReactRows }>>();
  for (const [c, ids] of Object.entries(held)) msgs.set(Number(c), new Map(ids.map((id) => [id, { rev: 0, rows: [] as MsgReactRows }])));
  const cursor = new Map<number, number>();
  const stale = new Map<number, Map<number, 1>>();
  const marks: { conv: number; ids: number[] }[] = [];
  const writes: { conv: number; rows: LogRow[]; lastSeq: number; play?: boolean; syncedAt?: number }[] = [];
  const resyncs: { conv: number; logStartSeq: number }[] = [];
  const knobs = { failWrites: 0 };
  const chat = (conv: number) => { if (!msgs.has(conv)) msgs.set(conv, new Map()); return msgs.get(conv)!; };
  const staleOf = (conv: number) => { if (!stale.has(conv)) stale.set(conv, new Map()); return stale.get(conv)!; };
  return {
    msgs, cursor, stale, marks, writes, resyncs, knobs,
    rev: (conv: number, msg: number) => chat(conv).get(msg)?.rev,
    async reactLastSeq(conv: number) { return cursor.get(conv) ?? 0; },
    async knownRevs(conv: number, ids: number[]) { return ids.filter((id) => chat(conv).has(id)).map((id) => ({ msg: id, rev: chat(conv).get(id)!.rev })); },
    async markReactStale(conv: number, ids: number[]) {
      marks.push({ conv, ids });
      for (const id of ids) staleOf(conv).set(id, 1);
    },
    async markReactResync(conv: number, logStartSeq: number) {
      resyncs.push({ conv, logStartSeq });
      for (const id of chat(conv).keys()) if (!staleOf(conv).has(id)) staleOf(conv).set(id, 1);
      cursor.set(conv, Math.max(0, logStartSeq - 1));
    },
    async reactStates(conv: number, ids: number[]) {
      return ids.flatMap((id) => { const m = chat(conv).get(id); return m ? [{ msg: id, rev: m.rev, mine: false, rows: m.rows }] : []; });
    },
    async applyReactLog(conv: number, rows: LogRow[], lastSeq: number, opts?: { play?: boolean; syncedAt?: number }): Promise<AppliedReact[]> {
      writes.push({ conv, rows, lastSeq, ...(opts?.play !== undefined && { play: opts.play }), ...(opts?.syncedAt !== undefined && { syncedAt: opts.syncedAt }) });
      if (knobs.failWrites > 0) {
        knobs.failWrites -= 1;
        throw new Error('disk');
      }
      const out: AppliedReact[] = [];
      for (const id of new Set(rows.map((r) => r.msg))) {
        const m = chat(conv).get(id);
        if (!m) continue;
        const fold = foldLogRows(m.rows, m.rev, rows.filter((r) => r.msg === id), me);
        if (fold.rev <= m.rev) continue;
        m.rows = fold.rows;
        m.rev = fold.rev;
        staleOf(conv).delete(id);
        out.push({ conv, serverId: id, rev: fold.rev, added: opts?.play ? fold.up : [], ...(fold.mismatches > 0 && { mismatch: fold.mismatches }) });
      }
      cursor.set(conv, Math.max(cursor.get(conv) ?? 0, lastSeq));
      return out;
    },
  };
}

/** An API whose answers the test holds: every call waits for `answer`. */
function fakeApi() {
  const calls: { conv: number; since: number; limit?: number }[] = [];
  const waiting: ((p: LogPage) => void)[] = [];
  let failing = false;
  const api: ReactLogPort = {
    log(conv, since, limit) {
      calls.push({ conv, since, ...(limit !== undefined && { limit }) });
      if (failing) {
        failing = false;
        return Promise.reject(new Error('offline'));
      }
      return new Promise<LogPage>((resolve) => waiting.push(resolve));
    },
  };
  const answer = (p: LogPage) => {
    const resolve = waiting.shift();
    if (!resolve) throw new Error('no pull is waiting');
    resolve(p);
  };
  return { api, calls, answer, inFlight: () => waiting.length, failNext: () => { failing = true; } };
}

function setup(held?: Record<number, number[]>) {
  const clock = createFakeScheduler();
  const store = fakeStore(held);
  const net = fakeApi();
  const applied: { applied: AppliedReact[]; effects: Map<string, 'big'> }[] = [];
  const failed: unknown[] = [];
  const drawn: { conv: number; msgs: { msg: number; rev: number; rows: { userId: string; reactKey: string; count: number }[] }[] }[] = [];
  const puller = createReactPuller({
    api: net.api, store, setTimer: clock.schedule, now: clock.now, me: () => 'bob',
    applied: (a, effects) => applied.push({ applied: a, effects }), failed: (_c, err) => failed.push(err),
    early: (conv, msgs) => drawn.push({ conv, msgs }),
  });
  const signal = (conv: number, seq: number, effects?: number[]) => puller.signal({ type: 'REACT_SIGNAL', conv, seq, ...(effects && { effects }) }, 'bob');
  const show = (open: number[], visible: Record<number, number[]> = {}, active: number | null = open[0] ?? null) => puller.view({ active, open, visible });
  /** Opens chat 1 and answers the pull that opening makes with an empty log. */
  const opened = async () => {
    show([1]);
    await flush();
    net.answer(page([]));
    await flush();
    net.calls.length = 0;
    store.writes.length = 0;
    clock.advance(100);
  };
  return { clock, store, net, applied, failed, drawn, puller, signal, show, opened };
}

describe('a chat on screen', () => {
  it('opening the chat pulls its log from the cursor; an empty log writes nothing', async () => {
    const t = setup();
    t.show([1], { 1: [901] });
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }]);
    t.net.answer(page([]));
    await flush();
    expect(t.store.writes).toEqual([]);
    expect(t.applied).toEqual([]);
  });

  it('pulls at once, with no wait: signals of the same tick go in the one pull, from the cursor', async () => {
    const t = setup();
    await t.opened();
    t.store.cursor.set(1, 7);
    t.signal(1, 8);
    t.signal(1, 9);
    t.signal(1, 10);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 7 }]);
    t.net.answer(page([row(8, 901), row(9, 905), row(10, 901, 'carol')]));
    await flush();
    expect(t.store.writes).toEqual([{ conv: 1, rows: [row(8, 901), row(9, 905), row(10, 901, 'carol')], lastSeq: 10, play: true }]);
    expect(t.applied.map((a) => a.applied)).toEqual([[{ conv: 1, serverId: 901, rev: 10, added: ['👍'] }, { conv: 1, serverId: 905, rev: 9, added: ['👍'] }]]);
    expect(t.store.cursor.get(1)).toBe(10);
  });

  it('does not animate what a pull from the start of the log brings: the first pull of a chat is a replay', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    t.net.answer(page([row(1, 901), row(2, 901)]));
    await flush();
    expect(t.store.writes[0]!.play).toBe(false);
    expect(t.applied.map((a) => a.applied.map((x) => x.added))).toEqual([[[]]]);
  });

  it('after a first catch-up, even of an empty log, what comes later is news and animates (a tap made while the chat was closed plays once on opening)', async () => {
    const t = setup();
    await t.opened(); // the first pull of chat 1: empty, from cursor 0
    t.show([]);
    await flush();
    t.show([1]);
    await flush();
    t.net.answer(page([row(1, 901, 'carol')]));
    await flush();
    expect(t.store.writes[0]!.play).toBe(true);
    expect(t.applied[0]!.applied[0]!.added).toEqual(['👍']);
  });

  it('one pull in flight per chat: the signals that come during it give exactly one more pull after it', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 3);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.signal(1, 4);
    t.signal(1, 5);
    t.signal(1, 5); // the same SIGNAL twice is one id at one seq
    await flush();
    expect(t.net.calls).toHaveLength(1); // still waiting for the first answer
    t.net.answer(page([row(3, 901)]));
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.clock.advance(99);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.clock.advance(1);
    await flush();
    // The second pull starts from where the first left the cursor, and one call serves everything that came meanwhile.
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }, { conv: 1, since: 3 }]);
    t.net.answer(page([row(4, 905), row(5, 910)]));
    await flush();
    expect(t.net.calls).toHaveLength(2);
    expect(t.store.cursor.get(1)).toBe(5);
  });

  it('pages follow while `more` is true, each folded and written with its own last seq as the cursor', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 6);
    await flush();
    t.net.answer(page([row(1, 901), row(2, 901), row(3, 905)], true, 6));
    await flush();
    // The cursor is the last row of the page, not the chat's last_seq: a crash here must not skip rows 4 to 6.
    expect(t.store.cursor.get(1)).toBe(3);
    expect(t.store.writes.map((w) => w.lastSeq)).toEqual([3]);
    t.clock.advance(100);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }, { conv: 1, since: 3 }]);
    t.net.answer(page([row(4, 901), row(5, 901), row(6, 905)]));
    await flush();
    expect(t.store.cursor.get(1)).toBe(6);
    expect(t.store.writes.map((w) => w.lastSeq)).toEqual([3, 6]);
    expect(t.store.rev(1, 901)).toBe(5);
    expect(t.store.rev(1, 905)).toBe(6);
    expect(t.net.calls).toHaveLength(2);
  });

  it('keeps every long-pressed message of the folded SIGNALs and hands the big effect to applied (D4)', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 4, [901]);
    t.signal(1, 5, [905]);
    t.signal(1, 6); // a later click does not erase a long press
    await flush();
    t.net.answer(page([row(3, 901), row(4, 905), row(5, 905), row(6, 905)]));
    await flush();
    expect([...t.applied[0]!.effects]).toEqual([['1:901', 'big'], ['1:905', 'big']]);
  });

  it('a failed pull is not lost: the signals ask again at the next retry, from the same cursor', async () => {
    const t = setup();
    await t.opened();
    t.net.failNext();
    t.signal(1, 3);
    await flush();
    expect(t.failed).toHaveLength(1);
    t.clock.advance(999);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.clock.advance(1);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }, { conv: 1, since: 0 }]);
    t.net.answer(page([row(3, 901)]));
    await flush();
    expect(t.store.rev(1, 901)).toBe(3);
  });
});

describe('a store write that fails', () => {
  it('leaves the cursor where it was: the retry takes the same page again and the counts are not doubled', async () => {
    const t = setup();
    await t.opened();
    t.store.knobs.failWrites = 1;
    t.signal(1, 2);
    await flush();
    t.net.answer(page([row(1, 901), row(2, 901)]));
    await flush();
    expect(t.failed).toHaveLength(1);
    expect(t.store.cursor.get(1) ?? 0).toBe(0);
    expect(t.store.rev(1, 901)).toBe(0);
    t.clock.advance(1_000);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }, { conv: 1, since: 0 }]);
    t.net.answer(page([row(1, 901), row(2, 901)]));
    await flush();
    expect(t.store.cursor.get(1)).toBe(2);
    expect(t.store.msgs.get(1)!.get(901)!.rows).toEqual([{ userId: '', reactKey: '👍', count: 2, reactedAt: null }, { userId: 'alice', reactKey: '👍', count: 2, reactedAt: Date.parse('2026-12-03T10:00:00Z') }]);
    // And the same page once more (a late duplicate) changes nothing.
    await t.store.applyReactLog(1, [row(1, 901), row(2, 901)], 2);
    expect(t.store.msgs.get(1)!.get(901)!.rows).toEqual([{ userId: '', reactKey: '👍', count: 2, reactedAt: null }, { userId: 'alice', reactKey: '👍', count: 2, reactedAt: Date.parse('2026-12-03T10:00:00Z') }]);
  });
});

describe('a pull that failed on a chat that is on screen retries by itself', () => {
  it('after 1 s, then 2, 4, 8, 16 and never more than 30 s', async () => {
    const t = setup();
    await t.opened();
    t.net.failNext();
    t.signal(1, 3);
    await flush();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      t.net.failNext();
      const before = t.net.calls.length;
      let ms = 0;
      while (t.net.calls.length === before && ms < 40_000) {
        t.clock.advance(1);
        await flush();
        ms += 1;
      }
      waits.push(ms);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  });

  it('stops when a retry works, and the next failure starts again from 1 s', async () => {
    const t = setup();
    await t.opened();
    t.net.failNext();
    t.signal(1, 3);
    await flush();
    t.clock.advance(1_000);
    await flush();
    t.net.answer(page([row(3, 901)]));
    await flush();
    t.clock.advance(100);
    t.net.failNext();
    t.signal(1, 4);
    await flush();
    const calls = t.net.calls.length;
    t.clock.advance(999);
    await flush();
    expect(t.net.calls).toHaveLength(calls);
    t.clock.advance(1);
    await flush();
    expect(t.net.calls).toHaveLength(calls + 1);
  });

  it('closing the chat cancels the retry, and a chat that is not on screen is never retried', async () => {
    const t = setup();
    await t.opened();
    t.net.failNext();
    t.signal(1, 3);
    await flush();
    t.show([]);
    t.clock.advance(60_000);
    await flush();
    // What the SIGNAL owed goes to ONE background catch-up of the closed chat; the failed pull itself is never retried.
    expect(t.net.calls).toHaveLength(2);
    t.net.failNext();
    t.clock.advance(60_000);
    await flush();
    expect(t.net.calls).toHaveLength(2);
  });
});

describe('a chat that is not on screen', () => {
  it('queues one background catch-up of the chat (no stale marks: the SIGNAL names no message); what it applies does not play', async () => {
    const t = setup();
    t.puller.signal({ type: 'REACT_SIGNAL', conv: 1, seq: 5, effects: [901] }, 'bob');
    await flush();
    expect(t.store.marks).toEqual([]);
    expect(t.net.calls.map((c) => [c.conv, c.since])).toEqual([[1, 0]]);
    t.net.answer(page([row(3, 901)]));
    await flush();
    // The rows are stored (the list's reaction line reads them), nothing animates, not even a long press.
    expect(t.store.rev(1, 901)).toBe(3);
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.applied.map((a) => a.added)).toEqual([[]]);
    expect(t.applied[0]!.effects.size).toBe(0);
  });

  it('SIGNALs that come while the catch-up waits its turn fold into it', async () => {
    const t = setup();
    t.signal(1, 3);
    t.signal(1, 4);
    await flush();
    expect(t.net.calls).toHaveLength(1);
  });

  it('a message whose rev this device already holds is not marked', async () => {
    const t = setup();
    t.store.msgs.get(1)!.get(901)!.rev = 5;
    t.signal(1, 5);
    await flush();
    expect(t.store.marks).toEqual([]);
  });

  it('closing a chat mid-pull: its answer still applies; a signal that comes after is stale and its catch-up follows from the new cursor', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 3);
    await flush();
    t.show([]);
    t.signal(1, 4);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    t.net.answer(page([row(3, 901), row(4, 905)]));
    await flush();
    expect(t.store.rev(1, 901)).toBe(3);
    // The background catch-up waited for the priority pull, so it starts from the cursor that pull left.
    expect(t.net.calls.map((c) => c.since)).toEqual([0, 4]);
  });

  it('closing a chat in the tick of a signal hands what it owed to one background catch-up', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 3);
    t.show([]);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }]);
    expect(t.store.marks).toEqual([]);
  });
});

describe('opening a chat and scrolling', () => {
  it('pulls each open chat, the active chat first', async () => {
    const t = setup({ 1: [901], 2: [51], 3: [61] });
    t.show([2, 1, 3], {}, 1);
    await flush();
    expect(t.net.calls.map((c) => c.conv)).toEqual([1, 2, 3]);
  });

  it('a view of no chat asks nothing', async () => {
    const t = setup();
    await t.opened();
    t.show([]);
    await flush();
    expect(t.net.calls).toEqual([]);
  });

  it('a message this device does not hold is skipped without an error, and the rest applies', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    t.net.answer(page([row(1, 777), row(2, 901)]));
    await flush();
    expect(t.failed).toEqual([]);
    expect(t.store.rev(1, 901)).toBe(2);
    expect(t.store.cursor.get(1)).toBe(2);
  });

  it('pullPriority repeats the last view and settles when it is done (reconnect, app start)', async () => {
    const t = setup();
    await t.opened();
    let settled = false;
    void t.puller.pullPriority().then(() => { settled = true; });
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }]);
    expect(settled).toBe(false);
    t.net.answer(page([]));
    await flush();
    expect(settled).toBe(true);
  });

  it('pullPriority settles when the pull failed too (the reconnect goes on to resend)', async () => {
    const t = setup();
    await t.opened();
    t.net.failNext();
    let settled = false;
    void t.puller.pullPriority().then(() => { settled = true; });
    await flush();
    expect(settled).toBe(true);
    expect(t.failed).toHaveLength(1);
  });

  it('with no view yet there is nothing to pull and pullPriority settles at once', async () => {
    const t = setup();
    await t.puller.pullPriority();
    expect(t.net.calls).toEqual([]);
  });
});

describe('my own taps', () => {
  it('an ACK names its highest seq: the chat is pulled, and asked again while the cursor is below it (a row can be held back a moment)', async () => {
    const t = setup();
    await t.opened();
    t.puller.acked(1, 9);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }]);
    t.net.answer(page([row(8, 901, 'alice')])); // my row (seq 9) is not visible yet
    await flush();
    expect(t.store.cursor.get(1)).toBe(8);
    t.clock.advance(400);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 0 }, { conv: 1, since: 8 }]);
    t.net.answer(page([row(9, 901, 'bob')]));
    await flush();
    expect(t.store.cursor.get(1)).toBe(9);
    t.clock.advance(60_000);
    await flush();
    expect(t.net.calls).toHaveLength(2);
  });

  it('an ACK for a chat that is not on screen queues one background catch-up from the cursor; a SIGNAL while it waits folds into it', async () => {
    // The server sends the tapping device no SIGNAL: this ACK is its only pull trigger for a closed chat.
    const t = setup({ 1: [901], 2: [51] });
    t.store.cursor.set(1, 4);
    t.puller.acked(1, 9);
    await flush();
    expect(t.net.calls).toEqual([{ conv: 1, since: 4 }]);
    t.net.answer(page([row(9, 901, 'bob')]));
    await flush();
    expect(t.store.cursor.get(1)).toBe(9);
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.applied.map((a) => a.added)).toEqual([[]]);
    t.clock.advance(60_000);
    await flush();
    expect(t.net.calls).toHaveLength(1);
    // A priority pull of chat 2 holds the background queue: the next ACK's catch-up waits, and the SIGNAL that comes meanwhile folds into it.
    t.show([2]);
    await flush();
    t.puller.acked(1, 12);
    t.signal(1, 12);
    await flush();
    expect(t.net.calls.slice(1)).toEqual([{ conv: 2, since: 0 }]);
    t.net.answer(page([]));
    await flush();
    expect(t.net.calls.slice(1)).toEqual([{ conv: 2, since: 0 }, { conv: 1, since: 9 }]);
  });
});

describe('RESYNC_REQUIRED and FORBIDDEN', () => {
  it('marks the chat stale, moves the cursor to log_start_seq - 1 and pulls on from there; what it brings never animates', async () => {
    const t = setup();
    t.store.cursor.set(1, 3);
    t.show([1]);
    await flush();
    t.net.answer({ status: 'RESYNC_REQUIRED', since: 3, logStartSeq: 100, lastSeq: 120 });
    await flush();
    t.clock.advance(100); // the next request of a chat is at least 100 ms after the last one
    await flush();
    expect(t.store.resyncs).toEqual([{ conv: 1, logStartSeq: 100 }]);
    expect([...t.store.stale.get(1)!.keys()].sort()).toEqual([901, 905, 910]);
    expect(t.net.calls).toEqual([{ conv: 1, since: 3 }, { conv: 1, since: 99 }]);
    t.net.answer(page([row(100, 901), row(101, 901)]));
    await flush();
    expect(t.store.writes).toEqual([{ conv: 1, rows: [row(100, 901), row(101, 901)], lastSeq: 101, play: false }]);
    expect(t.store.cursor.get(1)).toBe(101);
    expect(t.failed).toEqual([]);
  });

  it('a second RESYNC for the same log start is a failure, not a loop', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    t.net.answer({ status: 'RESYNC_REQUIRED', since: 0, logStartSeq: 100, lastSeq: 120 });
    await flush();
    t.clock.advance(100);
    await flush();
    t.net.answer({ status: 'RESYNC_REQUIRED', since: 99, logStartSeq: 100, lastSeq: 120 });
    await flush();
    expect(t.failed).toHaveLength(1);
    expect(t.net.calls).toHaveLength(2);
  });

  it('FORBIDDEN applies nothing and is not retried', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    t.net.answer({ status: 'FORBIDDEN' });
    await flush();
    t.clock.advance(60_000);
    await flush();
    expect(t.store.writes).toEqual([]);
    expect(t.failed).toEqual([]);
    expect(t.net.calls).toHaveLength(1);
  });

  it('a log that is not in seq order, or an empty page that says `more`, is a failure and writes nothing', async () => {
    const t = setup();
    t.show([1]);
    await flush();
    t.net.answer(page([row(5, 901), row(4, 901)]));
    await flush();
    expect(t.failed).toHaveLength(1);
    expect(t.store.writes).toEqual([]);
    t.clock.advance(1_000);
    await flush();
    t.net.answer(page([], true));
    await flush();
    expect(t.failed).toHaveLength(2);
  });
});

describe('what the scheduled sync asks of the receiver', () => {
  it('says which chats are open, and shares the queues the pulls run on', async () => {
    const t = setup();
    expect(t.puller.isOpen(1)).toBe(false);
    await t.opened();
    expect(t.puller.isOpen(1)).toBe(true);
    expect(t.puller.queues.priorityBusy()).toBe(false);
  });

  it('catchUp pages the whole log of a chat that is not open, stamps last_react_sync_at on the last page, and honours the gate', async () => {
    const t = setup({ 2: [51] });
    const done = t.puller.catchUp(2, { reason: 'scheduled', stamp: true });
    await flush();
    t.net.answer(page([row(1, 51)], true, 2));
    await flush();
    t.net.answer(page([row(2, 51)]));
    const result = await done;
    expect(result).toMatchObject({ status: 'ok', cursor: 2 });
    expect(t.net.calls).toEqual([{ conv: 2, since: 0 }, { conv: 2, since: 1 }]);
    expect(t.store.writes.map((w) => w.syncedAt !== undefined)).toEqual([false, true]);
    const gated = await t.puller.catchUp(2, { reason: 'scheduled', stamp: true, gate: () => false });
    expect(gated.status).toBe('aborted');
    expect(t.net.calls).toHaveLength(2);
  });
});

describe('draw and save together', () => {
  it('hands the folded state of a page to early while the save is still open: rows as the chat view draws them, rev = the last seq folded', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 3);
    await flush();
    t.net.answer(page([row(2, 901, 'alice'), { ...row(3, 901, 'bob'), clientReactId: 'r1' }]));
    await flush();
    expect(t.drawn).toEqual([{ conv: 1, msgs: [{
      msg: 901, rev: 3, ownOps: [{ id: 'r1', seq: 3 }],
      rows: reactViewRows([{ userId: '', reactKey: '👍', count: 1 }, { userId: 'alice', reactKey: '👍', count: 1 }, { userId: 'bob', reactKey: '👍', count: 1 }]),
    }] }]);
  });

  it('leaves out a message the rows do not move and a message this device does not store', async () => {
    const t = setup();
    await t.opened();
    t.store.msgs.get(1)!.get(901)!.rev = 5;
    t.signal(1, 4);
    await flush();
    t.net.answer(page([row(4, 901), row(6, 777)]));
    await flush();
    expect(t.drawn).toEqual([]);
  });

  it('identifies this device’s clear independently of a later add by the same account', async () => {
    const t = setup();
    await t.opened();
    t.signal(1, 3);
    await flush();
    t.net.answer(page([{ ...row(2, 901, 'bob', '👍', 'clear', 0), clientReactId: 'clear-1' }, row(3, 901, 'bob')]));
    await flush();
    expect(t.drawn).toEqual([{ conv: 1, msgs: [{
      msg: 901, rev: 3, ownOps: [{ id: 'clear-1', seq: 2 }], rows: [{ userId: 'bob', reactKey: '👍', count: 1 }],
    }] }]);
  });

  it('a save that fails after the draw keeps the cursor, so the next pull takes the page again', async () => {
    const t = setup();
    await t.opened();
    t.store.knobs.failWrites = 1;
    t.signal(1, 3);
    await flush();
    t.net.answer(page([row(3, 901)]));
    await flush();
    expect(t.drawn).toHaveLength(1);
    expect(t.store.cursor.get(1) ?? 0).toBe(0);
    t.clock.advance(1_000);
    await flush();
    t.net.answer(page([row(3, 901)]));
    await flush();
    expect(t.store.cursor.get(1)).toBe(3);
    expect(t.store.rev(1, 901)).toBe(3);
  });
});
