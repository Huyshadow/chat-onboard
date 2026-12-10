import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../../../src/chat/application/engine/backoff';
import { AHEAD_MAX, createInboundQueue, FAR_GAP, GAP_MS, type Update } from '../../../src/chat/application/engine/inbound-queue';
import type { StoredMessage } from '../../../src/shared/domain/chat-domain';

const RANDOM = 0.9;

function msg(convId: number, serverId: number): StoredMessage {
  return { convId, serverId, serverMsgId: `m${serverId}`, sender: 'bob', body: `#${serverId}`, ts: serverId };
}

/** A message update; its conv's server_id equals `serverId`. */
function upd(pts: number, convId = 7, serverId = pts, ptsCount = 1): Update {
  return { pts, ptsCount, kind: 'message', convId, serverId, message: msg(convId, serverId) };
}

interface Applied { pts: number[]; newPts: number }

function setup(pts: number, results: (boolean | Promise<boolean> | (() => Promise<boolean>))[] = []) {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const applied: Applied[] = [];
  const differences: { pts: number; at: number }[] = [];
  const caughtUp: number[] = [];
  const gapClosed: number[] = [];
  const queue = createInboundQueue({
    apply: (updates, newPts) => {
      applied.push({ pts: updates.map((u) => u.pts), newPts });
      const result = results.length > 0 ? results.shift()! : true;
      return typeof result === 'function' ? result() : Promise.resolve(result);
    },
    getDifference: (from) => { differences.push({ pts: from, at: now }); },
    onCaughtUp: () => { caughtUp.push(now); },
    onGapClosed: () => { gapClosed.push(now); },
    schedule: (fn, ms) => {
      const timer = { at: now + ms, fn, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    random: () => RANDOM,
  }, pts);
  function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.live = false;
      next.fn();
    }
    now = end;
  }
  return { queue, applied, differences, caughtUp, gapClosed, advance };
}

