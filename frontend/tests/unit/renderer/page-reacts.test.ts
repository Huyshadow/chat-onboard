import { describe, expect, it } from 'vitest';
import { createPageReacts, type MessageRef, type PageReacts } from '../../../src/renderer/features/chat/application/page-reacts';
import { pendingReactsKey, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/pending-reacts';
import type { ReactAck, ReactEvent, ReactMsgState, ReactOpWire, ReactView } from '../../../src/shared/domain/chat-domain';
import type { ChatViewReacts } from '../../../src/shared/domain/chat-view';

// The Page's side of reactions (protocol v10): it owns the sender lane and pending_reacts, hands REACT batches to the chat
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
const okAck = (ids: string[], msgs: ReactMsgState[], rejected?: { client_react_id: string; code: string }[]): ReactAck => ({ conv: 1, ids, status: 'OK', msgs, ...(rejected && { rejected }) });
const heartState = (rev: number, count: number, mine = true): ReactMsgState => ({ msg: 3, rev, counts: { heart: count }, mine: mine ? ['heart'] : [] });

const theirs = (seq: number, convId = 1): MessageRef => ({ convId, seq, clientMsgId: null, mine: false });
const mine = (seq: number | null, clientMsgId = '1700000000001', convId = 1): MessageRef => ({ convId, seq, clientMsgId, mine: true });
const heart = { reactKey: 'heart', op: 'add' as const };
const db = (...rows: [string, string, number][]): ChatViewReacts => ({ rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })), pending: false, failed: false });
const rowsOf = (v: ChatViewReacts | undefined) => v?.rows.map((r) => `${r.userId} ${r.reactKey} ${r.count}`);

describe('page view = DB set + overlay', () => {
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

  it('the ACK keeps the +1 until the page has read its rev: no dip between "ACK" and "page read", no +2 after', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [heartState(5, 2)]), applied: [{ msg: 3, applied: true }] });
    await tick();
    // The page still holds rev 4: the ACKed tap is still drawn.
    const before = t.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4);
    expect(rowsOf(before)).toEqual(['alice heart 1', 'bob heart 1']);
    expect(before?.pending).toBe(true);
    // The page read rev 5 (alice 1 + my one): the overlay is gone, the DB is the screen.
    const after = t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 5);
    expect(rowsOf(after)).toEqual(['alice heart 1', 'bob heart 1']);
    expect(after?.pending).toBe(false);
  });

  it('a late ACK (a newer pull is in the store) draws the DB set at once', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [heartState(3, 1)]), applied: [{ msg: 3, applied: false }] });
    await tick();
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 6)?.pending).toBe(false);
  });

  it('an ACK read that never comes is not drawn for ever', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [heartState(6, 1)]) });
    await tick();
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(true);
    t.clock.advance(6_000);
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(false);
  });

  it('a rejected op removes the +1: the screen is the DB set again, and it is never sent again', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [], [{ client_react_id: 'r1', code: 'unknown_message' }]) });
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
    t.clock.advance(300);
    expect(t.sent).toEqual([]);
    t.reacts.event({ type: 'messageAcked', clientMsgId: '1700000000001', serverId: 12 });
    t.clock.advance(300);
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

  it('what the page read is what I have: a clear of a react I do not have is not sent', async () => {
    const t = setup();
    await ready(t);
    // Read at rev 4: I have heart, not wow.
    t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 4);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'clear' });
    t.reacts.tap(theirs(3), { reactKey: 'heart', op: 'clear' });
    t.clock.advance(300);
    expect(t.sent).toEqual([{ convId: 1, ops: [{ client_react_id: 'r2', msg: 3, op: 'clear', emoji: 'heart' }] }]);
  });

  it('an older read does not replace what a newer ACK said I have', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [heartState(5, 1)]) });
    await tick();
    t.reacts.view(theirs(3), db(), 4); // the page still holds rev 4 (no reaction of mine)
    t.reacts.tap(theirs(3), { reactKey: 'heart', op: 'clear' });
    t.clock.advance(300);
    expect(t.sent.at(-1)!.ops).toEqual([{ client_react_id: 'r2', msg: 3, op: 'clear', emoji: 'heart' }]);
  });
});

