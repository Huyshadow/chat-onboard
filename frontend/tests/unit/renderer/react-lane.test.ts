import { beforeEach, describe, expect, it } from 'vitest';
import { createPendingReacts, PENDING_REACT_TTL_MS, type PendingOp, type PendingReacts, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/pending-reacts';
import { REACT_PULL_TIMEOUT_MS } from '../../../src/shared/limits';
import { createReactLane, type LaneState, type ReactLane, type ReactLaneDeps } from '../../../src/renderer/features/chat/application/react-lane';
import type { ReactAck, ReactMsgState, ReactOpWire } from '../../../src/shared/domain/chat-domain';

// The sender lane (A0-A10): taps become pending ops, one merged batch per chat goes out every 500 ms, one batch is in flight
// per chat, an ACK that does not come (5 s) or RATE_LIMITED resends the same batch after a backoff, the ACK's counts go to the
// store (rev rule) and the overlay stays until the page has read that rev.

const START = 1_800_000_000_000;

function memoryStorage(initial?: string): PendingReactsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set('k', initial);
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** Fake timers and a clock that tests can also jump (`now` is separate from the timer queue). */
function fakeClock() {
  let now = START;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    jump(ms: number) { now += ms; },
    setTimer(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => void timers.delete(id);
    },
    pendingTimers: () => timers.size,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
      }
      now = Math.max(now, end);
    },
  };
}

const state = (msg: number, rev: number, counts: Record<string, number>, mine: string[]): ReactMsgState => ({ msg, rev, counts, mine });

interface Rig {
  lane: ReactLane;
  clock: ReturnType<typeof fakeClock>;
  pending: PendingReacts;
  storage: ReturnType<typeof memoryStorage>;
  sent: { at: number; conv: number; ops: ReactOpWire[] }[];
  log: string[];
  changed: number[];
  acked: { conv: number; msgs: ReactMsgState[] }[];
  traces: [string, LaneState][];
  mine: Map<string, Set<string>>;
  /** What applyAck answers; default: every message applied. */
  applied: (msg: number) => boolean;
  set(over: { applied?: (msg: number) => boolean; transmit?: boolean; random?: number }): void;
}

function setup(over: Partial<ReactLaneDeps> = {}, preload?: PendingOp[]): Rig {
  const clock = fakeClock();
  const storage = memoryStorage(preload ? JSON.stringify(preload) : undefined);
  const pending = createPendingReacts(storage, 'k');
  const sent: Rig['sent'] = [];
  const log: string[] = [];
  const changed: number[] = [];
  const acked: Rig['acked'] = [];
  const traces: Rig['traces'] = [];
  const mine = new Map<string, Set<string>>();
  const knobs = { applied: (_msg: number) => true, transmit: true, random: 0.5 };
  let n = 0;
  const deps: ReactLaneDeps = {
    pending, now: clock.now, random: () => knobs.random, setTimer: clock.setTimer,
    transmit: (conv, ops) => {
      sent.push({ at: clock.now(), conv, ops });
      log.push(`transmit:${conv}:${ops.map((o) => o.client_react_id).join(',')}`);
      return knobs.transmit;
    },
    mine: (conv, serverId) => mine.get(`${conv}:${serverId}`) ?? new Set(),
    applyAck: async (conv, msgs) => {
      acked.push({ conv, msgs });
      return msgs.map((m) => ({ msg: m.msg, applied: knobs.applied(m.msg) }));
    },
    pull: async () => { log.push('pull'); },
    overlayChanged: (conv) => changed.push(conv),
    newId: () => `r${++n}`,
    trace: (id, s) => traces.push([id, s]),
    ...over,
  };
  const lane = createReactLane(deps);
  const rig: Rig = {
    lane, clock, pending, storage, sent, log, changed, acked, traces, mine,
    get applied() { return knobs.applied; },
    set(o) {
      if (o.applied) knobs.applied = o.applied;
      if (o.transmit !== undefined) knobs.transmit = o.transmit;
      if (o.random !== undefined) knobs.random = o.random;
    },
  };
  return rig;
}

