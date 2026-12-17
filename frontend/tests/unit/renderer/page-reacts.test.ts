import { describe, expect, it } from 'vitest';
import { createPageReacts, type MessageRef, type PageReacts } from '../../../src/renderer/features/chat/application/reactions/page-reacts';
import { pendingReactsKey, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import type { ReactAck, ReactEvent, ReactOpWire, ReactView } from '../../../src/shared/domain/chat-domain';
import type { ChatViewReacts } from '../../../src/shared/domain/chat-view';

// The Page's side of reactions (protocol v11): it owns the sender lane and pending_reacts, hands REACT batches to the chat
// process, and draws the message's DB set with the lane's overlay on top.

const START = 1_800_000_000_000;
const KEY = pendingReactsKey('bob', 'dev-1');

function fakeClock() {
  let now = START;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    schedule(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => void timers.delete(id);
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

function memoryStorage(): PendingReactsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

function setup(storage: PendingReactsStorage | null = memoryStorage(), clock = fakeClock()) {
  const sent: { convId: number; ops: ReactOpWire[] }[] = [];
  const pulls: string[] = [];
  const played: [number, number, number][] = [];
  const views: ReactView[] = [];
  const changed: number[] = [];
  let n = 0;
  const reacts: PageReacts = createPageReacts({
    storage,
    transmit: (convId, ops) => sent.push({ convId, ops }),
    pull: async () => { pulls.push('pull'); },
    markPlayed: (c, s, r) => played.push([c, s, r]),
    view: (v) => views.push(v),
    schedule: clock.schedule, now: clock.now, newId: () => `r${++n}`,
  });
  reacts.subscribe((c) => changed.push(c));
  return { reacts, sent, played, changed, clock, storage, pulls, views };
}

/** Signed in and connected: taps go out. */
async function ready(t: ReturnType<typeof setup>) {
  t.reacts.identity({ user: 'bob', device: 'dev-1' });
  t.reacts.connection('online');
  await tick();
}
const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
/** An OK ACK: the ids get the seqs `seq`, `seq + 1`, ...; no counts come with it. */
const okAck = (ids: string[], seq: number | null, rejected?: { client_react_id: string; code: string }[]): ReactAck =>
  ({ conv: 1, ids, status: 'OK', seqs: seq === null ? [] : ids.map((id, i) => ({ clientReactId: id, seq: seq + i })), ...(rejected && { rejected }) });

const theirs = (seq: number, convId = 1): MessageRef => ({ convId, seq, clientMsgId: null, mine: false });
const mine = (seq: number | null, clientMsgId = '1700000000001', convId = 1): MessageRef => ({ convId, seq, clientMsgId, mine: true });
const heart = { reactKey: 'heart', op: 'add' as const };
const db = (...rows: [string, string, number][]): ChatViewReacts => ({ rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })), pending: false, failed: false });
const rowsOf = (v: ChatViewReacts | undefined) => v?.rows.map((r) => `${r.userId} ${r.reactKey} ${r.count}`);

