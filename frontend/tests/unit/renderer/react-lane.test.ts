import { describe, expect, it } from 'vitest';
import {
  createPendingReacts,
  PENDING_REACT_TTL_MS,
  type PendingReactsStorage,
  type PendingTap,
} from '../../../src/renderer/features/chat/application/pending-reacts';
import {
  ACK_TIMEOUT_MS,
  createReactLane,
  REACT_BATCH_MAX,
  REACT_FLUSH_MS,
  reactMsgKey,
  RESEND_LADDER,
  type LaneState,
} from '../../../src/renderer/features/chat/application/react-lane';

const KEY = 'pending_reacts:alice:dev-1';
const START = 1_800_000_000_000;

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
        for (const entry of timers) {
          if (entry[1].at > end) continue;
          if (!next || entry[1].at < next[1].at) next = entry;
        }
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

function setup(storage = memoryStorage(), clock = fakeClock()) {
  const pending = createPendingReacts(storage, KEY);
  const sent: { convId: number; items: PendingTap[] }[] = [];
  const revs = new Map<string, number>();
  const changes: string[] = [];
  const trace: [string, LaneState][] = [];
  let n = 0;
  const lane = createReactLane({
    pending,
    transmit: (convId, items) => sent.push({ convId, items: items.map((i) => ({ ...i })) }),
    savedRev: (c, s) => revs.get(`${c}:${s}`) ?? 0,
    changed: (c, k) => changes.push(`${c}|${k}`),
    schedule: clock.schedule,
    now: clock.now,
    newId: () => `r${++n}`,
    trace: (id, s) => trace.push([id, s]),
  });
  const stored = () => createPendingReacts(storage, KEY).load(clock.now()).map((t) => t.clientReactId);
  const ids = (i: number) => sent[i]!.items.map((t) => t.clientReactId);
  const statesOf = (id: string) => trace.filter(([x]) => x === id).map(([, s]) => s);
  // The Engine saved my react event: the message's reaction_rev in the DB is now `rev`.
  const save = (c: number, s: number, rev: number, opIds: string[] = []) => {
    revs.set(`${c}:${s}`, rev);
    lane.saved(c, s, rev, opIds);
  };
  return { lane, clock, storage, pending, sent, revs, changes, trace, stored, ids, statesOf, save };
}

const heart = { convId: 7, serverId: 100, reactKey: 'heart', op: 'add' as const };
const K100 = reactMsgKey(100);

