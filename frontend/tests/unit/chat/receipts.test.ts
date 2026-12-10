import { describe, expect, it } from 'vitest';
import { createReceipts, DELIVERED_BATCH_MS, DELIVERED_MAX_CHATS, READ_DEBOUNCE_MS, type ReceiptsDeps } from '../../../src/chat/application/engine/receipts';
import type { ReceiptRow } from '../../../src/shared/domain/chat-domain';

type Frame = Parameters<ReceiptsDeps['send']>[0];

/** A manual clock: timers fire in time order when the test advances it. */
function setup(initial: ReceiptRow[] = [], online = true) {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const sent: Frame[] = [];
  const saved: ReceiptRow[][] = [];
  const changed: number[] = [];
  // The chat's committed last_msg_id; `gap.open` is a pts gap (or the first catch-up still running): receipts are held.
  const last = new Map<number, number>();
  const gap = { open: false };
  const r = createReceipts({
    send: (f) => sent.push(f),
    limit: (c) => (gap.open ? null : last.get(c) ?? 0),
    save: (rows) => saved.push(rows),
    changed: (c) => changed.push(c),
    schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
  }, 'me', initial);
  if (online) r.online();
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      now = due.at;
      due.fn();
    }
    now = end;
  };
  return { r, sent, saved, changed, last, gap, advance };
}
const row = (convId: number, userId: string, deliveredId: number, readId: number, readAt: number | null = null): ReceiptRow => ({ convId, userId, deliveredId, readId, readAt });