describe('page view = DB set + overlay', () => {
  it('restores an offline tap before connecting', async () => {
    const first = setup();
    await ready(first);
    first.reacts.connection('offline');
    first.reacts.tap(theirs(3), heart);
    first.reacts.dispose();

    const reloaded = setup(first.storage, first.clock);
    reloaded.reacts.identity({ user: 'bob', device: 'dev-1' });
    expect(rowsOf(reloaded.reacts.view(theirs(3), undefined, undefined))).toEqual(['bob heart 1']);
    expect(reloaded.sent).toEqual([]);
  });

  it('flushes an online batch at 500 ms', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(499);
    expect(t.sent).toEqual([]);
    t.clock.advance(1);
    expect(t.sent).toHaveLength(1);
  });

  it('shows the DB set as it is when no tap of mine is on its way', async () => {
    const t = setup();
    await ready(t);
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4))).toEqual(['alice heart 2']);
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4)).toMatchObject({ pending: false, failed: false });
    expect(t.reacts.view(theirs(9), undefined, undefined)).toBeUndefined();
  });

  it('a tap adds +1 at once, per react, and every tap counts', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    const view = t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4);
    expect(rowsOf(view)).toEqual(['alice heart 2', 'bob heart 2', 'bob wow 1']);
    expect(view?.pending).toBe(true);
    expect(t.changed).toContain(1);
  });

  it('a clear hides all my reacts, and a tap after it starts over', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), { reactKey: null, op: 'clear' });
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2], ['bob', 'heart', 5], ['bob', 'wow', 1]), 6))).toEqual(['alice heart 2']);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2], ['bob', 'heart', 5], ['bob', 'wow', 1]), 6))).toEqual(['alice heart 2', 'bob wow 1']);
  });

  it('the ACK keeps the +1 until the page has read the message at its seq: no dip between "ACK" and "page read", no +2 after', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 5) });
    await tick();
    // The ACK changes no count: the page still holds the message at seq 4, so the ACKed tap is still drawn on top of the stored rows.
    const before = t.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4);
    expect(rowsOf(before)).toEqual(['alice heart 1', 'bob heart 1']);
    expect(before?.pending).toBe(true);
    // The log pull applied my row (seq 5): the page read the message at seq 5, the overlay is gone, the DB is the screen.
    const after = t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 5);
    expect(rowsOf(after)).toEqual(['alice heart 1', 'bob heart 1']);
    expect(after?.pending).toBe(false);
  });

  it('an ACK does not change the counts: only a read of the store at a higher seq does', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    const stored = db(['alice', 'heart', 3]);
    const drawn = () => rowsOf(t.reacts.view(theirs(3), stored, 10));
    expect(drawn()).toEqual(['alice heart 3', 'bob heart 2']);
    t.reacts.event({ type: 'ack', ack: okAck(['r1', 'r2'], 100) });
    await tick();
    // Same rows, same overlay, whatever seq the ACK named: the page's own read (seq 10) is below it.
    expect(drawn()).toEqual(['alice heart 3', 'bob heart 2']);
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 3], ['bob', 'heart', 2]), 101))).toEqual(['alice heart 3', 'bob heart 2']);
  });

  it('an ACK that arrives after the pull already put my row in the store draws the DB set at the next read', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 3) });
    await tick();
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 6)?.pending).toBe(false);
  });

  it('an ACKed tap stays drawn while the store has not read its seq (a pull that keeps failing), and goes when it has', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 6) });
    await tick();
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(true);
    t.clock.advance(60_000);
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(true);
    expect(t.reacts.view(theirs(3), db(), 6)?.pending).toBe(false);
  });

  it('a rejected op removes the +1: the screen is the DB set again, and it is never sent again', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], null, [{ client_react_id: 'r1', code: 'unknown_message' }]) });
    await tick();
    expect(t.reacts.view(theirs(3), undefined, undefined)).toBeUndefined();
    t.clock.advance(120_000);
    expect(t.sent).toHaveLength(1);
  });

  it('my own message is found by its client_msg_id, before and after its ACK', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(mine(null), heart);
    expect(rowsOf(t.reacts.view(mine(null), undefined, undefined))).toEqual(['bob heart 1']);
    t.clock.advance(500);
    expect(t.sent).toEqual([]);
    t.reacts.event({ type: 'messageAcked', clientMsgId: '1700000000001', serverId: 12 });
    t.clock.advance(500);
    expect(t.sent).toEqual([{ convId: 1, ops: [{ client_react_id: 'r1', msg: 12, op: 'add', emoji: 'heart' }] }]);
    // The same bubble is a sent row now: the same overlay.
    expect(rowsOf(t.reacts.view(mine(12), undefined, undefined))).toEqual(['bob heart 1']);
  });

  it('a tap needs a place to go: no server_id and no client_msg_id of mine is refused', async () => {
    const t = setup();
    await ready(t);
    expect(t.reacts.tap({ convId: 1, seq: null, clientMsgId: null, mine: false }, heart)).toBe(false);
    expect(t.reacts.tap(theirs(3), heart)).toBe(true);
  });

  it('sends an explicit clear even when the page has not seen that reaction', async () => {
    const t = setup();
    await ready(t);
    // Read at rev 4: I have heart, not wow.
    t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 4);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'clear' });
    t.reacts.tap(theirs(3), { reactKey: 'heart', op: 'clear' });
    t.clock.advance(500);
    // The page read one tap of mine on heart: the clear carries that count as its hint.
    expect(t.sent).toEqual([{ convId: 1, ops: [
      { client_react_id: 'r1', msg: 3, op: 'clear', emoji: 'wow', amount: 0 },
      { client_react_id: 'r2', msg: 3, op: 'clear', emoji: 'heart', amount: 1 },
    ] }]);
  });

  it('an ACKed tap whose row the page has not read yet still counts as mine: the clear is sent, with the tap in its amount', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 5) });
    await tick();
    t.reacts.view(theirs(3), db(), 4); // the page still holds seq 4 (no reaction of mine)
    t.reacts.tap(theirs(3), { reactKey: 'heart', op: 'clear' });
    t.clock.advance(500);
    expect(t.sent.at(-1)!.ops).toEqual([{ client_react_id: 'r2', msg: 3, op: 'clear', emoji: 'heart', amount: 1 }]);
  });
});

