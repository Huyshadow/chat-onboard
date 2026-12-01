import { describe, expect, it } from 'vitest';
import { createPageReacts, type MessageRef, type PageReacts } from '../../../src/renderer/features/chat/application/page-reacts';
import { pendingReactsKey, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/pending-reacts';
import type { ReactEvent, ReactTap } from '../../../src/shared/domain/chat-domain';
import type { ChatViewReacts } from '../../../src/shared/domain/chat-view';

// v1/4 Task 6 (spec §6.5, §8.5, D1, F7, G2): the Page's side of reactions. It owns the sender lane and pending_reacts,
// hands REACT batches to the chat process, and draws the message's DB set with the lane's overlay on top.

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
  const sent: { convId: number; items: ReactTap[] }[] = [];
  const played: [number, number, number][] = [];
  const changed: number[] = [];
  let n = 0;
  const reacts: PageReacts = createPageReacts({
    storage,
    transmit: (convId, items) => sent.push({ convId, items }),
    markPlayed: (c, s, r) => played.push([c, s, r]),
    schedule: clock.schedule, now: clock.now, newId: () => `r${++n}`,
  });
  reacts.subscribe((c) => changed.push(c));
  return { reacts, sent, played, changed, clock, storage };
}

/** Signed in, online and caught up: taps go out. */
function ready(t: ReturnType<typeof setup>) {
  t.reacts.identity({ user: 'bob', device: 'dev-1' });
  t.reacts.connection('syncing');
  t.reacts.event({ type: 'caughtUp' });
}

const theirs = (seq: number, convId = 1): MessageRef => ({ convId, seq, clientMsgId: null, mine: false });
const mine = (seq: number | null, clientMsgId = '1700000000001', convId = 1): MessageRef => ({ convId, seq, clientMsgId, mine: true });
const heart = { reactKey: 'heart', op: 'add' as const };
const db = (...rows: [string, string, number][]): ChatViewReacts => ({ rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })), pending: false, failed: false });
const rowsOf = (v: ChatViewReacts | undefined) => v?.rows.map((r) => `${r.userId} ${r.reactKey} ${r.count}`);