describe('the lane on the Page: REACT batches, ACK order, connection', () => {
  it('sends within 300 ms as one batch in tap order, with the wire fields', async () => {
    const t = setup();
    await ready(t);
    t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 1);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add', effect: 'big' });
    t.reacts.tap(theirs(3), { reactKey: 'like', op: 'add' });
    t.clock.advance(299);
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
    t.clock.advance(300);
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
    t.clock.advance(300);
    expect(t.sent).toHaveLength(1);
  });

  it('a batch in flight when the socket drops is resent with the same ids after the reconnect, after a pull', async () => {
    const t = setup();
    await ready(t);
    await tick();
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.connection('offline');
    t.clock.advance(60_000);
    expect(t.sent).toHaveLength(1);
    t.reacts.connection('syncing');
    await tick();
    expect(t.pulls).toHaveLength(2);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1'], ['r1']]);
    expect(t.sent[1]).toEqual(t.sent[0]);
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
    t.clock.advance(300);
    expect(t.sent.map((s) => s.ops.length)).toEqual([30]);
  });

  it('an ACK for the batch lets the next one go', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    t.clock.advance(300);
    expect(t.sent).toHaveLength(1);
    t.reacts.event({ type: 'ack', ack: okAck(['r1'], [heartState(5, 1)]) });
    await tick();
    t.clock.advance(300);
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
    first.clock.advance(300);
    expect(first.sent[0]!.ops.map((o) => o.client_react_id)).toEqual(['r1', 'r2']);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('syncing');
    const view = again.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4);
    expect(rowsOf(view)).toEqual(['alice heart 1']);
    expect(view).toMatchObject({ pending: false, sending: true });
    await tick();
    expect(again.pulls).toEqual(['pull']);
    expect(again.sent).toEqual([{ convId: 1, ops: first.sent[0]!.ops }]);
  });

  it('a kept op on my own message that got its server_id meanwhile goes out when the page holds the row', async () => {
    const storage = memoryStorage();
    const first = setup(storage);
    await ready(first);
    first.reacts.tap(mine(null), heart);
    first.clock.advance(300);
    expect(first.sent).toEqual([]);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('online');
    await tick();
    again.clock.advance(300);
    expect(again.sent).toEqual([]);
    // The message list loads: my row is sent now, with its client_msg_id and server_id.
    again.reacts.observe([mine(12)]);
    again.clock.advance(300);
    expect(again.sent).toEqual([{ convId: 1, ops: [{ client_react_id: 'r1', msg: 12, op: 'add', emoji: 'heart' }] }]);
  });

  it('logout clears pending_reacts and stops the lane', async () => {
    const t = setup();
    await ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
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
    t.clock.advance(300);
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
    t.clock.advance(300);
    expect(t.sent).toHaveLength(1);
  });
});

describe('the author\'s pill (spec 5.6): unplayed comes from saved events, live only', () => {
  const saved = (rev: number, user: string, reactKey: string | null, op: 'add' | 'clear' = 'add', effect?: 'big'): ReactEvent => ({
    type: 'saved', convId: 1, serverId: 3, rev,
    ops: [{ user, device: 'x', clientReactId: `c${rev}`, reactKey, op, rev, ...(effect && { effect }) }],
  });

  it('another member\'s add is the unplayed tap, with its effect; markPlayed clears it and tells the device', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(saved(5, 'alice', 'heart', 'add', 'big'));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toEqual({ reactKey: 'heart', rev: 5, effect: 'big' });
    t.reacts.played(1, 3, 5);
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toBeUndefined();
    expect(t.played).toEqual([[1, 3, 5]]);
  });

  it('my own taps (any device) and clears are never unplayed; the newest tap wins', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(saved(5, 'bob', 'heart'));
    t.reacts.event(saved(6, 'alice', null, 'clear'));
    expect(t.reacts.view(mine(3), db(), 6)?.unplayed).toBeUndefined();
    t.reacts.event(saved(7, 'alice', 'wow'));
    t.reacts.event(saved(8, 'carol', 'like'));
    expect(t.reacts.view(mine(3), db(['carol', 'like', 1]), 8)?.unplayed).toMatchObject({ reactKey: 'like', rev: 8 });
    // A play of an older rev does not clear a newer tap.
    t.reacts.played(1, 3, 7);
    expect(t.reacts.view(mine(3), db(['carol', 'like', 1]), 8)?.unplayed).toMatchObject({ rev: 8 });
  });
});