describe('the lane on the Page: REACT batches, ACK order, connection', () => {
  it('sends within 500 ms as one batch in tap order, with the wire fields', async () => {
    const t = setup();
    await ready(t);
    t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 1);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add', effect: 'big' });
    t.reacts.tap(theirs(3), { reactKey: 'like', op: 'add' });
    t.clock.advance(499);
    expect(t.sent).toEqual([]);
    t.clock.advance(1);
    expect(t.sent).toEqual([{ convId: 1, ops: [
      { client_react_id: 'r1', msg: 3, op: 'add', emoji: 'heart' },
      { client_react_id: 'r2', msg: 3, op: 'add', emoji: 'wow', effect: 'big' },
      { client_react_id: 'r3', msg: 3, op: 'add', emoji: 'like' },
    ] }]);
  });

  it('a tap while offline is saved to pending_reacts and goes out after the reconnect: pull first, then the batch', async () => {
    const t = setup();
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    expect(t.sent).toEqual([]);
    expect(JSON.parse((t.storage as ReturnType<typeof memoryStorage>).data.get(KEY)!)).toHaveLength(1);
    t.reacts.connection('online');
    await tick();
    expect(t.pulls).toEqual(['pull']);
    expect(t.sent).toHaveLength(1);
  });

  it('a window opened after the chat caught up (status online) sends once its start pull is done', async () => {
    const t = setup();
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.connection('online');
    await tick();
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
  });

  it('a batch in flight when the socket drops is resent with the same ids after the reconnect, after a pull', async () => {
    const t = setup();
    await ready(t);
    await tick();
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.connection('offline');
    t.clock.advance(60_000);
    expect(t.sent).toHaveLength(1);
    t.reacts.connection('syncing');
    await tick();
    // getDifference is still running: no reaction pull and no resend yet.
    expect(t.pulls).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
    t.reacts.event({ type: 'caughtUp' });
    await tick();
    expect(t.pulls).toHaveLength(2);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1'], ['r1']]);
    expect(t.sent[1]).toEqual(t.sent[0]);
  });

  it('the reaction lane waits while messages are syncing (getDifference first)', async () => {
    const t = setup();
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.tap(theirs(3), heart);
    t.reacts.connection('syncing');
    await tick();
    t.clock.advance(500);
    expect(t.pulls).toEqual([]);
    expect(t.sent).toEqual([]);
    t.reacts.event({ type: 'caughtUp' });
    await tick();
    t.clock.advance(500);
    expect(t.pulls).toEqual(['pull']);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1']]);
  });

  it('a repeated online status does not pull or resend again', async () => {
    const t = setup();
    await ready(t);
    t.reacts.connection('online');
    t.reacts.connection('online');
    t.reacts.event({ type: 'caughtUp' });
    await tick();
    expect(t.pulls).toHaveLength(1);
  });

  it('a REACT batch has no cap: 30 taps go out as one', async () => {
    const t = setup();
    await ready(t);
    for (let i = 0; i < 30; i++) t.reacts.tap(theirs(3), { reactKey: `e${i}`, op: 'add' });
    t.clock.advance(500);
    expect(t.sent.map((s) => s.ops.length)).toEqual([30]);
  });

  it('an ACK for the batch lets the next one go', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 5) });
    await tick();
    t.clock.advance(500);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1'], ['r2']]);
  });
});