const add = (conv: number, serverId: number | null, emoji: string, extra: { clientMsgId?: string; effect?: 'big' } = {}) =>
  ({ conv, serverId, op: 'add' as const, emoji, ...extra });
const clear = (conv: number, serverId: number | null, emoji?: string) => ({ conv, serverId, op: 'clear' as const, ...(emoji && { emoji }) });
const ok = (conv: number, ids: string[], msgs: ReactMsgState[], rejected?: { client_react_id: string; code: string }[]): ReactAck =>
  ({ conv, ids, status: 'OK', msgs, ...(rejected && { rejected }) });

describe('sender lane: batches', () => {
  let t: Rig;
  beforeEach(() => { t = setup(); });

  it('flush sends all merged ops of a chat in one batch, no cap', () => {
    const emojis = Array.from({ length: 30 }, (_, i) => `e${i}`);
    for (const e of emojis) t.lane.tap(add(1, 100, e));
    expect(t.sent).toEqual([]);
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.ops.map((o) => o.emoji)).toEqual(emojis);
    expect(t.sent[0]!.ops[0]).toEqual({ client_react_id: 'r1', msg: 100, op: 'add', emoji: 'e0' });
  });

  it('a long press keeps its effect on the wire, a clear all has no emoji', () => {
    t.lane.tap(add(1, 100, '❤️', { effect: 'big' }));
    t.mine.set('1:100', new Set(['❤️']));
    t.lane.tap(clear(1, 100));
    t.clock.advance(500);
    // The clear-all drops the add before it, so only the clear goes out.
    expect(t.sent[0]!.ops).toEqual([{ client_react_id: 'r2', msg: 100, op: 'clear' }]);
  });

  it('batches are per chat', () => {
    t.lane.tap(add(1, 100, '❤️'));
    t.lane.tap(add(2, 200, '👍'));
    t.clock.advance(500);
    expect(t.sent.map((s) => s.conv).sort()).toEqual([1, 2]);
  });

  it('one batch in flight per chat', () => {
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.tap(add(1, 100, '👍'));
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
  });

  it('the op that waited goes out when the in-flight batch is ACKed', async () => {
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.tap(add(1, 100, '👍'));
    t.clock.advance(500);
    await t.lane.onAck(ok(1, ['r1'], [state(100, 1, { '❤️': 1 }, ['❤️'])]));
    t.clock.advance(500);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1'], ['r2']]);
  });

  it('a merge that drops ops removes them from pending and the overlay (A4)', () => {
    t.mine.set('1:100', new Set());
    t.lane.tap(add(1, 100, '❤️'));
    t.lane.tap(clear(1, 100, '❤️'));
    expect(t.lane.overlay(1, 100)).toEqual([{ reactKey: '❤️', op: 'add', delta: 1 }, { reactKey: '❤️', op: 'clear', delta: 0 }]);
    t.clock.advance(500);
    expect(t.sent[0]!.ops.map((o) => o.client_react_id)).toEqual(['r2']);
    expect(t.pending.load(t.clock.now()).map((o) => o.clientReactId)).toEqual(['r2']);
    expect(t.traces).toContainEqual(['r1', 'A4']);
    expect(t.lane.state('r1')).toBe('A0');
    expect(t.lane.state('r2')).toBe('A6');
  });
});