describe('inbound queue', () => {
  it('dup is dropped', async () => {
    const { queue, applied } = setup(100);
    await queue.push([upd(100)]);
    expect(applied).toEqual([]);
    expect(queue.pts).toBe(100);
  });

  it('next applies and moves pts', async () => {
    const { queue, applied } = setup(100);
    await queue.push([{ ...upd(103, 7, 42, 3), message: undefined }, upd(104, 7, 41)]);
    expect(applied).toHaveLength(1);
    expect(applied[0]!.newPts).toBe(104);
    expect(queue.pts).toBe(104);
    expect(queue.gapOpen).toBe(false);
  });

  it('next with pts_count 3 moves pts by 3', async () => {
    const { queue, applied } = setup(100);
    await queue.push([upd(103, 7, 42, 3)]);
    expect(applied).toEqual([{ pts: [103], newPts: 103 }]);
    expect(queue.pts).toBe(103);
  });

  it('gap applies now, pts stays, getDifference after 500 ms', async () => {
    const { queue, applied, differences, advance } = setup(104);
    await queue.push([upd(106)]);
    expect(applied).toEqual([{ pts: [106], newPts: 104 }]);
    expect(queue.pts).toBe(104);
    expect(queue.gapOpen).toBe(true);
    advance(GAP_MS - 1);
    expect(differences).toEqual([]);
    advance(1);
    expect(differences).toEqual([{ pts: 104, at: GAP_MS }]);
  });

  it('gap filled before 500 ms cancels the timer', async () => {
    const { queue, differences, advance } = setup(104);
    await queue.push([upd(106)]);
    advance(200);
    await queue.push([upd(105)]);
    expect(queue.pts).toBe(106);
    advance(GAP_MS * 4);
    expect(differences).toEqual([]);
  });

  it('≥ 20 missing → getDifference now', async () => {
    const { queue, differences } = setup(100);
    await queue.push([upd(100 + FAR_GAP + 5)]);
    expect(differences).toEqual([{ pts: 100, at: 0 }]);
  });

  it('a contiguous batch that ends ≥ 20 ahead is not a gap', async () => {
    const { queue, differences, advance } = setup(100);
    await queue.push(Array.from({ length: 25 }, (_, i) => upd(101 + i)));
    expect(queue.pts).toBe(125);
    advance(GAP_MS);
    expect(differences).toEqual([]);
  });

  it('one getDifference at a time', async () => {
    const { queue, differences, advance } = setup(100);
    queue.trigger('login');
    queue.trigger('front');
    await queue.push([upd(103)]);
    advance(GAP_MS * 4);
    expect(differences).toEqual([{ pts: 100, at: 0 }]);
    await queue.difference({ updates: [upd(101), upd(102)], pts: 102, more: false });
    // The second trigger is coalesced into one follow-up call from the new pts.
    expect(differences.map((d) => d.pts)).toEqual([100, 103]);
    await queue.difference({ updates: [], pts: 103, more: false });
    advance(GAP_MS * 4);
    expect(differences).toHaveLength(2);
  });

  it('difference with more → asks again from page pts', async () => {
    const { queue, applied, differences } = setup(100);
    queue.trigger('reconnect');
    await queue.difference({ updates: [upd(101), upd(102)], pts: 102, more: true });
    expect(differences.map((d) => d.pts)).toEqual([100, 102]);
    await queue.difference({ updates: [upd(103)], pts: 103, more: false });
    expect(differences).toHaveLength(2);
    expect(applied.map((a) => a.newPts)).toEqual([102, 103]);
    expect(queue.pts).toBe(103);
  });

  it('page below current pts never moves pts back', async () => {
    const { queue, applied } = setup(100);
    await queue.push([upd(101), upd(102), upd(103)]);
    queue.trigger('reconnect');
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(queue.pts).toBe(103);
    expect(applied).toHaveLength(1);
  });

  it('save failure keeps pts and retries with backoff', async () => {
    const { queue, differences, advance } = setup(100, [false, false]);
    await queue.push([upd(101)]);
    expect(queue.pts).toBe(100);
    const first = backoffDelay(0, () => RANDOM);
    advance(first - 1);
    expect(differences).toEqual([]);
    advance(1);
    expect(differences).toEqual([{ pts: 100, at: first }]);
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(queue.pts).toBe(100);
    const second = backoffDelay(1, () => RANDOM);
    advance(second - 1);
    expect(differences).toHaveLength(1);
    advance(1);
    expect(differences[1]).toEqual({ pts: 100, at: first + second });
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(queue.pts).toBe(101);
  });

  it('a successful save resets the backoff', async () => {
    const { queue, differences, advance } = setup(100, [false, true, false]);
    await queue.push([upd(101)]);
    advance(backoffDelay(0, () => RANDOM));
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(queue.pts).toBe(101);
    await queue.push([upd(102)]);
    const before = differences.length;
    advance(backoffDelay(0, () => RANDOM));
    expect(differences.length).toBe(before + 1);
    expect(differences.at(-1)!.pts).toBe(101);
  });

  it('getDifference failure retries with backoff', async () => {
    const { queue, differences, advance } = setup(100);
    queue.trigger('reconnect');
    queue.differenceFailed();
    advance(backoffDelay(0, () => RANDOM) - 1);
    expect(differences).toHaveLength(1);
    advance(1);
    expect(differences).toHaveLength(2);
    queue.differenceFailed();
    advance(backoffDelay(1, () => RANDOM));
    expect(differences.map((d) => d.pts)).toEqual([100, 100, 100]);
  });

  it('failed save rewinds and refetches', async () => {
    // apply(106) fails while apply(107) is queued → 106 is not lost.
    let fail!: (ok: boolean) => void;
    const slow = new Promise<boolean>((resolve) => { fail = resolve; });
    const { queue, applied, differences, advance } = setup(105, [slow]);
    const p106 = queue.push([upd(106, 7, 20)]);
    const p107 = queue.push([upd(107, 7, 21)]);
    fail(false);
    await Promise.all([p106, p107]);
    expect(queue.pts).toBe(105);
    // 107 is applied as a gap against the rewound pts, never past it.
    expect(applied[1]).toEqual({ pts: [107], newPts: 105 });
    expect(queue.gapOpen).toBe(true);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences.map((d) => d.pts)).toEqual([105]);
    await queue.difference({ updates: [upd(106, 7, 20), upd(107, 7, 21)], pts: 107, more: false });
    expect(applied[2]).toEqual({ pts: [106], newPts: 107 });
    expect(queue.pts).toBe(107);
    expect(queue.gapOpen).toBe(false);
  });

  it('a gap stays open until the hole fills, then closes once', async () => {
    const { queue, applied, gapClosed } = setup(104);
    await queue.push([upd(106, 7, 31)]);
    expect(queue.gapOpen).toBe(true);
    expect(gapClosed).toEqual([]);
    await queue.push([upd(105, 7, 30)]);
    expect(applied[1]).toEqual({ pts: [105], newPts: 106 });
    expect(queue.gapOpen).toBe(false);
    expect(gapClosed).toHaveLength(1);
  });

  it('push during getDifference applies once', async () => {
    const { queue, applied } = setup(100);
    queue.trigger('sync_needed');
    await queue.push([upd(102)]);
    await queue.difference({ updates: [upd(101), upd(102), upd(103)], pts: 103, more: false });
    await queue.push([upd(103)]);
    expect(applied.flatMap((a) => a.pts)).toEqual([102, 101, 103]);
    expect(queue.pts).toBe(103);
  });

  it('an empty difference page resets the backoff', async () => {
    const { queue, differences, advance } = setup(100, [false, false]);
    await queue.push([upd(101)]);
    advance(backoffDelay(0, () => RANDOM));
    queue.differenceFailed();
    advance(backoffDelay(1, () => RANDOM));
    expect(differences).toHaveLength(2);
    await queue.difference({ updates: [], pts: 100, more: false });
    await queue.push([upd(101)]);
    const at = backoffDelay(0, () => RANDOM) + backoffDelay(1, () => RANDOM);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences.at(-1)).toEqual({ pts: 100, at: at + backoffDelay(0, () => RANDOM) });
  });

  it('the gap timer restarts when a newer hole becomes the lowest', async () => {
    const { queue, differences, advance } = setup(100);
    await queue.push([upd(102)]);
    advance(400);
    await queue.push([upd(101), upd(104)]);
    expect(queue.pts).toBe(102);
    advance(GAP_MS - 1);
    expect(differences).toEqual([]);
    advance(1);
    expect(differences).toEqual([{ pts: 102, at: 400 + GAP_MS }]);
  });

  it('a hole that stays open keeps its first deadline', async () => {
    const { queue, differences, advance } = setup(100);
    await queue.push([upd(105)]);
    advance(300);
    await queue.push([upd(101)]);
    await queue.push([upd(103)]);
    advance(GAP_MS - 300);
    expect(differences).toEqual([{ pts: 101, at: GAP_MS }]);
  });

  it('steady 200 ms reordering never asks for a difference', async () => {
    const { queue, differences, advance } = setup(100);
    await queue.push([upd(102)]);
    for (let k = 0; k < 10; k++) {
      advance(200);
      await queue.push([upd(101 + 2 * k), upd(104 + 2 * k)]);
    }
    advance(200);
    await queue.push([upd(121)]);
    expect(queue.pts).toBe(122);
    advance(GAP_MS * 4);
    expect(differences).toEqual([]);
  });

  it('far gap uses the incoming update: missing = pts − pts_count − my pts', async () => {
    const { queue, differences } = setup(100);
    await queue.push([upd(102)]);
    expect(differences).toEqual([]);
    await queue.push([upd(130)]);
    expect(differences).toEqual([{ pts: 100, at: 0 }]);
  });

  it('19 missing waits for the timer, 20 missing asks now', async () => {
    const near = setup(100);
    await near.queue.push([upd(100 + FAR_GAP)]);
    expect(near.differences).toEqual([]);
    near.advance(GAP_MS);
    expect(near.differences).toEqual([{ pts: 100, at: GAP_MS }]);

    const far = setup(100);
    await far.queue.push([upd(100 + FAR_GAP + 1)]);
    expect(far.differences).toEqual([{ pts: 100, at: 0 }]);
  });

  it('a hole holds every conversation: the gap stays open across chats until it fills', async () => {
    const { queue, applied, gapClosed } = setup(100);
    await queue.push([upd(102, 8, 50)]);
    expect(queue.gapOpen).toBe(true);
    await queue.push([upd(103, 7, 60)]);
    expect(applied[1]!.newPts).toBe(100);
    expect(queue.gapOpen).toBe(true);
    await queue.push([upd(101, 9, 70)]);
    expect(applied[2]).toEqual({ pts: [101], newPts: 103 });
    expect(queue.gapOpen).toBe(false);
    expect(gapClosed).toHaveLength(1);
  });

  it('a rejected apply is a failed save', async () => {
    const { queue, differences, advance } = setup(100, [() => Promise.reject(new Error('io'))]);
    await queue.push([upd(101)]);
    expect(queue.pts).toBe(100);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences).toEqual([{ pts: 100, at: backoffDelay(0, () => RANDOM) }]);
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(queue.pts).toBe(101);
  });

  it('a page save that fails while a getDifference runs retries with backoff', async () => {
    const { queue, differences, caughtUp, advance } = setup(100, [false]);
    queue.trigger('login');
    await queue.difference({ updates: [upd(101)], pts: 101, more: true });
    expect(differences).toHaveLength(1);
    queue.trigger('reconnect');
    expect(differences).toHaveLength(1);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences.map((d) => d.pts)).toEqual([100, 100]);
    expect(caughtUp).toEqual([]);
  });

  it('a push that fails while a getDifference runs asks again when it ends', async () => {
    const { queue, differences, caughtUp } = setup(100, [false]);
    queue.trigger('login');
    await queue.push([upd(101)]);
    expect(differences).toHaveLength(1);
    await queue.difference({ updates: [], pts: 100, more: false });
    expect(differences.map((d) => d.pts)).toEqual([100, 100]);
    expect(caughtUp).toEqual([]);
  });

  it('no trigger skips a backoff after a failed save', async () => {
    const { queue, differences, advance } = setup(100, [false]);
    await queue.push([upd(101)]);
    queue.trigger('front');
    queue.trigger('reconnect');
    queue.trigger('login');
    expect(differences).toEqual([]);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences).toHaveLength(1);
  });

  it('reconnect or login skips a network backoff, other triggers wait', async () => {
    const { queue, differences, advance } = setup(100);
    queue.trigger('login');
    queue.differenceFailed();
    queue.trigger('front');
    queue.trigger('idle');
    expect(differences).toHaveLength(1);
    queue.trigger('reconnect');
    expect(differences).toHaveLength(2);
    advance(BACKOFF_WAIT_ALL);
    expect(differences).toHaveLength(2);
    queue.differenceFailed();
    queue.trigger('login');
    expect(differences).toHaveLength(3);
  });

  it('Retry-After stretches the wait after a failed getDifference', async () => {
    const { queue, differences, advance } = setup(100);
    queue.trigger('reconnect');
    queue.differenceFailed(5_000);
    advance(4_999);
    expect(differences).toHaveLength(1);
    advance(1);
    expect(differences.at(-1)).toEqual({ pts: 100, at: 5_000 });
    queue.differenceFailed(10);
    advance(backoffDelay(1, () => RANDOM));
    expect(differences.at(-1)).toEqual({ pts: 100, at: 5_000 + backoffDelay(1, () => RANDOM) });
  });

  it(`${AHEAD_MAX} applied-ahead updates drop the map and ask now`, async () => {
    const { queue, applied, differences } = setup(100);
    queue.trigger('login');
    queue.differenceFailed();
    await queue.push(Array.from({ length: AHEAD_MAX - 1 }, (_, i) => upd(102 + 2 * i)));
    expect(differences).toHaveLength(1);
    await queue.push([upd(102 + 2 * (AHEAD_MAX - 1))]);
    expect(differences).toEqual([{ pts: 100, at: 0 }, { pts: 100, at: 0 }]);
    // The map is gone: filling 101 no longer passes 102.
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    expect(applied.at(-1)).toEqual({ pts: [101], newPts: 101 });
    // The dropped updates are saved above the hole, so the gap stays open until pts passes them.
    expect(queue.gapOpen).toBe(true);
  });

  it('caught up fires when a loop ends with no hole and no follow-up', async () => {
    const { queue, caughtUp } = setup(100);
    queue.trigger('login');
    await queue.difference({ updates: [upd(101)], pts: 101, more: true });
    expect(caughtUp).toEqual([]);
    queue.trigger('front');
    await queue.difference({ updates: [upd(102)], pts: 102, more: false });
    expect(caughtUp).toEqual([]);
    await queue.push([upd(104)]);
    await queue.difference({ updates: [], pts: 102, more: false });
    expect(caughtUp).toEqual([]);
    queue.trigger('reconnect');
    await queue.difference({ updates: [upd(103), upd(104)], pts: 104, more: false });
    expect(caughtUp).toEqual([0]);
  });

  it('caught up is owed when a push fills the hole a loop left', async () => {
    const { queue, differences, caughtUp, advance } = setup(100);
    queue.trigger('login');
    await queue.push([upd(112)]);
    await queue.difference({ updates: Array.from({ length: 10 }, (_, i) => upd(101 + i)), pts: 110, more: false });
    expect(caughtUp).toEqual([]);
    advance(100);
    await queue.push([upd(111)]);
    expect(queue.pts).toBe(112);
    expect(caughtUp).toEqual([100]);
    advance(GAP_MS * 4);
    expect(differences).toHaveLength(1);
    expect(caughtUp).toEqual([100]);
  });

  it('a rewind clears the owed caught up; the new loop fires it', async () => {
    const { queue, differences, caughtUp, advance } = setup(100, [true, true, false]);
    queue.trigger('login');
    await queue.push([upd(103)]);
    await queue.difference({ updates: [upd(101)], pts: 101, more: false });
    await queue.push([upd(102)]);
    expect(caughtUp).toEqual([]);
    advance(backoffDelay(0, () => RANDOM));
    expect(differences).toHaveLength(2);
    await queue.difference({ updates: [upd(102), upd(103)], pts: 103, more: false });
    expect(caughtUp).toEqual([backoffDelay(0, () => RANDOM)]);
  });

  it('reconnect does not skip a 429 Retry-After wait', async () => {
    const { queue, differences, advance } = setup(100);
    queue.trigger('reconnect');
    queue.differenceFailed(30_000);
    advance(1_000);
    queue.trigger('reconnect');
    queue.trigger('login');
    expect(differences).toHaveLength(1);
    advance(28_999);
    expect(differences).toHaveLength(1);
    advance(1);
    expect(differences.at(-1)).toEqual({ pts: 100, at: 30_000 });
  });

  it('a far push during a catch-up adds no fetch; caught up fires after the last page', async () => {
    const { queue, differences, caughtUp, advance } = setup(100);
    queue.trigger('login');
    await queue.difference({ updates: Array.from({ length: 20 }, (_, i) => upd(101 + i)), pts: 120, more: true });
    await queue.push([upd(145)]);
    await queue.difference({ updates: Array.from({ length: 25 }, (_, i) => upd(121 + i)), pts: 145, more: false });
    expect(differences.map((d) => d.pts)).toEqual([100, 120]);
    expect(caughtUp).toEqual([0]);
    advance(GAP_MS * 4);
    expect(differences).toHaveLength(2);
  });

  it('a far hole left when a loop ends asks now, not after the timer', async () => {
    const { queue, differences, caughtUp } = setup(100);
    queue.trigger('login');
    await queue.push([upd(145)]);
    await queue.difference({ updates: Array.from({ length: 20 }, (_, i) => upd(101 + i)), pts: 120, more: false });
    expect(differences.map((d) => d.pts)).toEqual([100, 120]);
    expect(caughtUp).toEqual([]);
  });
});

const BACKOFF_WAIT_ALL = 60_000;
