import { describe, expect, it, vi } from 'vitest';
import { createReactAttention, type ReactAttentionDeps, type UnreadReaction } from '../../../src/renderer/features/chat/application/react-attention';
import { createReactNotify, type NotificationApi } from '../../../src/renderer/features/chat/adapters/notify/web-notify';
import { REACT_NOTIFY_MS } from '../../../src/shared/limits';

// Spec §6.6 receiver table, the Page's edges (C2 → C3 → C4 → C5 → C6). The pure diff's edges are react-receiver.test.ts; the
// store's are react-receiver-storage.test.ts; C0 is engine.test.ts.

function rig(over: Partial<{ active: boolean; allowed: boolean }> = {}) {
  const t = { now: 1_000_000, active: over.active ?? true, allowed: over.allowed ?? true };
  const notified: UnreadReaction[] = [];
  const reads: [number, { serverId: number; rev: number }[] | undefined][] = [];
  const played: [number, number, number][] = [];
  const dropped: [number, number][] = [];
  const opened: [number, number][] = [];
  const deps: ReactAttentionDeps = {
    now: () => t.now,
    notify: (n) => { if (!t.allowed) return false; notified.push(n); return true; },
    sendRead: (convId, items) => { reads.push([convId, items]); },
    windowActive: () => t.active,
    markPlayed: (c, s, r) => { played.push([c, s, r]); },
    dropPlay: (c, s) => { dropped.push([c, s]); },
    openChat: (c, s) => { opened.push([c, s]); },
  };
  const a = createReactAttention(deps);
  const unread = (serverId: number, rev: number, convId = 1) => a.state({ convId, serverId, unread: true, rev, reactKey: 'heart', from: 'alice' });
  return { a, t, notified, reads, played, dropped, opened, unread };
}