describe('sender lane: resend and backoff', () => {
  let t: Rig;
  beforeEach(() => { t = setup(); t.lane.tap(add(1, 100, '❤️')); });

  it('no ACK in 5 s resends the same body', () => {
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(5_000);
    expect(t.sent).toHaveLength(1);
    expect(t.lane.state('r1')).toBe('A7');
    t.clock.advance(1_000);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.ops).toEqual(t.sent[0]!.ops);
    expect(t.sent[1]!.conv).toBe(1);
  });

  it('backoff 1, 2, 4 … capped at 30 s with jitter', () => {
    t.clock.advance(500);
    t.clock.advance(150_000);
    const waits = t.sent.slice(1).map((s, i) => s.at - t.sent[i]!.at - 5_000);
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it('jitter is ±20 %', () => {
    const lo = setup();
    lo.set({ random: 0 });
    lo.lane.tap(add(1, 100, '❤️'));
    lo.clock.advance(500 + 5_000 + 800);
    expect(lo.sent).toHaveLength(2);
    const hi = setup();
    hi.set({ random: 1 });
    hi.lane.tap(add(1, 100, '❤️'));
    hi.clock.advance(500 + 5_000 + 1_199);
    expect(hi.sent).toHaveLength(1);
    hi.clock.advance(1);
    expect(hi.sent).toHaveLength(2);
  });

  it('RATE_LIMITED waits retry_after_ms then resends the same batch, never re-merged', async () => {
    t.clock.advance(500);
    await t.lane.onAck({ conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 2_000 });
    t.lane.tap(add(1, 100, '👍'));
    t.clock.advance(1_999);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.ops).toEqual(t.sent[0]!.ops);
    expect(t.sent[1]!.ops.map((o) => o.client_react_id)).toEqual(['r1']);
  });

  it('RETRY resends the same batch after the backoff', async () => {
    t.clock.advance(500);
    await t.lane.onAck({ conv: 1, ids: ['r1'], status: 'RETRY' });
    t.clock.advance(999);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sent).toHaveLength(2);
  });

  it('a transmit the socket did not take goes the retry way, not into a hot loop', () => {
    t.set({ transmit: false });
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(999);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sent).toHaveLength(2);
  });

  it('give up after 1 day drops op and clears overlay', () => {
    t.clock.advance(500);
    expect(t.lane.overlay(1, 100)).toHaveLength(1);
    t.clock.jump(PENDING_REACT_TTL_MS + 1);
    t.clock.advance(60_000);
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.pending.load(t.clock.now())).toEqual([]);
    expect(t.lane.state('r1')).toBe('A0');
    expect(t.changed.at(-1)).toBe(1);
    const sends = t.sent.length;
    t.clock.advance(120_000);
    expect(t.sent).toHaveLength(sends);
  });
});

describe('sender lane: ACK', () => {
  let t: Rig;
  beforeEach(() => { t = setup(); t.lane.tap(add(1, 100, '❤️')); t.clock.advance(500); });

  it('ACK with other ids is ignored', async () => {
    await t.lane.onAck(ok(1, ['other'], [state(100, 9, { '❤️': 1 }, ['❤️'])]));
    expect(t.acked).toEqual([]);
    expect(t.pending.load(t.clock.now())).toHaveLength(1);
    expect(t.lane.state('r1')).toBe('A6');
  });

  it('ACK for another chat is ignored', async () => {
    await t.lane.onAck(ok(2, ['r1'], []));
    expect(t.acked).toEqual([]);
  });

  it('ACK OK removes ops from pending and keeps overlay until reaction_rev ≥ ack rev', async () => {
    await t.lane.onAck(ok(1, ['r1'], [state(100, 5, { '❤️': 1 }, ['❤️'])]));
    expect(t.acked).toEqual([{ conv: 1, msgs: [state(100, 5, { '❤️': 1 }, ['❤️'])] }]);
    expect(t.pending.load(t.clock.now())).toEqual([]);
    expect(t.lane.overlay(1, 100)).toEqual([{ reactKey: '❤️', op: 'add', delta: 1 }]);
    expect(t.lane.state('r1')).toBe('A8');
    t.lane.observed(1, 100, 4);
    expect(t.lane.overlay(1, 100)).toHaveLength(1);
    t.changed.length = 0;
    t.lane.observed(1, 100, 5);
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.changed).toEqual([1]);
    expect(t.lane.state('r1')).toBe('A0');
  });

  it('an overlay no page read ever clears is not drawn for ever', async () => {
    await t.lane.onAck(ok(1, ['r1'], [state(100, 5, { '❤️': 1 }, ['❤️'])]));
    t.clock.advance(4_999);
    expect(t.lane.overlay(1, 100)).toHaveLength(1);
    t.clock.advance(1);
    expect(t.lane.overlay(1, 100)).toEqual([]);
  });

  it('late ACK after a newer pull is skipped', async () => {
    t.set({ applied: () => false });
    await t.lane.onAck(ok(1, ['r1'], [state(100, 3, { '❤️': 1 }, ['❤️'])]));
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.pending.load(t.clock.now())).toEqual([]);
    expect(t.lane.state('r1')).toBe('A0');
  });

  it('rejected op clears overlay and never resends', async () => {
    await t.lane.onAck(ok(1, ['r1'], [], [{ client_react_id: 'r1', code: 'unknown_message' }]));
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.pending.load(t.clock.now())).toEqual([]);
    t.clock.advance(300_000);
    expect(t.sent).toHaveLength(1);
  });

  it('the overlay shows the ACKed op and the ones that wait behind it', async () => {
    t.lane.tap(add(1, 100, '👍'));
    await t.lane.onAck(ok(1, ['r1'], [state(100, 2, { '❤️': 1 }, ['❤️'])]));
    expect(t.lane.overlay(1, 100).map((e) => e.reactKey)).toEqual(['❤️', '👍']);
  });

  it('the ACK of a resend starts the next batch', async () => {
    t.lane.tap(add(1, 100, '👍'));
    t.clock.advance(500);
    await t.lane.onAck(ok(1, ['r1'], [state(100, 1, { '❤️': 1 }, ['❤️'])]));
    t.clock.advance(500);
    expect(t.sent.map((s) => s.ops.map((o) => o.client_react_id))).toEqual([['r1'], ['r2']]);
  });

  it('a store write that fails is not an ACK: the batch is resent', async () => {
    const t2 = setup({ applyAck: async () => { throw new Error('disk'); } });
    t2.lane.tap(add(1, 100, '❤️'));
    t2.clock.advance(500);
    await t2.lane.onAck(ok(1, ['r1'], [state(100, 1, { '❤️': 1 }, ['❤️'])]));
    expect(t2.pending.load(t2.clock.now())).toHaveLength(1);
    t2.clock.advance(1_000);
    expect(t2.sent).toHaveLength(2);
  });
});

