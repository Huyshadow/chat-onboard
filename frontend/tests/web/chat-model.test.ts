import { describe, expect, it } from 'vitest';
import { mergeLatest, oldestSeq, prependOlder, type ViewMessage } from '../../src/renderer/features/chat/application/history/history-model';
import { avatarInitial, continuesGroup, describeStatus, GROUP_GAP_MS, hueOf, identityOf, listTime, rowKey, statusTone } from '../../src/renderer/features/chat/presentation/shared/model';

const sent = (seq: number): ViewMessage => ({ convId: 1, seq, clientMsgId: null, sender: 'alice', body: `m${seq}`, ts: seq, mine: false, state: 'sent', attachment: null });
const pending = (id: string): ViewMessage => ({ convId: 1, seq: null, clientMsgId: id, sender: 'bob', body: id, ts: 99, mine: true, state: 'pending', attachment: null });
const ids = (messages: readonly ViewMessage[]) => messages.map((m) => m.seq ?? m.clientMsgId);

describe('chat view model', () => {
  it('a fresh page replaces its range, keeps older loaded history, and owns the pending tail', () => {
    const current = [sent(1), sent(2), sent(3), pending('a')];
    const latest = [sent(3), { ...sent(4), body: 'a', mine: true, sender: 'bob' }];
    expect(ids(mergeLatest(current, latest).messages)).toEqual([1, 2, 3, 4]);
  });

  it('a cached paint is replaced, not doubled, when the real page arrives', () => {
    expect(ids(mergeLatest([sent(5), sent(6)], [sent(5), sent(6), pending('x')]).messages)).toEqual([5, 6, 'x']);
  });

  it('keeps an older range that ends right below the fresh page', () => {
    expect(mergeLatest([sent(1), sent(2)], [sent(3), sent(4)])).toEqual({ messages: [sent(1), sent(2), sent(3), sent(4)], gap: false });
  });

  it('drops a current range that does not reach the fresh page, so the view never shows a hole', () => {
    const cached = Array.from({ length: 50 }, (_, i) => sent(101 + i));
    const fresh = Array.from({ length: 50 }, (_, i) => sent(251 + i));
    const { messages, gap } = mergeLatest([...cached, pending('a')], [...fresh, pending('b')]);
    expect(ids(messages)).toEqual([...fresh.map((m) => m.seq), 'b']);
    expect(gap).toBe(true);
  });

  // A memoized MessageRow compares its message by identity: a reload that hands back equal data as new objects re-renders
  // every row of the thread (the 130 ms long task under a reaction burst).
  it('a reload keeps the object of every row whose data is the same, and takes the new one for a row that changed', () => {
    const reacted = (seq: number, count: number): ViewMessage => ({ ...sent(seq), reacts: { rows: [{ userId: 'a', reactKey: 'like', count }], pending: false, failed: false }, reactionRev: count });
    const current = [sent(1), reacted(2, 1), sent(3), pending('p')];
    // The page as the chat process answers it: every row a new object.
    const latest = [reacted(2, 1), reacted(3, 1), pending('p')];
    const { messages } = mergeLatest(current, latest);
    expect(messages).toHaveLength(4);
    expect(messages[0]).toBe(current[0]);
    expect(messages[1]).toBe(current[1]);
    expect(messages[2]).not.toBe(current[2]);
    expect(messages[2]).toEqual(reacted(3, 1));
    expect(messages[3]).toBe(current[3]);
    // The same row with another set of reactions is a different row.
    const before = reacted(2, 1);
    const after = mergeLatest([before], [reacted(2, 2)]).messages[0];
    expect(after).toEqual(reacted(2, 2));
    expect(after).not.toBe(before);
  });

  it('a current view with nothing sent, or a fresh page with nothing sent, is not a gap', () => {
    expect(mergeLatest([pending('a')], [sent(9)]).gap).toBe(false);
    expect(ids(mergeLatest([sent(1)], [pending('a')]).messages)).toEqual([1, 'a']);
    expect(mergeLatest([sent(1)], [pending('a')]).gap).toBe(false);
  });

  it('keys a row by its client id when it has one, so the key survives the ACK', () => {
    expect(rowKey(pending('17'))).toBe('c:17');
    expect(rowKey({ seq: 4, clientMsgId: '17' })).toBe('c:17');
    expect(rowKey(sent(17))).toBe('s:17');
  });

  it('keys a bubble drawn at Send by its request key, then by the client id it is given', () => {
    expect(rowKey({ seq: null, clientMsgId: null, localKey: 'k1' })).toBe('l:k1');
    expect(rowKey({ seq: null, clientMsgId: '17', localKey: 'k1' })).toBe(rowKey(pending('17')));
  });

  it('prepends an older page without duplicates', () => {
    const merged = prependOlder([sent(3), sent(4)], [sent(1), sent(2), sent(3)]);
    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(oldestSeq(merged)).toBe(1);
    expect(oldestSeq([pending('a')])).toBeNull();
  });

  it('names the identity and describes each state', () => {
    const status = { state: 'online' as const, node: 'cs-2', user: 'bob', device: null, pending: 0 };
    expect(identityOf(status)).toBe('bob');
    expect(identityOf({ ...status, user: null })).toBeNull();
    expect(describeStatus(status)).toBe('Online · cs-2');
    expect(describeStatus({ ...status, state: 'syncing' })).toBe('Catching up on cs-2…');
    expect(describeStatus({ ...status, state: 'signedOut' })).toBe('Not signed in.');
    expect(statusTone('signedOut')).toBe('idle');
  });
});