describe('receiver, the Page (spec 6.6)', () => {
  it('C2 → C3 notifications allowed: one notify, naming who reacted with what', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    expect(r.notified).toEqual([{ convId: 1, serverId: 4, rev: 3, reactKey: 'heart', from: 'alice' }]);
    expect(r.reads).toEqual([]);
  });

  it('C3 at most 1 per message per hour: a 2nd within 59 minutes is none, after 60 minutes one', () => {
    const r = rig({ active: false });
    r.unread(4, 1);
    r.t.now += 59 * 60_000;
    r.unread(4, 2);
    expect(r.notified).toHaveLength(1);
    r.t.now += 60_000;
    r.unread(4, 3);
    expect(r.notified).toHaveLength(2);
    expect(REACT_NOTIFY_MS).toBe(3_600_000);
  });

  it('another message of the same chat is its own hour', () => {
    const r = rig({ active: false });
    r.unread(4, 1);
    r.unread(5, 1);
    expect(r.notified.map((n) => n.serverId)).toEqual([4, 5]);
  });

  it('C2 notifications not allowed → no notify, stays C2 (and is tried again on the next tap)', () => {
    const r = rig({ active: false, allowed: false });
    r.unread(4, 1);
    expect(r.notified).toEqual([]);
    expect(r.a.unreadRev(1, 4)).toBe(1);
    r.t.allowed = true;
    r.unread(4, 2);
    expect(r.notified).toHaveLength(1);
  });

  it('C2 → C4 scroll into view (window active): C5 remembers the play, C6 sends READ once', () => {
    const r = rig();
    r.unread(4, 3);
    expect(r.a.seen(1, 4)).toBe(true);
    expect(r.played).toEqual([[1, 4, 3]]);
    expect(r.reads).toEqual([[1, [{ serverId: 4, rev: 3 }]]]);
    expect(r.a.unreadRev(1, 4)).toBeNull();
  });

  it('C2 → C4 window inactive → stays C2', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    expect(r.a.seen(1, 4)).toBe(false);
    expect(r.reads).toEqual([]);
    expect(r.played).toEqual([]);
    expect(r.a.unreadRev(1, 4)).toBe(3);
  });

  it('C2/C3 → C4 open chat: pills that were in view while the window was away count once it is active and the chat is open', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.a.seen(1, 4);
    r.t.active = true;
    r.a.openChat(1);
    expect(r.reads).toEqual([[1, [{ serverId: 4, rev: 3 }]]]);
  });

  it('opening a chat reads nothing that no pill showed', () => {
    const r = rig();
    r.unread(4, 3);
    r.a.openChat(1);
    expect(r.reads).toEqual([]);
    expect(r.a.count(1)).toBe(1);
  });

  it('C3 → C4 tap notification opens chat on that message and reads it', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.t.active = true;
    r.a.tapNotification(1, 4);
    expect(r.opened).toEqual([[1, 4]]);
    expect(r.reads).toEqual([[1, [{ serverId: 4, rev: 3 }]]]);
  });

  it('C4 → C5 immediately: play once, played rev remembered; a second sighting plays nothing and reads nothing', () => {
    const r = rig();
    r.unread(4, 3);
    r.a.seen(1, 4);
    r.a.seen(1, 4);
    expect(r.played).toHaveLength(1);
    expect(r.reads).toHaveLength(1);
  });

  it('C5 → C6 send read once: a resend of the same state (same rev) is not unread again', () => {
    const r = rig();
    r.unread(4, 3);
    r.a.seen(1, 4);
    r.unread(4, 3);
    expect(r.a.unreadRev(1, 4)).toBeNull();
    r.a.seen(1, 4);
    expect(r.reads).toHaveLength(1);
  });

  it('C2 → C6 Mark all read: READ for the chat, no animation (the held play is dropped), other chats untouched', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.unread(5, 4);
    r.unread(9, 1, 2);
    r.a.markAllRead(1);
    expect(r.reads).toEqual([[1, undefined]]);
    expect(r.dropped).toEqual([[1, 4], [1, 5]]);
    expect(r.played).toEqual([]);
    expect(r.a.count(1)).toBe(0);
    expect(r.a.count(2)).toBe(1);
  });

  it('C2 → C6 read on another device: state unread false, no animation, no READ from here', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.a.state({ convId: 1, serverId: 4, unread: false, rev: 3 });
    expect(r.dropped).toEqual([[1, 4]]);
    expect(r.played).toEqual([]);
    expect(r.reads).toEqual([]);
    expect(r.a.count(1)).toBe(0);
    // And it can never be read from here afterwards.
    expect(r.a.seen(1, 4)).toBe(false);
  });

  it('C2–C5 more taps → same state: 10 taps → one notify, one animation, one read', () => {
    const r = rig({ active: false });
    for (let rev = 1; rev <= 10; rev++) r.unread(4, rev);
    expect(r.notified).toHaveLength(1);
    expect(r.a.count(1)).toBe(1);
    expect(r.a.unreadRev(1, 4)).toBe(10);
    r.t.active = true;
    r.a.seen(1, 4);
    expect(r.played).toEqual([[1, 4, 10]]);
    expect(r.reads).toEqual([[1, [{ serverId: 4, rev: 10 }]]]);
  });

  it('C6 → C2 a new reaction after READ: unread again, and one new read after it is seen', () => {
    const r = rig();
    r.unread(4, 3);
    r.a.seen(1, 4);
    r.unread(4, 4);
    expect(r.a.unreadRev(1, 4)).toBe(4);
    r.a.seen(1, 4);
    expect(r.reads.map((x) => x[1]![0]!.rev)).toEqual([3, 4]);
  });

  it('C2–C5 reaction removed → REACTION REMOVED: unread gone, the held play is dropped, nothing is read', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.a.state({ convId: 1, serverId: 4, unread: false, rev: 4 });
    expect(r.a.count(1)).toBe(0);
    expect(r.dropped).toEqual([[1, 4]]);
    expect(r.reads).toEqual([]);
  });

  it('own reaction (any of my devices) → pill only: a state of unread false for a message never unread does nothing', () => {
    const r = rig();
    r.a.state({ convId: 1, serverId: 4, unread: false, rev: 2 });
    expect(r.notified).toEqual([]);
    expect(r.reads).toEqual([]);
    expect(r.dropped).toEqual([]);
    expect(r.played).toEqual([]);
    expect(r.a.count(1)).toBe(0);
  });

  it('the person is looking at this chat: no notification for what its pill is about to show', () => {
    const r = rig();
    r.a.openChat(1);
    r.unread(4, 3);
    expect(r.notified).toEqual([]);
    r.a.leaveChat(1);
    r.unread(5, 3);
    expect(r.notified.map((n) => n.serverId)).toEqual([5]);
  });

  it('signing out forgets the lot', () => {
    const r = rig({ active: false });
    r.unread(4, 3);
    r.a.clear();
    expect(r.a.count(1)).toBe(0);
    r.unread(4, 3);
    expect(r.notified).toHaveLength(2);
  });
});

describe('notification adapter (spec §8.7)', () => {
  const fake = (permission: NotificationApi['permission']) => {
    const made: { title: string; options: unknown; onclick: (() => void) | null; closed: boolean }[] = [];
    class N { onclick: (() => void) | null = null; closed = false;
      constructor(title: string, options?: unknown) { made.push(Object.assign(this, { title, options })); }
      close() { this.closed = true; }
      static permission = permission; }
    return { Api: N as unknown as NotificationApi, made };
  };
  const n: UnreadReaction = { convId: 1, serverId: 4, rev: 3, reactKey: 'heart', from: 'alice' };

  it('shows only when permission is granted, and never asks', () => {
    for (const p of ['default', 'denied'] as const) {
      const f = fake(p);
      expect(createReactNotify({ Notification: f.Api, focus: () => undefined, open: () => undefined })(n)).toBe(false);
      expect(f.made).toEqual([]);
    }
    expect(createReactNotify({ Notification: undefined, focus: () => undefined, open: () => undefined })(n)).toBe(false);
    const f = fake('granted');
    expect(createReactNotify({ Notification: f.Api, focus: () => undefined, open: () => undefined })(n)).toBe(true);
    expect(f.made).toHaveLength(1);
  });

  it('a tap brings the window forward and opens that chat on the message', () => {
    const f = fake('granted');
    const focus = vi.fn();
    const open = vi.fn();
    createReactNotify({ Notification: f.Api, focus, open })(n);
    f.made[0]!.onclick!();
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(1, 4);
    expect(f.made[0]!.closed).toBe(true);
  });
});