describe('restart and logout', () => {
  it('after a restart the kept ops show "sending…" and no +1, then go out with the same ids after the pull', async () => {
    const storage = memoryStorage();
    const first = setup(storage);
    await ready(first);
    first.reacts.tap(theirs(3), heart);
    first.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add', effect: 'big' });
    first.clock.advance(500);
    expect(first.sent[0]!.ops.map((o) => o.client_react_id)).toEqual(['r1', 'r2']);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('syncing');
    const view = again.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4);
    expect(rowsOf(view)).toEqual(['alice heart 1']);
    expect(view).toMatchObject({ pending: false, sending: true });
    await tick();
    // getDifference first: the lane waits for the engine to go online.
    expect(again.pulls).toEqual([]);
    expect(again.sent).toEqual([]);
    again.reacts.connection('online');
    await tick();
    expect(again.pulls).toEqual(['pull']);
    expect(again.sent).toEqual([{ convId: 1, ops: first.sent[0]!.ops }]);
  });

  it('a kept op on my own message that got its server_id meanwhile goes out when the page holds the row', async () => {
    const storage = memoryStorage();
    const first = setup(storage);
    await ready(first);
    first.reacts.tap(mine(null), heart);
    first.clock.advance(500);
    expect(first.sent).toEqual([]);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('online');
    await tick();
    again.clock.advance(500);
    expect(again.sent).toEqual([]);
    // The message list loads: my row is sent now, with its client_msg_id and server_id.
    again.reacts.observe([mine(12)]);
    again.clock.advance(500);
    expect(again.sent).toEqual([{ convId: 1, ops: [{ client_react_id: 'r1', msg: 12, op: 'add', emoji: 'heart' }] }]);
  });

  it('logout clears pending_reacts and stops the lane', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    const data = (t.storage as ReturnType<typeof memoryStorage>).data;
    expect(data.has(KEY)).toBe(true);
    t.reacts.identity(null);
    expect(data.has(KEY)).toBe(false);
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4)?.pending).toBe(false);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(60_000);
    expect(t.sent).toHaveLength(1);
  });

  it('another account on the same browser has its own key, and signing in as it clears nothing of the first', async () => {
    const storage = memoryStorage();
    const t = setup(storage);
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.connection('online');
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    expect(storage.data.has(KEY)).toBe(true);
    const other = setup(storage);
    other.reacts.identity({ user: 'carol', device: 'dev-2' });
    expect(storage.data.has(KEY)).toBe(true);
    expect(storage.data.has(pendingReactsKey('carol', 'dev-2'))).toBe(false);
  });

  it('works without localStorage: taps still send', async () => {
    const t = setup(null);
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
  });
});