describe('sender lane: disconnect, reconnect, app start', () => {
  it('onDisconnect keeps inFlight and pending and stops timers', () => {
    const t = setup();
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    expect(t.lane.state('r1')).toBe('A10');
    t.clock.advance(120_000);
    expect(t.sent).toHaveLength(1);
    expect(t.pending.load(t.clock.now())).toHaveLength(1);
    expect(t.clock.pendingTimers()).toBe(0);
    // A tap while offline stays pending and does not send.
    t.lane.tap(add(2, 200, '👍'));
    t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    expect(t.pending.load(t.clock.now())).toHaveLength(2);
  });

  it('onReconnect pulls, then resends inFlight, then flushes', async () => {
    const t = setup();
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    t.lane.tap(add(2, 200, '👍'));
    t.clock.advance(500);
    t.log.length = 0;
    await t.lane.onReconnect();
    expect(t.log).toEqual(['pull', 'transmit:1:r1', 'transmit:2:r2']);
    expect(t.sent[1]!.ops).toEqual(t.sent[0]!.ops);
  });

  it('nothing is sent while the reconnect pull runs; what was tapped meanwhile goes after it', async () => {
    let finish!: () => void;
    const t = setup({ pull: () => new Promise<void>((resolve) => { finish = resolve; }) });
    t.lane.onDisconnect();
    const reconnect = t.lane.onReconnect();
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(1_000);
    expect(t.sent).toEqual([]);
    finish();
    await reconnect;
    expect(t.sent).toHaveLength(1);
  });

  it('a drop during the pull cancels that reconnect: no resend from it', async () => {
    let finish!: () => void;
    const t = setup({ pull: () => new Promise<void>((resolve) => { finish = resolve; }) });
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    const reconnect = t.lane.onReconnect();
    t.lane.onDisconnect();
    finish();
    await reconnect;
    expect(t.sent).toHaveLength(1);
  });

  it('a pull that hangs holds the resend back only REACT_PULL_TIMEOUT_MS, then the batch goes out', async () => {
    const t = setup({ pull: () => new Promise<void>(() => undefined) });
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    const reconnect = t.lane.onReconnect();
    t.lane.tap(add(2, 200, '👍'));
    t.clock.advance(REACT_PULL_TIMEOUT_MS - 1);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(1);
    await reconnect;
    expect(t.sent.map((s) => s.conv)).toEqual([1, 1, 2]);
  });

  it('a slow first pull at app start does not block sending after the timeout either', async () => {
    const t = setup({ pull: () => new Promise<void>(() => undefined) }, [{ clientReactId: 'old', conv: 1, serverId: 100, op: 'add', emoji: '❤️', at: START - 1, seq: 1 }]);
    const start = t.lane.onAppStart();
    t.clock.advance(REACT_PULL_TIMEOUT_MS);
    await start;
    expect(t.sent).toHaveLength(1);
  });

  it('a pull that answers in time cancels its timeout', async () => {
    const t = setup();
    await t.lane.onAppStart();
    expect(t.clock.pendingTimers()).toBe(0);
  });

  it('ACK lost and socket dropped: the reconnect pull holds the new rev, the resend is deduped and clears the overlay', async () => {
    const t = setup();
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    expect(t.lane.overlay(1, 100)).toHaveLength(1);
    t.lane.onDisconnect(); // the server applied the batch (rev 2) but its ACK never came
    await t.lane.onReconnect();
    t.set({ applied: () => false }); // the pull stored rev 2 first, so the ACK's state is not newer than the store's
    await t.lane.onAck(ok(1, ['r1'], [state(100, 2, { '❤️': 1 }, ['❤️'])]));
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.ops).toEqual(t.sent[0]!.ops);
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.pending.load(t.clock.now())).toEqual([]);
  });

  it('a pull that fails does not stop the resend', async () => {
    const t = setup({ pull: async () => { throw new Error('offline'); } });
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    await t.lane.onReconnect();
    expect(t.sent).toHaveLength(2);
  });

  it('ACK lost and socket dropped: the resent batch is answered by the first ACK', async () => {
    const t = setup();
    t.lane.tap(add(1, 100, '❤️'));
    t.clock.advance(500);
    t.lane.onDisconnect();
    await t.lane.onReconnect();
    await t.lane.onAck(ok(1, ['r1'], [state(100, 2, { '❤️': 1 }, ['❤️'])]));
    expect(t.pending.load(t.clock.now())).toEqual([]);
  });

  it('onAppStart loads pending, pulls, resends, flushes', async () => {
    const stored: PendingOp[] = [
      { clientReactId: 'old2', conv: 1, serverId: 100, op: 'add', emoji: '👍', effect: 'big', at: START - 1_000, seq: 8 },
      { clientReactId: 'old1', conv: 1, serverId: 100, op: 'add', emoji: '❤️', at: START - 2_000, seq: 7 },
    ];
    const t = setup({}, stored);
    expect(t.lane.state('old1')).toBe('A0');
    await t.lane.onAppStart();
    expect(t.log).toEqual(['pull', 'transmit:1:old1,old2']);
    expect(t.sent[0]!.ops).toEqual([
      { client_react_id: 'old1', msg: 100, op: 'add', emoji: '❤️' },
      { client_react_id: 'old2', msg: 100, op: 'add', emoji: '👍', effect: 'big' },
    ]);
    // A restored op is not drawn as a +1: the pull may already hold it.
    expect(t.lane.overlay(1, 100)).toEqual([]);
    expect(t.lane.sendingMark(1, 100)).toBe(true);
    await t.lane.onAck(ok(1, ['old1', 'old2'], [state(100, 4, { '❤️': 1, '👍': 1 }, ['❤️', '👍'])]));
    expect(t.lane.sendingMark(1, 100)).toBe(false);
    expect(t.pending.load(t.clock.now())).toEqual([]);
  });

  it('onAppStart drops what is older than 1 day', async () => {
    const t = setup({}, [{ clientReactId: 'old', conv: 1, serverId: 100, op: 'add', emoji: '❤️', at: START - PENDING_REACT_TTL_MS - 1, seq: 1 }]);
    await t.lane.onAppStart();
    expect(t.sent).toEqual([]);
  });

  it('new taps after a restart come after the restored ones', async () => {
    const t = setup({}, [{ clientReactId: 'old', conv: 1, serverId: 100, op: 'add', emoji: '❤️', at: START - 1, seq: 40 }]);
    t.lane.tap(add(1, 100, '👍'));
    await t.lane.onAppStart();
    expect(t.sent[0]!.ops.map((o) => o.client_react_id)).toEqual(['old', 'r1']);
  });
});

