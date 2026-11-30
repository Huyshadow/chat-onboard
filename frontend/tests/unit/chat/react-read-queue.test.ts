import { describe, expect, it } from 'vitest';
import { createReactReadQueue, type ReactReadItem } from '../../../src/chat/application/react-read-queue';

function rig(sendOk = true) {
  const frames: ReactReadItem[][] = [];
  let timer: (() => void) | null = null;
  const state = { sendOk };
  const q = createReactReadQueue({
    send: (items) => { if (!state.sendOk) return false; frames.push(items); return true; },
    schedule: (fn) => { timer = fn; return () => { if (timer === fn) timer = null; }; },
  });
  return { q, frames, state, tick: () => { const t = timer; timer = null; t?.(); }, armed: () => timer !== null };
}
const item = (serverId: number, rev = 1, convId = 1): ReactReadItem => ({ convId, serverId, rev });

describe('REACT_READ queue (spec 6.6 C5 → C6)', () => {
  it('batches: many reads inside one 100 ms step leave in one frame', () => {
    const t = rig();
    t.q.online();
    for (let i = 1; i <= 7; i++) t.q.add(item(i));
    expect(t.frames).toEqual([]);
    t.tick();
    expect(t.frames).toHaveLength(1);
    expect(t.frames[0]).toHaveLength(7);
  });

  it('at most 50 per frame: 120 reads go out in three frames, one step apart', () => {
    const t = rig();
    t.q.online();
    for (let i = 1; i <= 120; i++) t.q.add(item(i));
    t.tick(); t.tick(); t.tick();
    expect(t.frames.map((f) => f.length)).toEqual([50, 50, 20]);
    expect(t.armed()).toBe(false);
  });

  it('a newer rev replaces an older one still waiting; an older one is ignored', () => {
    const t = rig();
    t.q.online();
    t.q.add(item(1, 2));
    t.q.add(item(1, 5));
    t.q.add(item(1, 3));
    t.tick();
    expect(t.frames).toEqual([[item(1, 5)]]);
  });

  it('offline: nothing is sent; on reconnect what is waiting goes', () => {
    const t = rig();
    t.q.add(item(1));
    expect(t.armed()).toBe(false);
    t.q.online();
    t.tick();
    expect(t.frames).toEqual([[item(1)]]);
  });

  it('answered items are sent once; what was sent and not answered goes again after a reconnect', () => {
    const t = rig();
    t.q.online();
    t.q.add(item(1)); t.q.add(item(2));
    t.tick();
    t.q.answered([{ convId: 1, serverId: 1 }]);
    t.q.offline();
    t.q.online();
    t.tick();
    expect(t.frames).toEqual([[item(1), item(2)], [item(2)]]);
    t.q.answered([{ convId: 1, serverId: 2 }]);
    expect(t.q.pending).toBe(0);
    t.q.offline();
    t.q.online();
    expect(t.armed()).toBe(false);
  });

  it('a rev already on the wire is not queued again before its answer; a newer rev is', () => {
    const t = rig();
    t.q.online();
    t.q.add(item(1, 4));
    t.tick();
    t.q.add(item(1, 4));
    t.q.add(item(1, 3));
    expect(t.armed()).toBe(false);
    t.q.add(item(1, 5));
    t.tick();
    expect(t.frames).toEqual([[item(1, 4)], [item(1, 5)]]);
  });

  it('a frame the socket refuses stays queued', () => {
    const t = rig(false);
    t.q.online();
    t.q.add(item(1));
    t.tick();
    expect(t.frames).toEqual([]);
    t.state.sendOk = true;
    t.q.online();
    t.tick();
    expect(t.frames).toEqual([[item(1)]]);
  });
});
