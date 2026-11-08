import { beforeEach, describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import type { FrameSelectOp, ServerEvent, ServerFrame } from '../../helpers/reaction/contract';
import { createSpecServer, type Faults, type SpecServer } from '../../helpers/reaction/spec-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import type { Actor } from '../../helpers/reaction/spec-core';

const u1d1: Actor = { userId: 'u1', deviceId: 'd1' };
const u1d2: Actor = { userId: 'u1', deviceId: 'd2' };
const u2: Actor = { userId: 'u2', deviceId: 'd3' };
const outsider: Actor = { userId: 'u9', deviceId: 'd9' };

function select(opId: string, seq: string, base = '0'): FrameSelectOp {
  return {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: seq,
    frame_asset_id: 'love@1',
    base_revision: base,
  };
}

interface Probe {
  frames: ServerFrame[];
  closed: number;
  link: ReturnType<SpecServer['connect']>;
}

describe('createSpecServer', () => {
  let clock: ReturnType<typeof createFakeScheduler>;
  let server: SpecServer;

  function make(faults?: Partial<Faults>, seed = 1) {
    clock = createFakeScheduler();
    server = createSpecServer({
      random: rng(seed),
      schedule: clock.schedule,
      now: clock.now,
      oneWayMs: 50,
      jitterMs: 25,
      faults,
      catalog: ['love@1'],
    });
    server.core.addMember('c1', 'u1');
    server.core.addMember('c1', 'u2');
    server.core.seedMessages('c1', 5);
  }

  function connect(actor: Actor): Probe {
    const probe = { frames: [] as ServerFrame[], closed: 0 } as Probe;
    probe.link = server.connect(
      actor,
      (f) => probe.frames.push(f),
      () => {
        probe.closed += 1;
      },
    );
    return probe;
  }

  const events = (p: Probe) => p.frames.filter((f): f is ServerEvent => f.type === 'EVENT');

  beforeEach(() => make());

  it('delivers a sent op to the core within one-way latency plus or minus jitter', () => {
    const a = connect(u1d1);
    for (let i = 0; i < 20; i += 1) {
      const sentAt = clock.now();
      a.link.send(select(`o${i}`, '1', '0'));
      clock.advance(1000);
      const at = server.core.inspect().received[i]?.at ?? -1;
      expect(at - sentAt).toBeGreaterThanOrEqual(25);
      expect(at - sentAt).toBeLessThanOrEqual(75);
    }
  });

  it('fans the event out to every member link including the sender, and ACKs the sender', () => {
    const a = connect(u1d1);
    const b = connect(u1d2);
    const c = connect(u2);
    const o = connect(outsider);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    for (const p of [a, b, c]) expect(events(p)).toHaveLength(1);
    expect(events(o)).toHaveLength(0);
    expect(a.frames.filter((f) => f.type === 'ACK')).toHaveLength(1);
    expect(b.frames.filter((f) => f.type === 'ACK')).toHaveLength(0);
  });

  it('inject applies at once, fans the event out to member links and returns the reply without sending it', () => {
    const a = connect(u1d1);
    const c = connect(u2);
    const o = connect(outsider);
    const reply = server.inject(u1d1, select('o1', '1'));
    expect(reply).toMatchObject({ type: 'ACK', outcome: 'APPLIED', op_id: 'o1' });
    expect(server.core.inspect().ops.get('o1')).toBeDefined();
    clock.advance(1000);
    expect(events(a)).toHaveLength(1);
    expect(events(c)).toHaveLength(1);
    expect(events(o)).toHaveLength(0);
    expect(a.frames.filter((f) => f.type === 'ACK')).toHaveLength(0);
  });

  it('hands out copies so a client cannot corrupt server history', () => {
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    (events(a)[0] as { frame_revision: string }).frame_revision = 'tampered';
    expect(server.core.inspect().events.at(-1)?.frame_revision).toBe('1');
  });

  it('dropAckRate = 1 commits and fans out the event but never ACKs', () => {
    make({ dropAckRate: 1 });
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    expect(a.frames.filter((f) => f.type === 'ACK')).toHaveLength(0);
    expect(events(a)).toHaveLength(1);
    expect(server.core.inspect().ops.get('o1')).toBe(1);
  });

  it('always delivers REJECT frames', () => {
    make({ dropAckRate: 1 });
    const a = connect(outsider);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    expect(a.frames.map((f) => f.type)).toEqual(['REJECT']);
  });

  it('duplicateEventRate = 1 delivers each live event twice per link', () => {
    make({ duplicateEventRate: 1 });
    const a = connect(u1d1);
    const c = connect(u2);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    expect(events(a)).toHaveLength(2);
    expect(events(c)).toHaveLength(2);
    expect(events(c)[0]).toEqual(events(c)[1]);
  });

  it('reorderEventRate = 1 swaps two back-to-back events', () => {
    make({ reorderEventRate: 1 });
    const c = connect(u2);
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    a.link.send(select('o2', '2'));
    clock.advance(1000);
    expect(events(c).map((e) => e.event_seq)).toEqual(['7', '6']);
  });

  it('releases a held event on its own when no next event comes', () => {
    make({ reorderEventRate: 1 });
    const c = connect(u2);
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    expect(events(c)).toHaveLength(1);
    expect(clock.pending()).toBe(0);
  });

  it('disconnectRate = 1 closes the link once and loses in-flight frames', () => {
    make({ disconnectRate: 1 });
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    expect(a.closed).toBe(1);
    expect(a.frames).toHaveLength(0);
    a.link.send(select('o2', '2'));
    a.link.close();
    clock.advance(1000);
    expect(a.closed).toBe(1);
    expect(server.core.inspect().ops.has('o2')).toBe(false);
  });

  it('client close drops pending deliveries without calling onClose', () => {
    const a = connect(u1d1);
    const c = connect(u2);
    a.link.send(select('o1', '1'));
    clock.advance(60);
    c.link.close();
    clock.advance(1000);
    expect(c.closed).toBe(0);
    expect(c.frames).toHaveLength(0);
  });

  it('gives a disconnected actor no live events but fetchEvents returns them in order', () => {
    const a = connect(u1d1);
    const c = connect(u2);
    c.link.close();
    a.link.send(select('o1', '1'));
    a.link.send(select('o2', '2'));
    clock.advance(1000);
    expect(c.frames).toHaveLength(0);
    let result: unknown;
    server.fetchEvents(u2, { convId: 'c1', after: 5, through: 7, limit: 10 }, (r) => (result = r));
    clock.advance(1000);
    const r = result as { ok: true; events: ServerEvent[]; highWater: number };
    expect(r.ok).toBe(true);
    expect(r.events.map((e) => e.event_seq)).toEqual(['6', '7']);
    expect(r.highWater).toBe(7);
  });

  it('fetchMessage replies after one round trip with the frame state', () => {
    const a = connect(u1d1);
    a.link.send(select('o1', '1'));
    clock.advance(1000);
    let result: unknown;
    const start = clock.now();
    let at = -1;
    server.fetchMessage(u2, { convId: 'c1', seq: 1 }, (r) => {
      result = r;
      at = clock.now() - start;
    });
    clock.advance(1000);
    expect(result).toEqual({ ok: true, frameId: 'love@1', revision: 1 });
    expect(at).toBeGreaterThanOrEqual(50);
    expect(at).toBeLessThanOrEqual(150);
  });

  it('failFetch(2) fails only the second fetch of either kind', () => {
    server.failFetch(2);
    const results: { ok: boolean }[] = [];
    const req = { convId: 'c1', after: 0, through: 5, limit: 10 };
    server.fetchEvents(u1d1, req, (r) => results.push(r));
    server.fetchMessage(u1d1, { convId: 'c1', seq: 1 }, (r) => results.push(r));
    server.fetchEvents(u1d1, req, (r) => results.push(r));
    clock.advance(1000);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true, true]);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
  });

  it('is reproducible for a given seed', () => {
    const run = () => {
      make({ duplicateEventRate: 0.5, reorderEventRate: 0.5, dropAckRate: 0.5 }, 7);
      const a = connect(u1d1);
      const c = connect(u2);
      for (let i = 1; i <= 5; i += 1) a.link.send(select(`o${i}`, String(i)));
      clock.advance(2000);
      return JSON.stringify([a.frames, c.frames]);
    };
    expect(run()).toBe(run());
  });
});