describe('page view = DB set + overlay (§6.5, D1)', () => {
  it('shows the DB set as it is when no tap of mine is on its way', () => {
    const t = setup();
    ready(t);
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4))).toEqual(['alice heart 2']);
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4)).toMatchObject({ pending: false, failed: false });
    expect(t.reacts.view(theirs(9), undefined, undefined)).toBeUndefined();
  });

  it('a tap adds +1 at once, per react, and every tap counts', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    const view = t.reacts.view(theirs(3), db(['alice', 'heart', 2]), 4);
    expect(rowsOf(view)).toEqual(['alice heart 2', 'bob heart 2', 'bob wow 1']);
    expect(view?.pending).toBe(true);
    expect(t.changed).toContain(1);
  });

  it('a clear hides all my reacts, and a tap after it starts over', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), { reactKey: null, op: 'clear' });
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2], ['bob', 'heart', 5], ['bob', 'wow', 1]), 6))).toEqual(['alice heart 2']);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add' });
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 2], ['bob', 'heart', 5], ['bob', 'wow', 1]), 6))).toEqual(['alice heart 2', 'bob wow 1']);
  });

  it('my event saved removes the +1 by client_react_id: the screen is the DB set, no +2', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    const id = t.sent[0]!.items[0]!.clientReactId;
    t.reacts.event({ type: 'saved', convId: 1, serverId: 3, rev: 5, ops: [{ user: 'bob', device: 'dev-1', clientReactId: id, reactKey: 'heart', op: 'add', rev: 5 }] });
    const view = t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 5);
    expect(rowsOf(view)).toEqual(['bob heart 1']);
    expect(view?.pending).toBe(false);
    // The ACK after it finds nothing to do.
    t.reacts.event({ type: 'ack', convId: 1, items: [{ clientReactId: id, status: 'ok', rev: 5 }] });
    expect(rowsOf(t.reacts.view(theirs(3), db(['bob', 'heart', 1]), 5))).toEqual(['bob heart 1']);
  });

  it('the +1 stays drawn until the page has read the saved rev: no dip between "event saved" and "page read"', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    const [first] = t.sent[0]!.items;
    t.reacts.event({ type: 'saved', convId: 1, serverId: 3, rev: 6, ops: [{ user: 'bob', device: 'dev-1', clientReactId: first!.clientReactId, reactKey: 'heart', op: 'add', rev: 6 }] });
    // The page still holds the set at rev 5: the saved tap stays drawn with the other one still on its way.
    const before = t.reacts.view(theirs(3), db(['alice', 'heart', 1]), 5);
    expect(rowsOf(before)).toEqual(['alice heart 1', 'bob heart 2']);
    expect(before?.pending).toBe(true);
    // The page read rev 6 (alice 1 + my first): the saved tap is the database's now, the second is still the overlay.
    const after = t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 6);
    expect(rowsOf(after)).toEqual(['alice heart 1', 'bob heart 2']);
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 6))).toEqual(['alice heart 1', 'bob heart 2']);
  });

  it('a saved tap whose page read never comes is not drawn for ever', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    const id = t.sent[0]!.items[0]!.clientReactId;
    t.reacts.event({ type: 'saved', convId: 1, serverId: 3, rev: 6, ops: [{ user: 'bob', device: 'dev-1', clientReactId: id, reactKey: 'heart', op: 'add', rev: 6 }] });
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(true);
    t.clock.advance(6_000);
    expect(t.reacts.view(theirs(3), db(), 5)?.pending).toBe(false);
  });

  it('the ACK first keeps the +1 until the saved rev reaches its rev (D1), without the op list', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    const id = t.sent[0]!.items[0]!.clientReactId;
    t.reacts.event({ type: 'ack', convId: 1, items: [{ clientReactId: id, status: 'ok', rev: 7 }] });
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 1]), 6)?.pending).toBe(true);
    // A getDifference page brought the message's set at rev 7 (no op): the overlay goes by the rev.
    t.reacts.event({ type: 'saved', convId: 1, serverId: 3, rev: 7, ops: [] });
    expect(rowsOf(t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 7))).toEqual(['alice heart 1', 'bob heart 1']);
    expect(t.reacts.view(theirs(3), db(['alice', 'heart', 1], ['bob', 'heart', 1]), 7)?.pending).toBe(false);
  });

  it('REJECTED removes the +1: the screen is the DB set again', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    const id = t.sent[0]!.items[0]!.clientReactId;
    t.reacts.event({ type: 'ack', convId: 1, items: [{ clientReactId: id, status: 'rejected', code: 'unknown_message' }] });
    expect(t.reacts.view(theirs(3), undefined, undefined)).toBeUndefined();
  });

  it('my own message is found by its client_msg_id, before and after its ACK (F7)', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(mine(null), heart);
    expect(rowsOf(t.reacts.view(mine(null), undefined, undefined))).toEqual(['bob heart 1']);
    t.clock.advance(300);
    expect(t.sent).toEqual([]);
    t.reacts.event({ type: 'messageAcked', clientMsgId: '1700000000001', serverId: 12 });
    t.clock.advance(300);
    expect(t.sent).toEqual([{ convId: 1, items: [{ clientReactId: 'r1', reactKey: 'heart', op: 'add', serverId: 12 }] }]);
    // The same bubble is a sent row now: the same overlay.
    expect(rowsOf(t.reacts.view(mine(12), undefined, undefined))).toEqual(['bob heart 1']);
  });

  it('a tap needs a place to go: no server_id and no client_msg_id of mine is refused', () => {
    const t = setup();
    ready(t);
    expect(t.reacts.tap({ convId: 1, seq: null, clientMsgId: null, mine: false }, heart)).toBe(false);
    expect(t.reacts.tap(theirs(3), heart)).toBe(true);
  });
});

describe('the lane on the Page: REACT batches, ACK order, connection', () => {
  it('sends within 300 ms as one batch in tap order, with the wire fields', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.reacts.tap(theirs(3), { reactKey: 'wow', op: 'add', effect: 'big' });
    t.reacts.tap(theirs(3), { reactKey: null, op: 'clear' });
    t.clock.advance(299);
    expect(t.sent).toEqual([]);
    t.clock.advance(1);
    expect(t.sent).toEqual([{ convId: 1, items: [
      { clientReactId: 'r1', reactKey: 'heart', op: 'add', serverId: 3 },
      { clientReactId: 'r2', reactKey: 'wow', op: 'add', effect: 'big', serverId: 3 },
      { clientReactId: 'r3', reactKey: null, op: 'clear', serverId: 3 },
    ] }]);
  });

  it('waits for caughtUp: a tap while syncing is saved to pending_reacts and goes after it', () => {
    const t = setup();
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.connection('syncing');
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    expect(t.sent).toEqual([]);
    expect(JSON.parse((t.storage as ReturnType<typeof memoryStorage>).data.get(KEY)!)).toHaveLength(1);
    t.reacts.event({ type: 'caughtUp' });
    expect(t.sent).toHaveLength(1);
  });

  it('a window opened after the chat caught up (status online) sends without waiting for another caughtUp', () => {
    const t = setup();
    t.reacts.identity({ user: 'bob', device: 'dev-1' });
    t.reacts.connection('online');
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    expect(t.sent).toHaveLength(1);
  });

  it('offline parks the tap with its id; the reconnect resends it after caughtUp', () => {
    const t = setup();
    ready(t);
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    t.reacts.connection('offline');
    t.reacts.connection('syncing');
    t.clock.advance(60_000);
    expect(t.sent).toHaveLength(1);
    t.reacts.event({ type: 'caughtUp' });
    expect(t.sent.map((s) => s.items.map((i) => i.clientReactId))).toEqual([['r1'], ['r1']]);
  });

  it('a repeated online status does not make the lane wait for another caughtUp', () => {
    const t = setup();
    ready(t);
    t.reacts.connection('online');
    t.reacts.connection('online');
    t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    expect(t.sent).toHaveLength(1);
  });

  it('a REACT batch of 16 taps goes out as 12 and then 4', () => {
    const t = setup();
    ready(t);
    for (let i = 0; i < 16; i++) t.reacts.tap(theirs(3), heart);
    t.clock.advance(300);
    expect(t.sent.map((s) => s.items.length)).toEqual([12]);
    t.reacts.event({ type: 'ack', convId: 1, items: t.sent[0]!.items.map((i) => ({ clientReactId: i.clientReactId, status: 'ok' as const, rev: 5 })) });
    t.clock.advance(300);
    expect(t.sent.map((s) => s.items.length)).toEqual([12, 4]);
  });
});