describe('react lane: sender A0–A8 (§6.6, every edge one test)', () => {
  it('A0 → A2 tap existing pill (add): +1 on that pill, nothing sent yet', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    expect(t.lane.state(id)).toBe('A2');
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]);
    expect(t.changes).toEqual([`7|${K100}`]);
    expect(t.sent).toEqual([]);
  });

  it('A0 → A2 tap existing pill (remove = clear): overlay is a clear of my reacts', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap({ convId: 7, serverId: 100, reactKey: null, op: 'clear' });
    expect(t.lane.state(id)).toBe('A2');
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: null, op: 'clear', delta: 0 }]);
  });

  it('A1 → A2 click emoji: +1 shown, new client_react_id, not in DB', () => {
    const t = setup();
    t.lane.caughtUp();
    const a = t.lane.tap({ ...heart, effect: 'big' });
    const b = t.lane.tap({ ...heart, reactKey: 'laugh' });
    expect(a).not.toBe(b);
    expect(t.lane.overlay(7, K100)).toEqual([
      { reactKey: 'heart', op: 'add', delta: 1 },
      { reactKey: 'laugh', op: 'add', delta: 1 },
    ]);
    // Not in the DB and not even in pending_reacts until the 300 ms send step (A2 → A4).
    expect(t.revs.size).toBe(0);
    expect(t.stored()).toEqual([]);
  });

  it('A2 → A4 send (debounced): saved to pending_reacts, sent within 300 ms', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap({ ...heart, effect: 'big' });
    t.clock.advance(REACT_FLUSH_MS - 1);
    expect(t.sent).toEqual([]);
    t.clock.advance(1);
    expect(t.stored()).toEqual([id]);
    expect(t.statesOf(id)).toEqual(['A2', 'A4', 'A5']);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toEqual({ convId: 7, items: [{ clientReactId: id, convId: 7, serverId: 100, reactKey: 'heart', op: 'add', effect: 'big', at: START }] });
  });

  it('≤ 12 per chat per batch: 16 taps → 12 now, 4 after the ACK', () => {
    const t = setup();
    t.lane.caughtUp();
    const all = Array.from({ length: 16 }, () => t.lane.tap(heart));
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.sent).toHaveLength(1);
    expect(t.ids(0)).toEqual(all.slice(0, REACT_BATCH_MAX));
    expect(all.slice(12).map((id) => t.lane.state(id))).toEqual(['A4', 'A4', 'A4', 'A4']);
    t.lane.ack(7, { items: all.slice(0, 12).map((clientReactId, i) => ({ clientReactId, status: 'ok' as const, rev: i + 1 })) });
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.sent).toHaveLength(2);
    expect(t.ids(1)).toEqual(all.slice(12));
  });

  it('A5 → A4 (and A2/A4) tap again → new id, queued after the first, no cancel', () => {
    const t = setup();
    t.lane.caughtUp();
    const first = t.lane.tap(heart);
    const second = t.lane.tap(heart); // same pill again while the first is A2
    t.clock.advance(REACT_FLUSH_MS);
    const third = t.lane.tap(heart); // again while the first two are in flight
    expect(new Set([first, second, third]).size).toBe(3);
    expect(t.ids(0)).toEqual([first, second]);
    expect(t.lane.state(third)).toBe('A2');
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 3 }]);
    t.lane.ack(7, { items: [first, second].map((clientReactId, i) => ({ clientReactId, status: 'ok' as const, rev: i + 1 })) });
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.ids(1)).toEqual([third]);
  });

  it('A4 → A5 socket write: one batch in flight per chat; chats don\'t block', () => {
    const t = setup();
    t.lane.caughtUp();
    const a1 = t.lane.tap(heart);
    const b1 = t.lane.tap({ ...heart, convId: 8 });
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.sent.map((s) => s.convId)).toEqual([7, 8]);
    expect(t.lane.state(a1)).toBe('A5');
    const a2 = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS * 5);
    expect(t.sent).toHaveLength(2); // chat 7 still waits on its first batch
    expect(t.lane.state(a2)).toBe('A4');
    const b2 = t.lane.tap({ ...heart, convId: 8 });
    t.lane.ack(8, { items: [{ clientReactId: b1, status: 'ok', rev: 1 }] });
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.sent[2]).toMatchObject({ convId: 8 }); // chat 8 moves on while chat 7 is still in flight
    expect(t.ids(2)).toEqual([b2]);
  });

  it('A5 → A6 ACK: removed from pending_reacts, no resend, +1 stays', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 5 }] });
    expect(t.lane.state(id)).toBe('A6');
    expect(t.stored()).toEqual([]);
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]);
    expect(t.revs.size).toBe(0); // the ACK saved nothing
    t.clock.advance(ACK_TIMEOUT_MS * 10);
    expect(t.sent).toHaveLength(1);
  });

  it('A6 → A7 my REACT saved (rev ≥ ack rev): +1 removed', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 5 }] });
    t.save(7, 100, 4); // someone else's older event: not mine yet
    expect(t.lane.state(id)).toBe('A6');
    expect(t.lane.overlay(7, K100)).toHaveLength(1);
    t.save(7, 100, 5, [id]);
    expect(t.statesOf(id)).toEqual(['A2', 'A4', 'A5', 'A6', 'A7', 'A0']);
    expect(t.lane.state(id)).toBeUndefined();
    expect(t.lane.overlay(7, K100)).toEqual([]);
  });

  it('A5 → A7 my event before ACK: saved + removed from pending, +1 removed by client_react_id', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    const other = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.save(7, 100, 9, [id]); // push beat the ACK
    expect(t.statesOf(id)).toEqual(['A2', 'A4', 'A5', 'A7', 'A0']);
    expect(t.stored()).toEqual([other]);
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]); // only `other` (no +2)
  });

  it('late ACK after A7 is a no-op', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.save(7, 100, 9, [id]);
    const changes = t.changes.length;
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 9 }] });
    expect(t.lane.state(id)).toBeUndefined();
    expect(t.lane.overlay(7, K100)).toEqual([]);
    expect(t.changes).toHaveLength(changes);
    expect(t.stored()).toEqual([]);
    // The ACK still frees the chat's slot.
    const next = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.ids(1)).toEqual([next]);
  });

  describe('A5 → A5b: tap stays, same id', () => {
    const inFlight = () => {
      const t = setup();
      t.lane.caughtUp();
      const id = t.lane.tap(heart);
      t.clock.advance(REACT_FLUSH_MS);
      expect(t.lane.state(id)).toBe('A5');
      return { t, id };
    };
    const staysAndResends = (t: ReturnType<typeof setup>, id: string, after: number) => {
      expect(t.lane.state(id)).toBe('A5b');
      expect(t.stored()).toEqual([id]);
      expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]);
      t.clock.advance(after - 1);
      expect(t.sent).toHaveLength(1);
      t.clock.advance(1);
      expect(t.sent).toHaveLength(2);
      expect(t.ids(1)).toEqual([id]);
      expect(t.lane.state(id)).toBe('A5');
    };

    it('no ACK in 10 s → resend after 1 s, then 2, 5, 10, 30, 30 (never failed)', () => {
      const { t, id } = inFlight();
      t.clock.advance(ACK_TIMEOUT_MS);
      staysAndResends(t, id, RESEND_LADDER[0]!);
      for (const [i, wait] of [...RESEND_LADDER.slice(1), 30_000].entries()) {
        t.clock.advance(ACK_TIMEOUT_MS);
        expect(t.lane.state(id)).toBe('A5b');
        t.clock.advance(wait - 1);
        expect(t.sent).toHaveLength(2 + i);
        t.clock.advance(1);
        expect(t.sent).toHaveLength(3 + i);
        expect(t.ids(2 + i)).toEqual([id]);
      }
    });

    it('server error (retry) → resend same id after 1 s', () => {
      const { t, id } = inFlight();
      t.lane.ack(7, { status: 'retry', items: [] });
      staysAndResends(t, id, RESEND_LADDER[0]!);
    });

    it('RATE_LIMITED → resend same id after retry_after', () => {
      const { t, id } = inFlight();
      t.lane.ack(7, { status: 'rate_limited', retryAfterMs: 750, items: [] });
      staysAndResends(t, id, 750);
    });

    it('no network → waits, nothing sent while offline', () => {
      const { t, id } = inFlight();
      t.lane.offline();
      expect(t.lane.state(id)).toBe('A5b');
      expect(t.stored()).toEqual([id]);
      t.clock.advance(ACK_TIMEOUT_MS * 20);
      expect(t.sent).toHaveLength(1);
    });

    it('an item missing from the ACK stays and resends with the same id', () => {
      const t = setup();
      t.lane.caughtUp();
      const a = t.lane.tap(heart);
      const b = t.lane.tap(heart);
      t.clock.advance(REACT_FLUSH_MS);
      t.lane.ack(7, { items: [{ clientReactId: a, status: 'ok', rev: 1 }] });
      expect(t.lane.state(b)).toBe('A5b');
      t.clock.advance(RESEND_LADDER[0]!);
      expect(t.ids(1)).toEqual([b]);
    });
  });

  it('A5b older than 1 day → dropped', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.offline();
    t.clock.advance(PENDING_REACT_TTL_MS);
    t.lane.online();
    t.lane.caughtUp();
    expect(t.sent).toHaveLength(1);
    expect(t.lane.state(id)).toBeUndefined();
    expect(t.statesOf(id).at(-1)).toBe('A0');
    expect(t.stored()).toEqual([]);
    expect(t.lane.overlay(7, K100)).toEqual([]);
  });

  it('A4 → A5b offline: queued taps and taps made offline stay in pending_reacts, nothing sent', () => {
    const t = setup();
    t.lane.caughtUp();
    const first = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    const queued = t.lane.tap(heart); // waits behind the in-flight batch
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.lane.state(queued)).toBe('A4');
    t.lane.offline();
    expect(t.statesOf(queued)).toEqual(['A2', 'A4', 'A5b']);
    expect(t.lane.state(first)).toBe('A5b');
    const offlineTap = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.statesOf(offlineTap)).toEqual(['A2', 'A4', 'A5b']);
    expect(t.stored()).toEqual([first, queued, offlineTap]);
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 3 }]);
    t.clock.advance(ACK_TIMEOUT_MS * 20);
    expect(t.sent).toHaveLength(1);
  });

  it('A5b → A4 reconnect: getDifference first, then A4 → A5 in tap order with the same ids', () => {
    const t = setup();
    t.lane.caughtUp();
    const a = t.lane.tap(heart);
    const b = t.lane.tap({ ...heart, reactKey: 'laugh' });
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.offline();
    const c = t.lane.tap(heart); // tapped while offline: saved, waits
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.lane.state(c)).toBe('A5b');
    expect(t.stored()).toEqual([a, b, c]);
    t.lane.online();
    t.clock.advance(ACK_TIMEOUT_MS * 5); // getDifference still running
    expect(t.sent).toHaveLength(1);
    t.lane.caughtUp();
    expect(t.sent).toHaveLength(2);
    expect(t.ids(1)).toEqual([a, b, c]);
    expect(t.statesOf(a)).toEqual(['A2', 'A4', 'A5', 'A5b', 'A4', 'A5']);
    expect(t.statesOf(c)).toEqual(['A2', 'A4', 'A5b', 'A4', 'A5']);
  });

  it('A5 → A6\' REJECTED: +1 and tap removed, screen = DB', () => {
    const t = setup();
    t.lane.caughtUp();
    const bad = t.lane.tap(heart);
    const good = t.lane.tap({ ...heart, reactKey: 'laugh' });
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.ack(7, { items: [{ clientReactId: bad, status: 'rejected' }, { clientReactId: good, status: 'ok', rev: 3 }] });
    expect(t.statesOf(bad).slice(0, 4)).toEqual(['A2', 'A4', 'A5', "A6'"]);
    expect(t.lane.state(bad)).toBeUndefined();
    expect(t.stored()).toEqual([]);
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'laugh', op: 'add', delta: 1 }]);
    expect(t.revs.size).toBe(0); // no rollback: the DB never changed
  });

  it('A6\' → A7 +1 removed: screen = DB, the message is redrawn', () => {
    const t = setup();
    t.lane.caughtUp();
    const bad = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.ack(7, { items: [{ clientReactId: bad, status: 'rejected' }] });
    expect(t.statesOf(bad)).toEqual(['A2', 'A4', 'A5', "A6'", 'A7', 'A0']);
    expect(t.lane.overlay(7, K100)).toEqual([]);
    expect(t.lane.sendingMark(7, K100)).toBe(false);
    expect(t.changes.at(-1)).toBe(`7|${K100}`);
    expect(t.stored()).toEqual([]);
  });

  it('A7 → A0 back to idle: the tap is gone and a new tap on the same pill starts fresh', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.save(7, 100, 3, [id]);
    expect(t.statesOf(id).slice(-2)).toEqual(['A7', 'A0']);
    expect(t.lane.state(id)).toBeUndefined();
    expect(t.lane.overlay(7, K100)).toEqual([]);
    const again = t.lane.tap(heart);
    expect(again).not.toBe(id);
    expect(t.lane.state(again)).toBe('A2');
    expect(t.lane.overlay(7, K100)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]);
  });

  it('(start) → A8 → A4 pending not empty: no +1, sendingMark true, resend same ids in tap order after caughtUp → A5', () => {
    const storage = memoryStorage();
    const clock = fakeClock();
    const before = createPendingReacts(storage, KEY);
    before.put({ clientReactId: 'old-1', convId: 7, serverId: 100, reactKey: 'heart', op: 'add', at: START - 3_000 });
    before.put({ clientReactId: 'old-2', convId: 8, serverId: 200, reactKey: 'heart', op: 'add', at: START - 2_000 });
    before.put({ clientReactId: 'old-3', convId: 7, serverId: 100, reactKey: null, op: 'clear', at: START - 1_000 });
    before.put({ clientReactId: 'stale', convId: 7, serverId: 100, reactKey: 'heart', op: 'add', at: START - PENDING_REACT_TTL_MS - 1 });
    const t = setup(storage, clock);
    t.lane.restart();
    expect(t.lane.state('old-1')).toBe('A8');
    expect(t.lane.state('stale')).toBeUndefined(); // older than 1 day: dropped
    expect(t.lane.overlay(7, K100)).toEqual([]); // no +1 for old taps
    expect(t.lane.sendingMark(7, K100)).toBe(true);
    expect(t.lane.sendingMark(8, reactMsgKey(200))).toBe(true);
    expect(t.changes).toEqual(expect.arrayContaining([`7|${K100}`, `8|${reactMsgKey(200)}`]));
    clock.advance(ACK_TIMEOUT_MS);
    expect(t.sent).toEqual([]); // getDifference first
    // getDifference brought old-3's event (the server had it): it is done, not resent.
    t.save(7, 100, 4, ['old-3']);
    t.lane.caughtUp();
    expect(t.sent.map((s) => [s.convId, s.items.map((i) => i.clientReactId)])).toEqual([
      [7, ['old-1']],
      [8, ['old-2']],
    ]);
    expect(t.statesOf('old-1')).toEqual(['A8', 'A4', 'A5']);
    expect(t.statesOf('old-3')).toEqual(['A8', 'A7', 'A0']);
    expect(t.lane.overlay(7, K100)).toEqual([]);
    // "sending…" stays until my event is saved.
    t.lane.ack(7, { items: [{ clientReactId: 'old-1', status: 'ok', rev: 6 }] });
    expect(t.lane.sendingMark(7, K100)).toBe(true);
    t.save(7, 100, 6);
    expect(t.lane.sendingMark(7, K100)).toBe(false);
    expect(t.stored()).toEqual(['old-2']);
  });

  it('A8 → A4 when restart comes after the lane is already caught up: sent at once, still no +1', () => {
    const storage = memoryStorage();
    createPendingReacts(storage, KEY).put({ clientReactId: 'old-1', convId: 7, serverId: 100, reactKey: 'heart', op: 'add', at: START - 1_000 });
    const t = setup(storage);
    t.lane.caughtUp();
    t.lane.restart();
    expect(t.statesOf('old-1')).toEqual(['A8', 'A4', 'A5']);
    expect(t.ids(0)).toEqual(['old-1']);
    expect(t.lane.overlay(7, K100)).toEqual([]);
    expect(t.lane.sendingMark(7, K100)).toBe(true);
  });

  it('F7: tap on a message with server_id NULL stays A4 until messageAcked', () => {
    const t = setup();
    t.lane.caughtUp();
    const gated = t.lane.tap({ convId: 7, serverId: null, clientMsgId: 'c-1', reactKey: 'heart', op: 'add' });
    const free = t.lane.tap(heart);
    const key = reactMsgKey(null, 'c-1');
    expect(t.lane.overlay(7, key)).toEqual([{ reactKey: 'heart', op: 'add', delta: 1 }]);
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.ids(0)).toEqual([free]);
    t.lane.ack(7, { items: [{ clientReactId: free, status: 'ok', rev: 1 }] });
    t.clock.advance(ACK_TIMEOUT_MS * 10);
    expect(t.sent).toHaveLength(1);
    expect(t.lane.state(gated)).toBe('A4');
    expect(t.stored()).toEqual([gated]);
    t.lane.messageAcked('c-1', 901);
    expect(createPendingReacts(t.storage, KEY).load(t.clock.now())[0]!.serverId).toBe(901);
    t.clock.advance(REACT_FLUSH_MS);
    expect(t.sent[1]!.items).toEqual([expect.objectContaining({ clientReactId: gated, serverId: 901, clientMsgId: 'c-1' })]);
    // The overlay stays under the same row key (my row keeps its clientMsgId).
    expect(t.lane.overlay(7, key)).toHaveLength(1);
  });

  it('D1: +1 removed when saved reaction_rev ≥ ack rev even if the op list is missing (getDifference join)', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 5 }] });
    t.save(7, 100, 7); // a later event, no op list
    expect(t.lane.state(id)).toBeUndefined();
    expect(t.lane.overlay(7, K100)).toEqual([]);
  });

  it('D1: ACK of a seen id whose rev is already saved → A7 at once (lost-ACK resend)', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS);
    t.revs.set('7:100', 5); // the DB already holds rev 5 (my event came while the ACK was lost)
    t.clock.advance(ACK_TIMEOUT_MS + RESEND_LADDER[0]!);
    expect(t.ids(1)).toEqual([id]);
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 5 }] }); // seen id → original rev
    expect(t.statesOf(id).slice(-3)).toEqual(['A6', 'A7', 'A0']);
    expect(t.lane.overlay(7, K100)).toEqual([]);
  });

  it('a late ACK after the 10 s timeout still settles the tap (no resend)', () => {
    const t = setup();
    t.lane.caughtUp();
    const id = t.lane.tap(heart);
    t.clock.advance(REACT_FLUSH_MS + ACK_TIMEOUT_MS);
    expect(t.lane.state(id)).toBe('A5b');
    t.lane.ack(7, { items: [{ clientReactId: id, status: 'ok', rev: 2 }] });
    expect(t.lane.state(id)).toBe('A6');
    t.clock.advance(RESEND_LADDER.at(-1)! * 2);
    expect(t.sent).toHaveLength(1);
  });
});
