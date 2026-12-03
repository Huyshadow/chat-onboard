import { describe, expect, it } from 'vitest';
import { createPageReacts, type MessageRef } from '../../../src/renderer/features/chat/application/page-reacts';
import type { PendingReactsStorage } from '../../../src/renderer/features/chat/application/pending-reacts';
import type { ChatViewReacts } from '../../../src/shared/domain/chat-view';
import type { ReactObserver } from '../../../src/shared/observe/event';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// What the Page tells the lane for the harness: the connection's reason and the paint hook.

const START = 1_800_000_000_000;
const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const memoryStorage = (): PendingReactsStorage => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
type Seen = { event: string; [k: string]: unknown };
const db = (...rows: [string, string, number][]): ChatViewReacts => ({ rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })), pending: false, failed: false });
const theirs = (seq: number): MessageRef => ({ convId: 1, seq, clientMsgId: null, mine: false });
const heart = { reactKey: 'heart', op: 'add' as const };

async function rig(extra: { afterPaint?: (cb: () => void) => void } = {}) {
  const clock = createFakeScheduler();
  const events: Seen[] = [];
  const observe: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
  let n = 0;
  const reacts = createPageReacts({
    storage: memoryStorage(), transmit: () => undefined, pull: async () => undefined,
    schedule: clock.schedule, now: () => START + clock.now(), newId: () => `r${++n}`, observe, ...extra,
  });
  reacts.identity({ user: 'bob', device: 'dev-1' });
  reacts.connection('online');
  await tick();
  return { reacts, clock, events };
}
describe('the connection reaches the lane with its reason', () => {
  it('a state that is not up is the ws.disconnect reason', async () => {
    const t = await rig();
    t.events.length = 0; // the sign-in before the connection came up already said not_connected
    t.reacts.connection('reconnecting');
    expect(t.events.filter((e) => e.event === 'ws.disconnect')).toEqual([{ event: 'ws.disconnect', reason: 'reconnecting' }]);
  });
});

describe('the paint hook', () => {
  it('view() of a drawn overlay asks the hook, so the latency row can carry t_paint_optimistic', async () => {
    const paints: (() => void)[] = [];
    const t = await rig({ afterPaint: (cb) => { paints.push(cb); } });
    t.reacts.tap(theirs(3), heart);
    t.reacts.view(theirs(3), db(['', 'heart', 1]), 1);
    expect(paints).toHaveLength(1);
  });
});