describe('restart (A8) and logout (G2)', () => {
  it('after a restart the kept taps show "sending…" and no +1, then resend with the same ids after caughtUp', () => {
    const storage = memoryStorage();
    const first = setup(storage);
    ready(first);
    first.reacts.tap(theirs(3), heart);
    first.reacts.tap(theirs(3), heart);
    first.clock.advance(300);
    expect(first.sent[0]!.items.map((i) => i.clientReactId)).toEqual(['r1', 'r2']);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('syncing');
    const view = again.reacts.view(theirs(3), db(['alice', 'heart', 1]), 4);
    expect(rowsOf(view)).toEqual(['alice heart 1']);
    expect(view).toMatchObject({ pending: false, sending: true });
    again.clock.advance(60_000);
    expect(again.sent).toEqual([]);
    again.reacts.event({ type: 'caughtUp' });
    expect(again.sent.map((s) => s.items.map((i) => i.clientReactId))).toEqual([['r1', 'r2']]);
  });

  it('a kept tap on my own message that got its server_id meanwhile is found when the page holds the row (F7)', () => {
    const storage = memoryStorage();
    const first = setup(storage);
    ready(first);
    first.reacts.tap(mine(null), heart);
    first.clock.advance(300);
    expect(first.sent).toEqual([]);

    const again = setup(storage);
    again.reacts.identity({ user: 'bob', device: 'dev-1' });
    again.reacts.connection('syncing');
    again.reacts.event({ type: 'caughtUp' });
    again.clock.advance(300);
    expect(again.sent).toEqual([]);
    // The message list loads: my row is sent now, with its client_msg_id and server_id.
    again.reacts.observe([mine(12)]);
    again.clock.advance(300);
    expect(again.sent).toEqual([{ convId: 1, items: [{ clientReactId: 'r1', reactKey: 'heart', op: 'add', serverId: 12 }] }]);
  });

  it('logout clears pending_reacts and stops the lane (G2)', () => {
    const t = setup();
    ready(t);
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

  it('another account on the same browser has its own key, and signing in as it clears nothing of the first', () => {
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

  it('works without localStorage: taps still send', () => {
    const t = setup(null);
    ready(t);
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

  it('another member\'s add is the unplayed tap, with its effect; markPlayed clears it and tells the device', () => {
    const t = setup();
    ready(t);
    t.reacts.event(saved(5, 'alice', 'heart', 'add', 'big'));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toEqual({ reactKey: 'heart', rev: 5, effect: 'big' });
    t.reacts.played(1, 3, 5);
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toBeUndefined();
    expect(t.played).toEqual([[1, 3, 5]]);
  });

  it('my own taps (any device) and clears are never unplayed; the newest tap wins', () => {
    const t = setup();
    ready(t);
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

  it('an unread reaction draws with its rev; the pill seen is C4 → C5 → C6: the play is remembered and READ goes out once', () => {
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

  it('read on another device: state unread false drops the animation this Page held, and nothing is sent', () => {
    const t = receiver({ active: false });
    t.reacts.event(saved(5, 'alice'));
    t.reacts.event(state(true, 5));
    expect(t.notified).toEqual([3]);
    t.reacts.event(state(false, 5));
    expect(t.reacts.view(mine(3), db(['alice', 'heart', 1]), 5)?.unplayed).toBeUndefined();
    expect(t.reads).toEqual([]);
    expect(t.played).toEqual([]);
  });

  it('a pill in view while the window is away stays unread until the window is back and the chat is shown', () => {
    const t = receiver({ active: false });
    t.reacts.event(state(true, 5));
    expect(t.reacts.attention.seen(1, 3)).toBe(false);
    t.setActive(true);
    t.reacts.attention.openChat(1);
    expect(t.reads).toEqual([[1, [{ serverId: 3, rev: 5 }]]]);
  });

  it('Mark all read: READ for the chat, no animation; a tapped notification asks to show the chat', () => {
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

  it('signing out forgets what was unread', () => {
    const t = receiver();
    t.reacts.event(state(true, 5));
    t.reacts.identity(null);
    expect(t.reacts.attention.count(1)).toBe(0);
  });
});