describe('the author\'s pill: unplayed comes from pulls (R5, R6), live only', () => {
  const applied = (...items: { rev: number; added: string[]; effect?: 'big'; cleared?: true; serverId?: number }[]): ReactEvent => ({
    type: 'reactsApplied',
    applied: items.map((i) => ({ conv: 1, serverId: i.serverId ?? 3, rev: i.rev, added: i.added, ...(i.effect && { effect: i.effect }), ...(i.cleared && { cleared: true as const }) })),
  });
  const play = (t: ReturnType<typeof setup>) => t.reacts.view(mine(3), db(['alice', 'heart', 1]), 9)?.unplayed;

  it('animates only when an emoji was added and its rev was not played yet', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 5, added: ['heart'] }));
    expect(play(t)).toEqual({ reactKey: 'heart', rev: 5, at: expect.any(Number) });
    t.reacts.played(1, 3, 5);
    expect(play(t)).toBeUndefined();
    // The same or an older rev again does not play.
    t.reacts.event(applied({ rev: 5, added: ['heart'] }));
    t.reacts.event(applied({ rev: 4, added: ['wow'] }));
    expect(play(t)).toBeUndefined();
    t.reacts.event(applied({ rev: 6, added: ['wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 6, at: expect.any(Number) });
  });

  it('a jump from rev 5 to 7 plays once, at 7', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 7, added: ['heart', 'wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 7, at: expect.any(Number) });
    t.reacts.played(1, 3, 7);
    expect(play(t)).toBeUndefined();
    expect(t.played).toEqual([[1, 3, 7]]);
  });

  it('a clear (nothing added) never animates', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 8, added: [] }));
    expect(play(t)).toBeUndefined();
  });

  it('a newer removal drops an older unplayed add: the newest change plays nothing, with no fall back', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 5, added: ['heart'] }));
    t.reacts.event(applied({ rev: 6, added: [], cleared: true }));
    expect(play(t)).toBeUndefined();
    // An older removal leaves a newer add alone.
    t.reacts.event(applied({ rev: 8, added: ['wow'] }));
    t.reacts.event(applied({ rev: 7, added: [], cleared: true }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 8, at: expect.any(Number) });
    // A newer write that removed nothing (my own tap, a sync that may not play) leaves it alone too.
    t.reacts.event(applied({ rev: 9, added: [] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 8, at: expect.any(Number) });
  });

  it('plays the big effect the SIGNAL carried, and a newer rev replaces an unplayed older one', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 5, added: ['heart'], effect: 'big' }));
    expect(play(t)).toEqual({ reactKey: 'heart', rev: 5, effect: 'big', at: expect.any(Number) });
    t.reacts.event(applied({ rev: 6, added: ['wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 6, at: expect.any(Number) });
  });

  it('tells the subscribers only the chats where a new animation waits (the store re-read draws the rows)', async () => {
    const t = setup();
    await ready(t);
    t.changed.length = 0;
    t.reacts.event({ type: 'reactsApplied', applied: [{ conv: 1, serverId: 3, rev: 2, added: [] }, { conv: 2, serverId: 4, rev: 2, added: [] }, { conv: 1, serverId: 5, rev: 2, added: [] }] });
    expect(t.changed).toEqual([]);
    t.reacts.event({ type: 'reactsApplied', applied: [{ conv: 2, serverId: 4, rev: 3, added: ['heart'] }, { conv: 1, serverId: 5, rev: 3, added: [] }] });
    expect(t.changed).toEqual([2]);
    // A rev already played adds nothing to draw.
    t.reacts.played(2, 4, 3);
    t.changed.length = 0;
    t.reacts.event({ type: 'reactsApplied', applied: [{ conv: 2, serverId: 4, rev: 3, added: ['heart'] }] });
    expect(t.changed).toEqual([]);
  });
});

describe('what the Page shows is what the receiver pulls (R2)', () => {
  it('sends the open chats and the messages in view, the chat shown last is the active one', async () => {
    const t = setup();
    await ready(t);
    t.reacts.viewing(1, [10, 11]);
    t.reacts.viewing(2, [20]);
    expect(t.views.at(-1)).toEqual({ active: 2, open: [1, 2], visible: { 1: [10, 11], 2: [20] } });
    t.reacts.viewing(2, null);
    expect(t.views.at(-1)).toEqual({ active: 1, open: [1], visible: { 1: [10, 11] } });
    t.reacts.viewing(1, null);
    expect(t.views.at(-1)).toEqual({ active: null, open: [], visible: {} });
  });

  it('names at most the newest 200 messages of a chat, and sends nothing when the view did not change', async () => {
    const t = setup();
    await ready(t);
    t.reacts.viewing(1, Array.from({ length: 300 }, (_, i) => i + 1));
    expect(t.views.at(-1)!.visible[1]).toHaveLength(200);
    expect(t.views.at(-1)!.visible[1]![0]).toBe(101);
    const n = t.views.length;
    t.reacts.viewing(1, Array.from({ length: 300 }, (_, i) => i + 1));
    expect(t.views).toHaveLength(n);
  });
});


