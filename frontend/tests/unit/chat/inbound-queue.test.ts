import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../../../src/chat/application/backoff';
import { createInboundQueue, FAR_GAP, GAP_MS, type Update } from '../../../src/chat/application/inbound-queue';
import type { StoredMessage } from '../../../src/shared/domain/chat-domain';

const RANDOM = 0.9;

function msg(convId: number, serverId: number): StoredMessage {
  return { convId, serverId, serverMsgId: `m${serverId}`, sender: 'bob', body: `#${serverId}`, ts: serverId };
}

/** A message update; its conv's server_id equals `serverId`. */
function upd(pts: number, convId = 7, serverId = pts, ptsCount = 1): Update {
  return { pts, ptsCount, kind: 'message', convId, serverId, message: msg(convId, serverId) };
}

interface Applied { pts: number[]; newPts: number; syncedIds: Map<number, number> }

function setup(pts: number, results: (boolean | Promise<boolean>)[] = []) {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const applied: Applied[] = [];
  const differences: { pts: number; at: number }[] = [];
  const queue = createInboundQueue({
    apply: (updates, newPts, syncedIds) => {
      applied.push({ pts: updates.map((u) => u.pts), newPts, syncedIds: new Map(syncedIds) });
      return Promise.resolve(results.length > 0 ? results.shift()! : true);
    },
    getDifference: (from) => { differences.push({ pts: from, at: now }); },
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
  return { queue, applied, differences, advance };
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
    expect(applied[0]!.syncedIds).toEqual(new Map([[7, 42]]));
    expect(queue.pts).toBe(104);
  });

  it('next with pts_count 3 moves pts by 3', async () => {
    const { queue, applied } = setup(100);
    await queue.push([upd(103, 7, 42, 3)]);
    expect(applied).toEqual([{ pts: [103], newPts: 103, syncedIds: new Map([[7, 42]]) }]);
    expect(queue.pts).toBe(103);
  });

  it('gap applies now, pts stays, getDifference after 500 ms', async () => {
    const { queue, applied, differences, advance } = setup(104);
    await queue.push([upd(106)]);
    expect(applied).toEqual([{ pts: [106], newPts: 104, syncedIds: new Map() }]);
    expect(queue.pts).toBe(104);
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
    expect(applied[1]).toEqual({ pts: [107], newPts: 105, syncedIds: new Map() });
    advance(backoffDelay(0, () => RANDOM));
    expect(differences.map((d) => d.pts)).toEqual([105]);
    await queue.difference({ updates: [upd(106, 7, 20), upd(107, 7, 21)], pts: 107, more: false });
    expect(applied[2]).toEqual({ pts: [106], newPts: 107, syncedIds: new Map([[7, 21]]) });
    expect(queue.pts).toBe(107);
  });

  it('synced_id never skips a gap', async () => {
    const { queue, applied } = setup(104);
    await queue.push([upd(106, 7, 31)]);
    expect(applied[0]!.syncedIds.has(7)).toBe(false);
    await queue.push([upd(105, 7, 30)]);
    expect(applied[1]).toEqual({ pts: [105], newPts: 106, syncedIds: new Map([[7, 31]]) });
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
});