describe('receipts module: DELIVERED', () => {
  it('DELIVERED never above committed last_msg_id', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.committed([1]);
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toEqual([{ type: 'delivered', items: [{ convId: 1, upTo: 62 }] }]);
    t.advance(1000);
    expect(t.sent).toHaveLength(1);
  });

  it('gap holds DELIVERED until filled, then one DELIVERED', () => {
    const t = setup();
    // 64 arrived and is saved, 63 is missing: the gap is open, so nothing goes out (F9).
    t.last.set(1, 64);
    t.gap.open = true;
    t.r.committed([1]);
    t.advance(DELIVERED_BATCH_MS * 10);
    expect(t.sent).toEqual([]);
    // getDifference fills 63: the gap closes, DELIVERED goes up to last_msg_id 64 once.
    t.gap.open = false;
    t.r.released();
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toEqual([{ type: 'delivered', items: [{ convId: 1, upTo: 64 }] }]);
    t.r.released();
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('a commit that did not raise last_msg_id sends nothing', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.committed([1]);
    t.advance(DELIVERED_BATCH_MS);
    t.r.committed([1]);
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('one DELIVERED frame for many chats (<= 50, the rest in the next frame)', () => {
    const t = setup();
    const convs = Array.from({ length: DELIVERED_MAX_CHATS + 7 }, (_, i) => i + 1);
    for (const c of convs) t.last.set(c, c * 10);
    t.r.committed(convs);
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toHaveLength(2);
    const [a, b] = t.sent as { type: 'delivered'; items: { convId: number; upTo: number }[] }[];
    expect(a!.items).toHaveLength(DELIVERED_MAX_CHATS);
    expect(b!.items).toHaveLength(7);
    expect([...a!.items, ...b!.items]).toEqual(convs.map((c) => ({ convId: c, upTo: c * 10 })));
  });

  it('a burst of commits inside the batch window is one frame', () => {
    const t = setup();
    t.last.set(1, 5); t.last.set(2, 8);
    t.r.committed([1]);
    t.advance(50);
    t.last.set(1, 6);
    t.r.committed([1, 2]);
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toEqual([{ type: 'delivered', items: [{ convId: 1, upTo: 6 }, { convId: 2, upTo: 8 }] }]);
  });

  it('DELIVERED for all chats after catch-up, now, without the batch timer', () => {
    const t = setup([row(1, 'me', 4, 4), row(2, 'me', 0, 0)]);
    t.last.set(1, 4); t.last.set(2, 9); t.last.set(3, 3);
    t.r.committed([3]);
    t.r.caughtUp();
    expect(t.sent).toEqual([{ type: 'delivered', items: [{ convId: 2, upTo: 9 }, { convId: 3, upTo: 3 }] }]);
    t.advance(DELIVERED_BATCH_MS * 4);
    expect(t.sent).toHaveLength(1);
  });

  it('DELIVERED owed while offline goes once on online', () => {
    const t = setup([], false);
    t.last.set(1, 7);
    t.r.committed([1]);
    t.advance(1000);
    expect(t.sent).toEqual([]);
    t.r.online();
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toEqual([{ type: 'delivered', items: [{ convId: 1, upTo: 7 }] }]);
    t.r.offline();
    t.r.online();
    t.advance(DELIVERED_BATCH_MS);
    expect(t.sent).toHaveLength(1);
  });
});

describe('receipts module: READ', () => {
  it('READ debounced 300 ms: 5 markRead -> 1 READ', () => {
    const t = setup();
    t.last.set(1, 62);
    for (let i = 0; i < 5; i++) { t.r.markRead(1); t.advance(10); }
    expect(t.sent).toEqual([]);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toEqual([{ type: 'read', convId: 1, upTo: 62 }]);
  });

  it('markRead raises my read id at once and returns it; nothing is sent twice for the same id', () => {
    const t = setup();
    t.last.set(1, 62);
    expect(t.r.markRead(1)).toBe(62);
    expect(t.changed).toEqual([1]);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.r.markRead(1)).toBe(62);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toHaveLength(1);
    expect(t.saved.flat().filter((x) => x.userId === 'me')).toEqual([row(1, 'me', 62, 62)]);
  });

  it('READ never past last_msg_id', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.markRead(1);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toEqual([{ type: 'read', convId: 1, upTo: 62 }]);
    expect(t.r.markRead(1)).toBe(62);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('markRead is held while a gap is open, then READ goes once the gap closes', () => {
    const t = setup();
    t.last.set(1, 64); // 64 is saved above a hole at 63
    t.gap.open = true;
    expect(t.r.markRead(1)).toBe(0);
    t.advance(READ_DEBOUNCE_MS * 10);
    expect(t.sent).toEqual([]);
    expect(t.saved).toEqual([]);
    t.gap.open = false;
    expect(t.r.released()).toEqual([1]);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toEqual([{ type: 'read', convId: 1, upTo: 64 }]);
    expect(t.r.released()).toEqual([]);
  });

  it('READ offline is owed and sent once on online', () => {
    const t = setup([], false);
    t.last.set(1, 62);
    t.r.markRead(1);
    t.advance(READ_DEBOUNCE_MS * 3);
    expect(t.sent).toEqual([]);
    t.r.online();
    t.advance(DELIVERED_BATCH_MS + READ_DEBOUNCE_MS);
    expect(t.sent.filter((f) => f.type === 'read')).toEqual([{ type: 'read', convId: 1, upTo: 62 }]);
    t.r.readAcked(1, 62);
    t.r.offline();
    t.r.online();
    t.advance(DELIVERED_BATCH_MS + READ_DEBOUNCE_MS);
    expect(t.sent.filter((f) => f.type === 'read')).toHaveLength(1);
  });

  it('a read implies delivered: no DELIVERED goes for what a READ covered', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.markRead(1);
    t.r.committed([1]);
    t.advance(DELIVERED_BATCH_MS + READ_DEBOUNCE_MS);
    expect(t.sent.filter((f) => f.type === 'delivered')).toEqual([]);
    expect(t.sent.filter((f) => f.type === 'read')).toHaveLength(1);
  });

  it('my read from another device: no READ sent, unread 0', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.myRead(1, 62);
    expect(t.r.markRead(1)).toBe(62);
    t.advance(READ_DEBOUNCE_MS * 2);
    expect(t.sent).toEqual([]);
    expect(t.changed).toContain(1);
    expect(t.saved.flat()).toEqual([row(1, 'me', 62, 62)]);
  });

  it('my read from another device cancels a READ that was waiting for the debounce', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.markRead(1);
    t.r.myRead(1, 70);
    t.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toEqual([]);
  });

  it('READ_ACK keeps the owed READ from being sent again after a reconnect', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.markRead(1);
    t.advance(READ_DEBOUNCE_MS);
    t.r.readAcked(1, 62);
    t.r.offline();
    t.r.online();
    t.advance(READ_DEBOUNCE_MS + DELIVERED_BATCH_MS);
    expect(t.sent.filter((f) => f.type === 'read')).toHaveLength(1);
  });

  it('a READ that was sent but never acked is sent again on reconnect', () => {
    const t = setup();
    t.last.set(1, 62);
    t.r.markRead(1);
    t.advance(READ_DEBOUNCE_MS);
    t.r.offline();
    t.r.online();
    t.advance(READ_DEBOUNCE_MS + DELIVERED_BATCH_MS);
    expect(t.sent.filter((f) => f.type === 'read')).toEqual([{ type: 'read', convId: 1, upTo: 62 }, { type: 'read', convId: 1, upTo: 62 }]);
  });
});