describe('sender lane: a message without server_id', () => {
  it('op waits while message has no server_id, goes after messageAcked', () => {
    const t = setup();
    t.lane.tap(add(1, null, '❤️', { clientMsgId: 'c-1' }));
    expect(t.lane.state('r1')).toBe('A2');
    // Shown at once on my own unsent message, found by its client_msg_id.
    expect(t.lane.overlay(1, null, 'c-1')).toEqual([{ reactKey: '❤️', op: 'add', delta: 1 }]);
    t.clock.advance(500);
    expect(t.sent).toEqual([]);
    expect(t.pending.load(t.clock.now())[0]!.serverId).toBeNull();
    t.lane.messageAcked('c-1', 900);
    expect(t.pending.load(t.clock.now())[0]!.serverId).toBe(900);
    t.clock.advance(500);
    expect(t.sent[0]!.ops).toEqual([{ client_react_id: 'r1', msg: 900, op: 'add', emoji: '❤️' }]);
    // The same message is found by its server_id now.
    expect(t.lane.overlay(1, 900)).toEqual([{ reactKey: '❤️', op: 'add', delta: 1 }]);
  });
});

describe('sender lane: overlay', () => {
  it('consecutive adds of one react sum, a clear hides all of mine', () => {
    const t = setup();
    t.lane.tap(add(1, 100, '❤️'));
    t.lane.tap(add(1, 100, '❤️'));
    t.lane.tap(add(1, 100, '👍'));
    expect(t.lane.overlay(1, 100)).toEqual([{ reactKey: '❤️', op: 'add', delta: 2 }, { reactKey: '👍', op: 'add', delta: 1 }]);
    expect(t.lane.overlay(1, 101)).toEqual([]);
    expect(t.changed).toEqual([1, 1, 1]);
  });
});