// R4: a pull answer is drawn before the store has written it. The pulled state stands in for the database set while the store is
// behind it (the rev rule: never older than what the page read), and the store's own read takes over once it reaches that rev.
describe('a pulled state is drawn before the store has it (R4)', () => {
  // The chat process sends view rows (a total per react split into who I am and the rest), so the window only draws them.
  const pulled = (rev: number, ...rows: [string, string, number][]): ReactEvent => ({ type: 'reactsPulled', conv: 1, msgs: [{ msg: 3, rev, rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })) }] });

  it('draws it over an older stored set and tells the chat', async () => {
    const t = setup();
    await ready(t);
    t.changed.length = 0;
    t.reacts.event(pulled(4, ['', 'heart', 1], ['bob', 'heart', 1]));
    expect(t.changed).toEqual([1]);
    expect(rowsOf(t.reacts.view(theirs(3), db(['', 'heart', 1]), 2))).toEqual([' heart 1', 'bob heart 1']);
  });

  it('the store\'s own read takes over once it reaches that rev', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(pulled(4, ['', 'heart', 1], ['bob', 'heart', 1]));
    expect(rowsOf(t.reacts.view(theirs(3), db(['', 'heart', 1], ['bob', 'heart', 1], ['carol', 'wow', 1]), 4))).toEqual([' heart 1', 'bob heart 1', 'carol wow 1']);
    // The pulled state is gone: a read at an older rev would show the store's rows again.
    expect(rowsOf(t.reacts.view(theirs(3), db(['', 'heart', 1]), 2))).toEqual([' heart 1']);
  });

  it('never shows a state older than the one the page read', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(pulled(3, ['', 'heart', 9]));
    expect(rowsOf(t.reacts.view(theirs(3), db(['', 'wow', 1]), 5))).toEqual([' wow 1']);
  });

  it('keeps the newest of two pulled states for a message', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(pulled(5, ['', 'wow', 1]));
    t.reacts.event(pulled(4, ['', 'heart', 9]));
    expect(rowsOf(t.reacts.view(theirs(3), undefined, undefined))).toEqual([' wow 1']);
  });

  it('plays nothing: the animation waits for the saved event', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(pulled(4, ['', 'heart', 1], ['bob', 'heart', 1]));
    expect(t.reacts.view(mine(3), db(['', 'heart', 1]), 2)?.unplayed).toBeUndefined();
  });

  it('my taps on their way still lie on top of it', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    // The pull has a tap from my other device and no match for this in-flight ADD.
    t.reacts.event(pulled(4, ['bob', 'heart', 1]));
    expect(rowsOf(t.reacts.view(theirs(3), db(['', 'heart', 1]), 2))).toEqual(['bob heart 2']);
  });

  it('draws a pulled add from this device once, even before its ACK', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(500);
    const stored = db(['bob', 'heart', 1]);
    t.reacts.event({ type: 'reactsPulled', conv: 1, msgs: [{
      msg: 3, rev: 5, rows: stored.rows, ownOps: [{ id: 'r1', seq: 5 }],
    }] });
    expect(rowsOf(t.reacts.view(theirs(3), db(), 4))).toEqual(['bob heart 1']);
    expect(rowsOf(t.reacts.view(theirs(3), stored, 5))).toEqual(['bob heart 1']);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 5) });
    expect(t.reacts.view(theirs(3), stored, 5)?.pending).toBe(false);
  });

  it.each(['heart', null])('keeps the other device’s later add visible before ACK of CLEAR %s', async (reactKey) => {
    const t = setup();
    await ready(t);
    const message = theirs(3);
    const initial = db(['bob', 'heart', 1]);
    t.reacts.view(message, initial, 4);
    t.reacts.tap(message, { reactKey, op: 'clear' });
    t.clock.advance(500);
    expect(t.sent[0]?.ops[0]).toMatchObject({ client_react_id: 'r1', op: 'clear' });
    expect(rowsOf(t.reacts.view(message, initial, 4))).toEqual([]);
    if (reactKey === null) {
      t.reacts.event({ type: 'reactsPulled', conv: 1, msgs: [{
        msg: 3, rev: 5, rows: initial.rows, ownOps: [{ id: 'r1#like', seq: 5 }],
      }] });
      expect(rowsOf(t.reacts.view(message, initial, 4))).toEqual([]);
    }
    t.reacts.event({ type: 'reactsPulled', conv: 1, msgs: [{
      msg: 3, rev: 7, rows: initial.rows, ownOps: [{ id: 'r1', seq: 6 }],
    }] });
    expect(rowsOf(t.reacts.view(message, initial, 4))).toEqual(['bob heart 1']);
    expect(rowsOf(t.reacts.view(message, initial, 7))).toEqual(['bob heart 1']);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], 6) });
    expect(t.reacts.view(message, initial, 7)?.pending).toBe(false);
  });
});