describe('receipts module: the others', () => {
  it('peer receipt older than stored is ignored', () => {
    const t = setup([row(1, 'bob', 60, 60, 100)]);
    t.r.peers([row(1, 'bob', 50, 50, 50)]);
    t.advance(10);
    expect(t.r.members(1)).toEqual([row(1, 'bob', 60, 60, 100)]);
    expect(t.changed).toEqual([]);
    expect(t.saved).toEqual([]);
  });

  it('a late RECEIPT with read 50 after read 60 moves nothing backwards', () => {
    const t = setup();
    t.r.peers([row(1, 'bob', 60, 60, 100)]);
    t.r.peers([row(1, 'bob', 50, 50, 200)]);
    t.advance(10);
    expect(t.r.members(1)).toEqual([row(1, 'bob', 60, 60, 100)]);
  });

  it('peer read implies delivered', () => {
    const t = setup();
    t.r.peers([row(1, 'bob', 3, 9, 77)]);
    expect(t.r.members(1)).toEqual([row(1, 'bob', 9, 9, 77)]);
    expect(t.changed).toEqual([1]);
  });

  it('a null read_at never replaces a real one', () => {
    const t = setup();
    t.r.peers([row(1, 'bob', 5, 5, 100)]);
    t.r.peers([row(1, 'bob', 8, 8, null)]);
    expect(t.r.members(1)).toEqual([row(1, 'bob', 8, 8, 100)]);
  });

  it('peers saved in next flush, grouped', () => {
    const t = setup();
    t.r.peers([row(1, 'bob', 5, 5, 10)]);
    t.r.peers([row(1, 'carol', 4, 2, 20), row(2, 'bob', 1, 0)]);
    t.r.peers([row(1, 'bob', 7, 6, 30)]);
    expect(t.saved).toEqual([]);
    t.advance(1);
    expect(t.saved).toHaveLength(1);
    expect([...t.saved[0]!].sort((a, b) => a.convId - b.convId || a.userId.localeCompare(b.userId))).toEqual([
      row(1, 'bob', 7, 6, 30), row(1, 'carol', 4, 2, 20), row(2, 'bob', 1, 0),
    ]);
  });

  it('members(conv) gives each member\'s row, not mine, and a copy', () => {
    const t = setup([row(1, 'me', 9, 9, 5), row(1, 'bob', 5, 5, 10), row(1, 'carol', 4, 1, null), row(2, 'bob', 1, 1, 1)]);
    expect(t.r.members(1)).toEqual([row(1, 'bob', 5, 5, 10), row(1, 'carol', 4, 1, null)]);
    t.r.members(1)[0]!.readId = 99;
    expect(t.r.members(1)[0]!.readId).toBe(5);
    expect(t.r.members(3)).toEqual([]);
  });

  it('my own row in a peers call is ignored (my read comes from myRead)', () => {
    const t = setup();
    t.r.peers([row(1, 'me', 40, 40, 1)]);
    t.advance(10);
    expect(t.saved).toEqual([]);
    expect(t.r.members(1)).toEqual([]);
  });
});