describe('sender lane: spam', () => {
  /** 20 taps a second for 10 s on one message, every batch answered `rtt` ms after it was sent. */
  async function spam(rtt: number) {
    const t = setup();
    const answers: { at: number; ids: string[] }[] = [];
    let taps = 0;
    for (let ms = 0; ms < 10_000; ms += 50) {
      for (const a of answers.filter((x) => x.at <= t.clock.now() + 50)) {
        answers.splice(answers.indexOf(a), 1);
        t.clock.advance(Math.max(0, a.at - t.clock.now()));
        await t.lane.onAck(ok(1, a.ids, [state(100, a.at, { '❤️': taps }, ['❤️'])]));
      }
      const before = t.sent.length;
      t.lane.tap(add(1, 100, '❤️'));
      taps += 1;
      t.clock.advance(50);
      for (const s of t.sent.slice(before)) answers.push({ at: s.at + rtt, ids: s.ops.map((o) => o.client_react_id) });
      // Sends made by the clock steps above (flush timers) are recorded too.
      for (const s of t.sent) if (!answers.some((a) => a.ids.join() === s.ops.map((o) => o.client_react_id).join())) answers.push({ at: s.at + rtt, ids: s.ops.map((o) => o.client_react_id) });
    }
    return { sent: t.sent, taps, seconds: (t.clock.now() - START) / 1000 };
  }

  it.each([20, 100, 400])('20 taps a second: never more than one batch per 500 ms step, and no tap is lost (ACK after %i ms)', async (rtt) => {
    const { sent, taps, seconds } = await spam(rtt);
    const gaps = sent.slice(1).map((s, i) => s.at - sent[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(500);
    // Every tap is in some batch (the last ones may still wait for the next step).
    expect(sent.flatMap((s) => s.ops).length).toBeGreaterThanOrEqual(taps - 20);
    // At most one request per step: under 3.4 a second, and fewer the slower the answers are.
    expect(sent.length / seconds).toBeLessThan(1000 / 500 + 0.1);
  });
});