describe('chat header helpers', () => {
  it('takes one upper-case letter for an avatar, whole characters only', () => {
    expect(avatarInitial('alice')).toBe('A');
    expect(avatarInitial('  đức ')).toBe('Đ');
    expect(avatarInitial('😀bob')).toBe('😀');
    expect(avatarInitial('')).toBe('?');
  });

  it('maps connection states to a status tone', () => {
    expect(statusTone('online')).toBe('ok');
    expect(statusTone('syncing')).toBe('warn');
    expect(statusTone('unavailable')).toBe('bad');
    expect(statusTone('off')).toBe('idle');
  });
});

describe('message grouping', () => {
  const m = (sender: string, ts: number, state: ViewMessage['state'] = 'sent'): ViewMessage => ({
    convId: 1,
    seq: ts,
    clientMsgId: null,
    sender,
    body: 'x',
    ts,
    mine: sender === 'bob',
    state,
    attachment: null,
  });

  it('groups consecutive sent messages from one sender within the gap', () => {
    const list = [m('alice', 0), m('alice', 60_000), m('bob', 120_000), m('alice', 180_000), m('alice', 180_000 + GROUP_GAP_MS + 1)];
    expect(list.map((_, i) => continuesGroup(list, i))).toEqual([false, true, false, false, false]);
  });

  it('never folds a pending or failed message into the one before, so its status line shows', () => {
    const list = [m('bob', 0), m('bob', 1_000, 'failed')];
    expect(continuesGroup(list, 1)).toBe(false);
  });
});

describe('sender colours and list times', () => {
  it('hashes a name to one of six hues, the same one each time', () => {
    expect(hueOf('alice')).toBe(hueOf('alice'));
    for (const name of ['alice', 'bob', 'priya', 'lena', 'maya', 'x']) expect(hueOf(name)).toBeGreaterThanOrEqual(0);
    expect(new Set(['alice', 'bob', 'priya', 'lena', 'maya', 'carol', 'dan'].map(hueOf)).size).toBeGreaterThan(2);
    expect(hueOf(7)).toBeLessThan(6);
  });

  it('shows the clock today, Yesterday, a weekday this week and a date after that', () => {
    const now = new Date(2026, 10, 9, 15, 0).getTime();
    expect(listTime(null, now)).toBe('');
    expect(listTime(new Date(2026, 10, 9, 10, 42).getTime(), now)).toMatch(/10[:.]42/);
    expect(listTime(new Date(2026, 10, 8, 23, 0).getTime(), now)).toBe('Yesterday');
    expect(listTime(new Date(2026, 10, 5, 9, 0).getTime(), now)).toBe(new Date(2026, 10, 5).toLocaleDateString([], { weekday: 'short' }));
    expect(listTime(new Date(2026, 9, 20, 9, 0).getTime(), now)).toBe(new Date(2026, 9, 20).toLocaleDateString([], { month: 'short', day: 'numeric' }));
  });
});