describe('the author\'s pill: unplayed comes from pulls (R5, R6), live only', () => {
  const applied = (...items: { rev: number; added: string[]; effect?: 'big'; serverId?: number }[]): ReactEvent => ({
    type: 'reactsApplied', applied: items.map((i) => ({ conv: 1, serverId: i.serverId ?? 3, rev: i.rev, added: i.added, ...(i.effect && { effect: i.effect }) })),
  });
  const play = (t: ReturnType<typeof setup>) => t.reacts.view(mine(3), db(['alice', 'heart', 1]), 9)?.unplayed;

  it('animates only when an emoji was added and its rev was not played yet', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 5, added: ['heart'] }));
    expect(play(t)).toEqual({ reactKey: 'heart', rev: 5 });
    t.reacts.played(1, 3, 5);
    expect(play(t)).toBeUndefined();
    // The same or an older rev again does not play.
    t.reacts.event(applied({ rev: 5, added: ['heart'] }));
    t.reacts.event(applied({ rev: 4, added: ['wow'] }));
    expect(play(t)).toBeUndefined();
    t.reacts.event(applied({ rev: 6, added: ['wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 6 });
  });

  it('a jump from rev 5 to 7 plays once, at 7', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 7, added: ['heart', 'wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 7 });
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

  it('plays the big effect the SIGNAL carried, and a newer rev replaces an unplayed older one', async () => {
    const t = setup();
    await ready(t);
    t.reacts.event(applied({ rev: 5, added: ['heart'], effect: 'big' }));
    expect(play(t)).toEqual({ reactKey: 'heart', rev: 5, effect: 'big' });
    t.reacts.event(applied({ rev: 6, added: ['wow'] }));
    expect(play(t)).toEqual({ reactKey: 'wow', rev: 6 });
  });

  it('tells the subscribers which chats a pull changed', async () => {
    const t = setup();
    await ready(t);
    t.changed.length = 0;
    t.reacts.event({ type: 'reactsApplied', applied: [{ conv: 1, serverId: 3, rev: 2, added: [] }, { conv: 2, serverId: 4, rev: 2, added: [] }, { conv: 1, serverId: 5, rev: 2, added: [] }] });
    expect(t.changed.sort()).toEqual([1, 2]);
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

describe('the receiver on the Page (spec 6.6): state events, seen, read', () => {
  const saved = (rev: number, user: string): ReactEvent => ({
    type: 'saved', convId: 1, serverId: 3, rev, ops: [{ user, device: 'x', clientReactId: `c${rev}`, reactKey: 'heart', op: 'add', rev }],
  });
  const state = (unread: boolean, rev: number): ReactEvent => ({ type: 'state', convId: 1, serverId: 3, unread, rev, reactKey: 'heart', from: 'alice' });
  function receiver(over: { active?: boolean } = {}) {
    const clock = fakeClock();
    const reads: [number, { serverId: number; rev: number }[] | undefined][] = [];
    const played: [number, number, number][] = [];
    const notified: number[] = [];
    let active = over.active ?? true;
    const reacts = createPageReacts({
      storage: memoryStorage(), transmit: () => undefined, schedule: clock.schedule, now: clock.now, newId: () => 'r',
      markPlayed: (c, s, r) => played.push([c, s, r]), read: (c, items) => reads.push([c, items]),
      notify: (n) => { notified.push(n.serverId); return true; }, windowActive: () => active,
    });
    reacts.identity({ user: 'bob', device: 'dev-1' });
    reacts.connection('online');
    return { reacts, reads, played, notified, setActive: (v: boolean) => { active = v; } };
  }

  it('an unread reaction draws with its rev; the pill seen is C4 → C5 → C6: the play is remembered and READ goes out once', async () => {
    const t = receiver();
    t.reacts.event(saved(5, 'alice'));
    t.reacts.event(state(true, 5));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)).toMatchObject({ unread: { rev: 5 }, unplayed: { reactKey: 'heart', rev: 5 } });
    expect(t.reacts.attention.seen(1, 3)).toBe(true);
    expect(t.played).toEqual([[1, 3, 5]]);
    expect(t.reads).toEqual([[1, [{ serverId: 3, rev: 5 }]]]);
    // The Engine's local write answers with state unread false: nothing unread any more, and no second READ.
    t.reacts.event(state(false, 5));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unread).toBeUndefined();
    expect(t.reacts.attention.seen(1, 3)).toBe(false);
    expect(t.reads).toHaveLength(1);
  });

  it('read on another device: state unread false drops the animation this Page held, and nothing is sent', async () => {
    const t = receiver({ active: false });
    t.reacts.event(saved(5, 'alice'));
    t.reacts.event(state(true, 5));
    expect(t.notified).toEqual([3]);
    t.reacts.event(state(false, 5));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toBeUndefined();
    expect(t.reads).toEqual([]);
    expect(t.played).toEqual([]);
  });

  it('a pill in view while the window is away stays unread until the window is back and the chat is shown', async () => {
    const t = receiver({ active: false });
    t.reacts.event(state(true, 5));
    expect(t.reacts.attention.seen(1, 3)).toBe(false);
    t.setActive(true);
    t.reacts.attention.openChat(1);
    expect(t.reads).toEqual([[1, [{ serverId: 3, rev: 5 }]]]);
  });

  it('Mark all read: READ for the chat, no animation; a tapped notification asks to show the chat', async () => {
    const t = receiver({ active: false });
    t.reacts.event(saved(5, 'alice'));
    t.reacts.event(state(true, 5));
    const opened: [number, number][] = [];
    t.reacts.subscribeOpen((c, s) => opened.push([c, s]));
    t.reacts.attention.markAllRead(1);
    expect(t.reads).toEqual([[1, undefined]]);
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toBeUndefined();
    t.reacts.event(state(true, 6));
    t.setActive(true);
    t.reacts.attention.tapNotification(1, 3);
    expect(opened).toEqual([[1, 3]]);
    expect(t.reads.at(-1)).toEqual([1, [{ serverId: 3, rev: 6 }]]);
  });

  it('signing out forgets what was unread', async () => {
    const t = receiver();
    t.reacts.event(state(true, 5));
    t.reacts.identity(null);
    expect(t.reacts.attention.count(1)).toBe(0);
  });
});
