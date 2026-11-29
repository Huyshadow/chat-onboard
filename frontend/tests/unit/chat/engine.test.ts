import { READ_DEBOUNCE_MS } from '../../../src/chat/application/receipts';
import { describe, expect, it } from 'vitest';
import { createChatEngine, IDLE_DIFFERENCE_MS } from '../../../src/chat/application/engine';
import type { ChatCommand, ChatEngineDeps, ChatEngineState, DifferencePageIn, DifferencePort } from '../../../src/chat/application/chat-engine';
import type { Update } from '../../../src/chat/application/inbound-queue';
import type { ReactSaved, StoredMessage, SyncPage } from '../../../src/shared/domain/chat-domain';
import type { ReactsSaved } from '../../../src/chat/application/react-apply';
import type { OutboxEntry } from '../../../src/chat/application/persistence';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// v1/1 receive (spec §6.3, §10 F3/F4/F6/F9, G3/G6/G10, §11 D3): the engine receives only through the pts inbound queue.

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function msg(convId: number, serverId: number, sender = 'alice', extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId, serverId, serverMsgId: `s${convId}-${serverId}`, sender, body: `m${serverId}`, ts: 1_000 + serverId, ...extra };
}

function upd(pts: number, convId: number, serverId: number, sender = 'alice'): Update {
  return { pts, ptsCount: 1, kind: 'message', convId, serverId, message: msg(convId, serverId, sender) };
}

const page = (updates: Update[], pts: number, more = false): DifferencePageIn => ({ updates, pts, more, receipts: [] });

class FakeDifferenceError extends Error {
  constructor(readonly kind: string) { super(kind); }
  get retryable() { return this.kind === 'unavailable'; }
}

type Answer = DifferencePageIn | { retryAfterMs: number } | Error;

function setup(opts: { initial?: ChatEngineState; apply?: (page: SyncPage) => Promise<ReactSaved[] | void>; now?: number; persist?: () => Promise<boolean> } = {}) {
  const clock = createFakeScheduler();
  const sent: ChatCommand[] = [];
  const applied: SyncPage[] = [];
  const changed: number[] = [];
  const phases: string[] = [];
  const asked: number[] = [];
  const answers: Answer[] = [];
  const pendingAsks: ((a: Answer) => void)[] = [];
  const offsets: number[] = [];
  const tooFar: unknown[] = [];
  const reacts: ReactsSaved[][] = [];
  const states: unknown[] = [];
  let ended = 0;
  let resets = 0;
  const api: DifferencePort = {
    getDifference(pts) {
      asked.push(pts);
      const next = answers.shift();
      const settle = (a: Answer) => (a instanceof Error ? Promise.reject(a) : Promise.resolve(a));
      if (next) return settle(next);
      return new Promise<Answer>((resolve) => pendingAsks.push(resolve)).then(settle);
    },
    reset() { resets++; },
  };
  const deps: ChatEngineDeps = {
    user: 'bob',
    send: (c) => sent.push(c),
    persistState: opts.persist ?? (() => Promise.resolve(true)),
    changed: (c) => changed.push(c),
    phase: (p) => phases.push(p),
    schedule: clock.schedule,
    random: () => 0.5,
    now: () => opts.now ?? 5_000,
    applyUpdates: (p) => {
      applied.push(p);
      return opts.apply ? opts.apply(p) : Promise.resolve();
    },
    difference: () => api,
    saveServerOffset: (ms) => { offsets.push(ms); return Promise.resolve(); },
    sessionEnded: () => { ended++; },
    tooFar: (s) => { tooFar.push(s); },
    reactsSaved: (r) => { reacts.push(r); },
    sendState: (convId, status) => { states.push({ convId, ...status }); },
  };
  const engine = createChatEngine(deps, opts.initial);
  return {
    engine, clock, sent, applied, changed, phases, asked, answers, pendingAsks, offsets, tooFar, reacts, states,
    ended: () => ended, resets: () => resets,
    sends: () => sent.flatMap((c) => c.type === 'sendBatch' ? c.items.map((item) => item.clientMsgId) : []),
  };
}

const entry = (clientMsgId: string, convId = 1): OutboxEntry => ({ clientMsgId, convId, body: clientMsgId, ts: 1, state: 'pending' });

describe('engine: SEND_BATCH', () => {
  it('save and SEND start together (send doesn\'t wait for save)', async () => {
    let saves = 0;
    // The save never settles: the SEND_BATCH must still go out.
    const t = setup({ persist: () => { saves++; return new Promise<boolean>(() => {}); } });
    t.engine.onConnected();
    void t.engine.submit(entry('a'));
    t.clock.advance(0);
    expect(saves).toBeGreaterThan(0);
    expect(t.sends()).toEqual(['a']);
  });

  it('ack ok → sent after the pts save, never before ACK', async () => {
    let commit!: () => void;
    const t = setup({ apply: () => new Promise<void>((resolve) => { commit = resolve; }) });
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    await t.engine.submit(entry('b'));
    t.clock.advance(0);
    await flush();
    // Before the ACK nothing is written as sent: no applyUpdates, the rows are pending.
    expect(t.applied).toEqual([]);
    expect(t.engine.sendStatus(1).pending).toBe(2);
    expect(t.sent).toContainEqual(expect.objectContaining({
      type: 'sendBatch', convId: 1, items: [expect.objectContaining({ clientMsgId: 'a' }), expect.objectContaining({ clientMsgId: 'b' })],
    }));
    t.engine.handle({
      type: 'ackBatch', convId: 1, items: [
        { clientMsgId: 'a', status: 'ok', serverId: 1, serverMsgId: 's1', ts: 5, pts: 1, ptsCount: 1 },
        { clientMsgId: 'b', status: 'dup', serverId: 2, serverMsgId: 's2', ts: 6, pts: 2, ptsCount: 1 },
      ],
    });
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]?.messages.map((m) => m.serverId)).toEqual([1, 2]);
    expect(t.engine.outbox.size).toBe(2);
    commit();
    await flush();
    expect(t.engine.pts).toBe(2);
    expect(t.engine.outbox.size).toBe(0);
  });

  it('rate_limited → state rate_limited, no drop', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    t.clock.advance(0);
    const batch = t.sent.at(-1);
    expect(batch).toMatchObject({ type: 'sendBatch' });
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'rate_limited', retryAfterMs: 100, items: [] });
    expect(t.engine.sendStatus(1)).toEqual({ pending: 1, sendState: 'rate_limited' });
    expect(t.engine.outbox.get('a')?.state).toBe('pending');
    expect(t.engine.outbox.get('a')?.attempts).toBeUndefined();
    t.clock.advance(99);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sent).toEqual([batch, batch]);
  });

  it('rate_limited publishes retry_after with the state (v1/6 toast, R3)', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'rate_limited', retryAfterMs: 4_000, items: [] });
    expect(t.states.at(-1)).toEqual({ convId: 1, pending: 1, sendState: 'rate_limited', retryAfterMs: 4_000 });
    // The pull-style status stays what it was: pending and state.
    expect(t.engine.sendStatus(1)).toEqual({ pending: 1, sendState: 'rate_limited' });
  });

  it('rejected/id_reused → failed', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    await t.engine.submit(entry('b'));
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [
      { clientMsgId: 'a', status: 'rejected', code: 'id_reused' },
      { clientMsgId: 'b', status: 'rejected', code: 'not_allowed' },
    ] });
    expect(t.engine.outbox.get('a')?.state).toBe('failed');
    expect(t.engine.outbox.get('b')?.state).toBe('failed');
    expect(t.engine.sendStatus(1)).toEqual({ pending: 0, sendState: 'idle' });
    t.clock.advance(60_000);
    expect(t.sends()).toEqual(['a', 'b']);
  });

  it('dup → sent with old server_id', async () => {
    const t = setup();
    t.engine.onConnected();
    t.pendingAsks.shift()!(page([], 9));
    await flush();
    await t.engine.submit(entry('a'));
    t.clock.advance(0);
    // The server had it already (a resend after a lost ACK): it answers with the first commit's ids and pts.
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [{ clientMsgId: 'a', status: 'dup', serverId: 3, serverMsgId: 's3', ts: 7, pts: 10, ptsCount: 1 }] });
    await flush();
    expect(t.applied.at(-1)?.messages).toEqual([expect.objectContaining({ clientMsgId: 'a', serverId: 3, serverMsgId: 's3' })]);
    expect(t.engine.outbox.has('a')).toBe(false);
    expect(t.sends()).toEqual(['a']);
  });

  it('save fails → ACKed row stays sent in memory, written next flush', async () => {
    let fail = true;
    const t = setup({ apply: () => fail ? Promise.reject(new Error('disk busy')) : Promise.resolve() });
    t.engine.onConnected();
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    await t.engine.submit(entry('a'));
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [
      { clientMsgId: 'a', status: 'ok', serverMsgId: 's1', serverId: 1, pts: 1, ptsCount: 1 },
    ] });
    await flush();
    expect(t.engine.pts).toBe(0);
    expect(t.engine.sendStatus(1).pending).toBe(0);
    fail = false;
    t.engine.onDisconnected();
    t.engine.onConnected();
    const update = { ...upd(1, 1, 1, 'bob'), message: msg(1, 1, 'bob', { clientMsgId: 'a' }) };
    t.answers.push(page([update], 1));
    t.clock.advance(1_000);
    await flush();
    expect(t.sends()).toEqual(['a']);
    expect(t.engine.pts).toBe(1);
    expect(t.engine.outbox.has('a')).toBe(false);
  });
});

// v1/6 Task 2 (spec §6.3, Ruling R1): tap to retry resends the SAME client_msg_id with attempts reset; a failed row is
// never sent again by the engine on its own.
async function failAfterFiveRetries(t: ReturnType<typeof setup>, id: string) {
  t.engine.onConnected();
  await t.engine.submit(entry(id));
  t.clock.advance(0);
  for (let n = 0; n < 5; n++) {
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'retry', items: [] });
    t.clock.advance(60_000);
  }
}

describe('engine: tap to retry (v1/6)', () => {
  it('retry keeps the client_msg_id and resets attempts', async () => {
    const t = setup();
    await failAfterFiveRetries(t, 'a');
    expect(t.engine.outbox.get('a')).toMatchObject({ state: 'failed', attempts: 5 });
    const before = t.sends().length;
    expect(t.engine.retry('a')).toBe(true);
    const row = t.engine.outbox.get('a')!;
    expect(row.state).toBe('pending');
    expect(row.attempts).toBeUndefined();
    expect(row.clientMsgId).toBe('a');
    t.clock.advance(0);
    expect(t.sends().slice(before)).toEqual(['a']);
    expect(t.engine.sendStatus(1).pending).toBe(1);
    // The next failure ladder starts from the first rung again, not from where the last one ended.
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'retry', items: [] });
    expect(t.engine.outbox.get('a')?.attempts).toBe(1);
  });

  it('failed rows are never auto-resent on reconnect', async () => {
    const t = setup();
    await failAfterFiveRetries(t, 'a');
    const before = t.sends().length;
    t.engine.onDisconnected();
    t.engine.onConnected();
    t.clock.advance(120_000);
    await flush();
    expect(t.sends()).toHaveLength(before);
    expect(t.engine.outbox.get('a')?.state).toBe('failed');
    expect(t.engine.sendStatus(1).pending).toBe(0);
  });

  it('a pending or sent row is not retried (nothing to tap)', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    expect(t.engine.retry('a')).toBe(false);
    expect(t.engine.retry('nope')).toBe(false);
  });
});

describe('engine: catch-up gate (D3)', () => {
  it('recovered rows wait for caught-up, new ones don\'t (D3)', async () => {
    const t = setup({ initial: { outbox: new Map([['r1', entry('r1')]]) } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    // Catch-up is in flight: the crash-recovered row waits for it.
    expect(t.asked).toEqual([0]);
    expect(t.sends()).toEqual([]);
    // A new message goes at once; dedupe and server_id keep it safe and ordered.
    await t.engine.submit({ clientMsgId: 'n1', convId: 1, body: 'new', ts: 2 });
    t.clock.advance(0);
    expect(t.sends()).toEqual(['n1']);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [{ status: 'ok', clientMsgId: 'n1', serverId: 1, serverMsgId: 's1', pts: 1, ptsCount: 1 }] });
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.clock.advance(0);
    expect(t.sends()).toEqual(['n1', 'r1']);
    expect(t.phases.at(-1)).toBe('online');
  });
});

describe('engine: crash recovery (v1/2 Task 9)', () => {
  const mine = (pts: number, serverId: number, clientMsgId: string): Update => ({
    pts, ptsCount: 1, kind: 'message', convId: 1, serverId,
    message: msg(1, serverId, 'bob', { clientMsgId, body: clientMsgId }),
  });

  it('A, B on server → marked sent by getDifference; only C resent', async () => {
    const t = setup({ initial: { outbox: new Map([['a', entry('a')], ['b', entry('b')], ['c', entry('c')]]) } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    t.clock.advance(0);
    expect(t.sends()).toEqual([]);
    // The crash came after A and B committed: getDifference brings them back as my rows (sender, device, client_msg_id).
    t.pendingAsks.shift()!(page([mine(1, 1, 'a'), mine(2, 2, 'b')], 2));
    await flush();
    t.clock.advance(0);
    expect(t.applied.at(-1)!.messages.map((m) => m.clientMsgId)).toEqual(['a', 'b']);
    expect([...t.engine.outbox.keys()]).toEqual(['c']);
    expect(t.sends()).toEqual(['c']);
  });

  it('page held msgs are sent after recovered ones, in id order', async () => {
    const t = setup({ initial: { outbox: new Map([['1001', entry('1001')], ['1002', entry('1002')]]) } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    // Held in the Page before ENGINE_READY: they wait with the recovered rows.
    await t.engine.submit({ clientMsgId: '1003', convId: 1, body: 'h1', ts: 1003 }, undefined, true);
    await t.engine.submit({ clientMsgId: '1004', convId: 1, body: 'h2', ts: 1004 }, undefined, true);
    t.clock.advance(0);
    expect(t.sends()).toEqual([]);
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.clock.advance(0);
    expect(t.sent).toEqual([expect.objectContaining({ type: 'sendBatch', items: ['1001', '1002', '1003', '1004'].map((clientMsgId) => expect.objectContaining({ clientMsgId })) })]);
    // After the first catch-up, a held flag no longer holds anything.
    t.engine.handle({ type: 'ackBatch', convId: 1, items: ['1001', '1002', '1003', '1004'].map((id, i) => ({ clientMsgId: id, status: 'ok' as const, serverId: i + 1, serverMsgId: `s${i}`, pts: i + 1, ptsCount: 1 })) });
    await flush();
    await t.engine.submit({ clientMsgId: '1005', convId: 1, body: 'late', ts: 1005 }, undefined, true);
    t.clock.advance(0);
    expect(t.sends().at(-1)).toBe('1005');
  });
});

describe('engine: receive through the inbound queue', () => {
  it('not shown until saved', async () => {
    let release!: () => void;
    const t = setup({ apply: () => new Promise<void>((r) => { release = r; }) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.engine.handle({ type: 'msgBatch', updates: [upd(1, 3, 1)] });
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.changed).toEqual([]);
    release();
    await flush();
    expect(t.changed).toEqual([3]);
  });

  it('one page is one applyUpdates: messages, synced_id and pts together', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 3, 1), upd(2, 3, 2), upd(3, 4, 1)], 3));
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.messages.map((m) => [m.convId, m.serverId])).toEqual([[3, 1], [3, 2], [4, 1]]);
    expect(t.applied[0]!.syncedIds).toEqual(new Map([[3, 2], [4, 1]]));
    expect(t.applied[0]!.pts).toBe(3);
    expect(t.engine.pts).toBe(3);
  });

  it('a page re-applied after a rewind is the same idempotent write', async () => {
    let fail = true;
    const t = setup({ apply: () => (fail ? Promise.reject(new Error('disk')) : Promise.resolve()) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 3, 1)], 1));
    await flush();
    expect(t.engine.pts).toBe(0);
    fail = false;
    t.answers.push(page([upd(1, 3, 1)], 1));
    t.clock.advance(20_000);
    await flush();
    expect(t.applied.map((p) => p.messages.map((m) => m.serverId))).toEqual([[1], [1]]);
    expect(t.engine.pts).toBe(1);
    expect(t.changed).toEqual([3]);
  });

  it('ACK enters the queue at its pts', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 4));
    await flush();
    await t.engine.submit({ clientMsgId: 'c1', convId: 2, body: 'hi', ts: 9 });
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 2, items: [{ status: 'ok', clientMsgId: 'c1', serverMsgId: 'sv', serverId: 11, ts: 99, pts: 5, ptsCount: 1 }] });
    await flush();
    const own = t.applied.at(-1)!;
    expect(own.pts).toBe(5);
    expect(own.messages).toEqual([expect.objectContaining({ convId: 2, serverId: 11, sender: 'bob', body: 'hi', clientMsgId: 'c1' })]);
    expect(own.syncedIds).toEqual(new Map([[2, 11]]));
    expect(t.engine.pts).toBe(5);
    expect(t.engine.outbox.has('c1')).toBe(false);
  });

  it('an ACK whose save fails keeps the outbox row (not sent again) until a later save stores the message', async () => {
    let failOwn = true;
    const t = setup({ apply: (p) => (failOwn && p.messages.some((m) => m.clientMsgId === 'c1') ? (failOwn = false, Promise.reject(new Error('busy'))) : Promise.resolve()) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 4));
    await flush();
    await t.engine.submit({ clientMsgId: 'c1', convId: 2, body: 'hi', ts: 9 });
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 2, items: [{ status: 'ok', clientMsgId: 'c1', serverMsgId: 'sv', serverId: 11, ts: 99, pts: 5, ptsCount: 1 }] });
    await flush();
    // The save failed: the bubble must not vanish, and the ACKed row is not sent again.
    expect(t.engine.pts).toBe(4);
    expect(t.engine.outbox.has('c1')).toBe(true);
    expect(t.sends()).toEqual(['c1']);
    // The queue asks again from its committed pts; getDifference brings the row from my own log (no client_msg_id).
    t.clock.advance(20_000);
    await flush();
    expect(t.asked).toEqual([0, 4]);
    t.pendingAsks.shift()!(page([upd(5, 2, 11, 'bob')], 5));
    await flush();
    expect(t.engine.pts).toBe(5);
    expect(t.engine.outbox.has('c1')).toBe(false);
    expect(t.sends()).toEqual(['c1']);
  });

  it('an ACK without pts asks getDifference after 500 ms', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 4));
    await flush();
    await t.engine.submit({ clientMsgId: 'c1', convId: 2, body: 'hi', ts: 9 });
    t.clock.advance(0);
    t.engine.handle({ type: 'ackBatch', convId: 2, items: [{ status: 'ok', clientMsgId: 'c1', serverMsgId: 'sv', serverId: 11, ts: 99 }] });
    await flush();
    expect(t.asked).toEqual([0]);
    t.clock.advance(499);
    expect(t.asked).toEqual([0]);
    t.clock.advance(1);
    expect(t.asked).toEqual([0, 4]);
  });

  it('retains a pruned ACK across disconnect and writes it without raising pts', async () => {
    const t = setup({ initial: { pts: 4 } });
    t.engine.onConnected();
    await t.engine.submit(entry('a'));
    t.clock.advance(0);
    t.engine.handle({
      type: 'ackBatch', convId: 1,
      items: [{ status: 'dup', clientMsgId: 'a', serverMsgId: 's1', serverId: 1 }],
    });
    t.engine.onDisconnected();
    t.clock.advance(500);
    t.engine.onConnected();
    t.clock.advance(500);
    await flush();
    expect(t.sends()).toEqual(['a']);
    expect(t.applied.at(-1)).toMatchObject({ pts: 4, messages: [{ clientMsgId: 'a', serverId: 1 }] });
    expect(t.engine.outbox.has('a')).toBe(false);
  });

  it('SYNC_NEEDED asks getDifference from my pts', async () => {
    const t = setup({ initial: { pts: 7 } });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 7));
    await flush();
    t.engine.handle({ type: 'syncNeeded', pts: 40 });
    expect(t.asked).toEqual([7, 7]);
  });

  it('idle 15 min triggers getDifference', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    expect(IDLE_DIFFERENCE_MS).toBe(15 * 60_000);
    t.clock.advance(15 * 60_000 - 1);
    expect(t.asked).toEqual([0]);
    t.clock.advance(1);
    expect(t.asked).toEqual([0, 0]);
  });

  it('the first connect is the login trigger, a later one reconnect; back to front asks again', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.engine.front();
    expect(t.asked).toEqual([0, 0]);
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.engine.onDisconnected();
    t.engine.front();
    expect(t.asked).toEqual([0, 0]);
    t.engine.onConnected({ serverTs: 0 });
    expect(t.asked).toEqual([0, 0, 0]);
  });
});

describe('engine: getDifference outcomes', () => {
  it('429 waits Retry-After before asking again', async () => {
    const t = setup();
    t.answers.push({ retryAfterMs: 30_000 });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    t.clock.advance(29_999);
    expect(t.asked).toEqual([0]);
    t.clock.advance(1);
    expect(t.asked).toEqual([0, 0]);
  });

  it('a retryable error backs off and asks again', async () => {
    const t = setup();
    t.answers.push(new FakeDifferenceError('unavailable'));
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    expect(t.asked).toEqual([0]);
    t.clock.advance(20_000);
    expect(t.asked).toEqual([0, 0]);
  });

  it('forbidden, not_found and bad_request stop retrying and show sync_failed', async () => {
    for (const kind of ['forbidden', 'not_found', 'bad_request']) {
      const t = setup();
      t.answers.push(new FakeDifferenceError(kind));
      t.engine.onConnected({ serverTs: 0 });
      await flush();
      t.clock.advance(120_000);
      t.engine.front();
      t.engine.handle({ type: 'syncNeeded', pts: 3 });
      expect(t.asked).toEqual([0]);
      expect(t.phases.at(-1)).toBe('sync_failed');
    }
  });

  it('G3: session_ended stops the queues, keeps rows and goes to login', async () => {
    const t = setup({ initial: { outbox: new Map([['r1', entry('r1')]]) } });
    t.answers.push(new FakeDifferenceError('session_ended'));
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    expect(t.ended()).toBe(1);
    t.engine.handle({ type: 'msgBatch', updates: [upd(1, 3, 1)] });
    t.engine.front();
    await t.engine.submit({ clientMsgId: 'n1', convId: 1, body: 'x', ts: 2 });
    await flush();
    t.clock.advance(120_000);
    expect(t.asked).toEqual([0]);
    expect(t.applied).toEqual([]);
    expect(t.sends()).toEqual([]);
    // Rows are kept: nothing is dropped from the outbox.
    expect([...t.engine.outbox.keys()]).toEqual(['r1', 'n1']);
  });

  it('too far clears only changed chats, keeps unsent (D2)', async () => {
    const t = setup({ initial: {
      pts: 40, syncedIds: new Map([[1, 5], [2, 9]]), outbox: new Map([['u1', entry('u1', 1)]]),
      convs: new Map([[1, { cursor: 5, lastSeq: 5, readSeq: 5 }], [2, { cursor: 9, lastSeq: 9, readSeq: 9 }]]),
    } });
    // The server lost state (F6): the snapshot pts is lower than mine. Chat 1 moved past my synced_id, chat 2 did not.
    const heads = [{ convId: 1, lastServerId: 12, readId: 7 }, { convId: 2, lastServerId: 9, readId: 9 }];
    t.answers.push({ ...page([], 30), tooFar: { pts: 30, convs: heads } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    // One transaction: pts as given (snapshot), the heads; the store clears what moved.
    expect(t.applied).toEqual([{ messages: [], syncedIds: new Map(), pts: 30, snapshot: true, heads }]);
    expect(t.tooFar).toEqual([{ pts: 30, convs: heads, cleared: [1] }]);
    // A fresh queue continues from the snapshot pts, as a new getDifference loop.
    expect(t.resets()).toBe(1);
    expect(t.asked).toEqual([40, 30]);
    expect(t.engine.pts).toBe(30);
    expect(t.engine.convs.get(1)).toEqual({ cursor: 12, lastSeq: 12, readSeq: 7 });
    expect(t.engine.convs.get(2)).toEqual({ cursor: 9, lastSeq: 9, readSeq: 9 });
    expect(new Set(t.changed)).toEqual(new Set([1, 2]));
    // The unsent row is kept and goes once the new loop is caught up.
    expect([...t.engine.outbox.keys()]).toEqual(['u1']);
    t.pendingAsks.shift()!(page([upd(31, 1, 13)], 31));
    await flush();
    expect(t.applied.at(-1)).toMatchObject({ pts: 31, syncedIds: new Map([[1, 13]]) });
    t.clock.advance(0);
    expect(t.sends()).toEqual(['u1']);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a push that lands while the too_far snapshot saves is not saved by the old queue (its pts cannot climb back)', async () => {
    let release!: () => void;
    const t = setup({
      initial: { pts: 40, syncedIds: new Map([[1, 5]]), convs: new Map([[1, { cursor: 5, lastSeq: 5, readSeq: 5 }]]) },
      apply: (p) => (p.snapshot ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve()),
    });
    // F6: the server lost state, so the snapshot pts (30) is below mine (40).
    const heads = [{ convId: 1, lastServerId: 12, readId: 7 }];
    t.answers.push({ ...page([], 30), tooFar: { pts: 30, convs: heads } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    expect(t.applied).toHaveLength(1);
    // A MSG_BATCH arrives while the snapshot transaction is in flight; the old queue (pts 40) would save it with its pts.
    t.engine.handle({ type: 'msgBatch', updates: [upd(45, 1, 13)] });
    await flush();
    release();
    await flush();
    expect(t.applied.filter((p) => !p.snapshot)).toEqual([]);
    expect(t.engine.pts).toBe(30);
    expect(t.asked).toEqual([40, 30]);
  });

  it('new device (pts 0): the too_far snapshot makes it usable', async () => {
    const t = setup();
    t.answers.push({ ...page([], 120), tooFar: { pts: 120, convs: [{ convId: 1, lastServerId: 40, readId: 38 }] } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    expect(t.asked).toEqual([0, 120]);
    expect(t.tooFar).toEqual([{ pts: 120, convs: [{ convId: 1, lastServerId: 40, readId: 38 }], cleared: [1] }]);
    t.pendingAsks.shift()!(page([], 120));
    await flush();
    expect(t.phases.at(-1)).toBe('online');
    expect(t.engine.convs.get(1)).toEqual({ cursor: 40, lastSeq: 40, readSeq: 38 });
    // READ may reach the head the snapshot named: it is this device's synced_id now.
    t.engine.markRead(1);
    t.clock.advance(READ_DEBOUNCE_MS);
    expect(t.sent).toContainEqual({ type: 'read', convId: 1, upTo: 40 });
  });

  it('an account with an empty log (too_far at pts 0 for pts 0) is caught up at once, not asked again forever', async () => {
    const t = setup();
    const snap = { pts: 0, convs: [{ convId: 1, lastServerId: 0, readId: 0 }] };
    t.answers.push({ ...page([], 0), tooFar: snap }, { ...page([], 0), tooFar: snap });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    t.clock.advance(5_000);
    await flush();
    // The snapshot named the pts that was asked: nothing is newer, so the new loop has nothing to fetch.
    expect(t.asked).toEqual([0]);
    expect(t.tooFar).toEqual([{ ...snap, cleared: [] }]);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a too_far snapshot whose save fails is asked again; nothing is cleared in memory', async () => {
    let fail = true;
    const t = setup({ apply: (p) => (p.snapshot && fail ? (fail = false, Promise.reject(new Error('busy'))) : Promise.resolve()) });
    const snap = { pts: 50, convs: [{ convId: 1, lastServerId: 9, readId: 2 }] };
    t.answers.push({ ...page([], 50), tooFar: snap }, { ...page([], 50), tooFar: snap });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    expect(t.tooFar).toEqual([]);
    expect(t.engine.convs.get(1)).toBeUndefined();
    t.clock.advance(20_000);
    await flush();
    expect(t.tooFar).toEqual([{ ...snap, cleared: [1] }]);
    expect(t.asked).toEqual([0, 0, 50]);
  });

  it('G10: a full disk on receive stops retrying and shows storage_full', async () => {
    const full = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    const t = setup({ apply: () => Promise.reject(full) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 3, 1)], 1));
    await flush();
    expect(t.phases.at(-1)).toBe('storage_full');
    t.clock.advance(120_000);
    t.engine.handle({ type: 'msgBatch', updates: [upd(2, 3, 2)] });
    t.engine.front();
    await flush();
    expect(t.asked).toEqual([0]);
    expect(t.applied).toHaveLength(1);
  });

  it('a chat with no receipt from the others yet reads as nothing delivered ("Sent"); an unknown chat has none', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 5, 1)], 1));
    await flush();
    expect(t.engine.receipts(5)).toEqual({ members: [] });
    expect(t.engine.receipts(6)).toBeNull();
  });

  it('page receipts are kept and shown', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!({ ...page([], 0), receipts: [{ convId: 3, user: 'alice', deliveredId: 4, readId: 2, readAt: null }] });
    await flush();
    expect(t.engine.receipts(3)).toEqual({ members: [{ userId: 'alice', deliveredId: 4, readId: 2, readAt: null }] });
  });
});

describe('engine: unread, read and recall in the apply transaction', () => {
  it('G6: my own message raises my read id in the same page', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 3, 1), upd(2, 3, 2, 'bob'), upd(3, 3, 3)], 3));
    await flush();
    expect(t.applied[0]!.readIds).toEqual(new Map([[3, 2]]));
    expect(t.engine.convs.get(3)).toEqual({ cursor: 3, lastSeq: 3, readSeq: 2 });
  });

  it('a recall update marks its target recalled in the same page', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    const recall: Update = { pts: 2, ptsCount: 1, kind: 'recall', convId: 3, serverId: 5, refSeq: 1, message: msg(3, 5, 'alice', { body: '' }) };
    // An original that getDifference joins as it is now: already recalled (body gone). A stored copy is blanked too.
    const recalledOriginal: Update = { ...upd(3, 3, 7), message: msg(3, 7, 'alice', { body: '' }), recalled: true };
    t.pendingAsks.shift()!(page([upd(1, 3, 1), recall, recalledOriginal], 3));
    await flush();
    expect(t.applied[0]!.recalls).toEqual([{ convId: 3, serverId: 1 }, { convId: 3, serverId: 7 }]);
    // The recall row itself is not a message to draw; it still counts towards synced_id.
    expect(t.applied[0]!.messages.map((m) => m.serverId)).toEqual([1, 7]);
    expect(t.applied[0]!.syncedIds).toEqual(new Map([[3, 7]]));
  });

  it('READ never goes past the committed synced_id', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    // 1 and 2 are saved; 4 arrives across a hole (pts 3 missing), so synced_id stays at 2.
    t.pendingAsks.shift()!(page([upd(1, 3, 1), upd(2, 3, 2)], 2));
    await flush();
    t.engine.handle({ type: 'msgBatch', updates: [upd(4, 3, 4)] });
    await flush();
    expect(t.engine.markRead(3)).toBe(2);
    t.clock.advance(READ_DEBOUNCE_MS);
    expect(t.sent.filter((c) => c.type === 'read')).toEqual([{ type: 'read', convId: 3, upTo: 2 }]);
  });
});

describe('engine: READ made offline (C3)', () => {
  it('is sent on the next connect', async () => {
    const t = setup({ initial: { syncedIds: new Map([[3, 4]]) } });
    expect(t.engine.markRead(3)).toBe(4);
    expect(t.sent.filter((c) => c.type === 'read')).toEqual([]);
    t.engine.onConnected({ serverTs: 0 });
    expect(t.sent.filter((c) => c.type === 'read')).toEqual([{ type: 'read', convId: 3, upTo: 4 }]);
  });
});

describe('engine: receipts', () => {
  it('DELIVERED never above committed synced_id', async () => {
    let release!: () => void;
    let hold = false;
    const t = setup({ apply: () => (hold ? new Promise<void>((r) => { release = r; }) : Promise.resolve()) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([upd(1, 3, 1), upd(2, 3, 2)], 2));
    await flush();
    t.engine.handle({ type: 'msgBatch', updates: [upd(4, 3, 4)] });
    await flush();
    hold = true;
    t.engine.handle({ type: 'msgBatch', updates: [upd(3, 3, 3)] });
    await flush();
    t.clock.advance(1_000);
    // 4 is saved but sits above the hole at 3; 3's save has not committed.
    expect(t.sent.filter((c) => c.type === 'delivered')).toEqual([{ type: 'delivered', items: [{ convId: 3, upTo: 2 }] }]);
    release();
    await flush();
    t.clock.advance(1_000);
    expect(t.sent.filter((c) => c.type === 'delivered')).toEqual([
      { type: 'delivered', items: [{ convId: 3, upTo: 2 }] },
      { type: 'delivered', items: [{ convId: 3, upTo: 4 }] },
    ]);
  });

  it('a too_far snapshot owes DELIVERED up to the head it commits as synced_id, for the chats whose head moved', async () => {
    const t = setup({ initial: { pts: 40, syncedIds: new Map([[2, 9]]), convs: new Map([[2, { cursor: 9, lastSeq: 9, readSeq: 9 }]]) } });
    // Chat 1 is new to this device, chat 2 did not move: only chat 1's synced_id rises.
    const heads = [{ convId: 1, lastServerId: 12, readId: 7 }, { convId: 2, lastServerId: 9, readId: 9 }];
    t.answers.push({ ...page([], 30), tooFar: { pts: 30, convs: heads } });
    t.engine.onConnected({ serverTs: 0 });
    await flush();
    t.clock.advance(1_000);
    expect(t.sent.filter((c) => c.type === 'delivered')).toEqual([{ type: 'delivered', items: [{ convId: 1, upTo: 12 }] }]);
  });
});

describe('engine: v1 receipts (v1/3)', () => {
  it('engine sends DELIVERED after the pts commit, not on push', async () => {
    let release!: () => void;
    const t = setup({ apply: () => new Promise<void>((r) => { release = r; }) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 0));
    await flush();
    t.engine.handle({ type: 'msgBatch', updates: [upd(1, 3, 1)] });
    await flush();
    t.clock.advance(5_000);
    // The push arrived and its save is still running: nothing is delivered yet.
    expect(t.sent.filter((c) => c.type === 'delivered')).toEqual([]);
    release();
    await flush();
    t.clock.advance(5_000);
    expect(t.sent.filter((c) => c.type === 'delivered')).toEqual([{ type: 'delivered', items: [{ convId: 3, upTo: 1 }] }]);
  });

  it('READ_ACK enters the inbound queue at its pts', async () => {
    const t = setup({ initial: { pts: 3, syncedIds: new Map([[3, 4]]) } });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 3));
    await flush();
    t.engine.markRead(3);
    t.clock.advance(READ_DEBOUNCE_MS);
    t.applied.length = 0;
    t.engine.handle({ type: 'readAck', convId: 3, upTo: 4, pts: 4, ptsCount: 1 });
    await flush();
    expect(t.applied.map((p) => p.pts)).toEqual([4]);
    expect(t.engine.pts).toBe(4);
    // nothing moved on the server (pts 0): no update, no refetch
    t.applied.length = 0;
    t.engine.handle({ type: 'readAck', convId: 3, upTo: 4, pts: 0, ptsCount: 0 });
    await flush();
    expect(t.applied).toEqual([]);
  });

  it('read update from MSG_BATCH sets my read_id and unread 0, and sends no READ of its own', async () => {
    const t = setup({ initial: { pts: 3, syncedIds: new Map([[3, 4]]), convs: new Map([[3, { cursor: 4, lastSeq: 4, readSeq: 0 }]]) } });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([], 3));
    await flush();
    t.sent.length = 0;
    t.engine.handle({ type: 'msgBatch', updates: [{ pts: 4, ptsCount: 1, kind: 'read', convId: 3, read: { upTo: 4, readAt: 900 } }] });
    await flush();
    expect(t.applied.at(-1)!.readIds).toEqual(new Map([[3, 4]]));
    expect(t.engine.convs.get(3)!.readSeq).toBe(4);
    expect(t.engine.markRead(3)).toBe(4);
    t.clock.advance(READ_DEBOUNCE_MS * 2);
    expect(t.sent.filter((c) => c.type === 'read')).toEqual([]);
  });

  it('receipts(conv) returns per member rows after restart', () => {
    const initial: ChatEngineState = {
      receipts: [
        { convId: 3, userId: 'bob', deliveredId: 9, readId: 9, readAt: 5 },
        { convId: 3, userId: 'alice', deliveredId: 9, readId: 7, readAt: 70 },
        { convId: 3, userId: 'carol', deliveredId: 8, readId: 0, readAt: null },
      ],
      convs: new Map([[3, { cursor: 9, lastSeq: 9, readSeq: 9 }]]),
    };
    const t = setup({ initial });
    expect(t.engine.receipts(3)).toEqual({ members: [
      { userId: 'alice', deliveredId: 9, readId: 7, readAt: 70 },
      { userId: 'carol', deliveredId: 8, readId: 0, readAt: null },
    ] });
  });
});

describe('engine: clock offset (F3)', () => {
  it('saves server_ts minus now on connect', () => {
    const t = setup({ now: 5_000 });
    t.engine.onConnected({ serverTs: 7_500 });
    expect(t.offsets).toEqual([2_500]);
  });

  it('skips a server_ts of 0', () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    t.engine.onConnected();
    expect(t.offsets).toEqual([]);
  });
});

describe('engine: react updates (spec §6.5, §8.8, F8)', () => {
  const rows = (...r: [string, string, number][]) => r.map(([userId, reactKey, count]) => ({ userId, reactKey, count }));
  const op = (clientReactId: string, rev: number, user = 'bob') => ({ user, device: 'pc', clientReactId, reactKey: 'heart', op: 'add' as const, rev });
  const react = (pts: number, serverId: number, rev: number, set: ReturnType<typeof rows>, o?: ReturnType<typeof op>): Update => ({
    pts, ptsCount: 1, kind: 'react', convId: 1, serverId, react: { serverId, rev, rows: set, ...(o && { op: o }) },
  });

  it('a react update goes into its page\'s one applyUpdates as a set, and reactsSaved follows the commit with the tap behind it', async () => {
    let commit!: (saved: ReactSaved[]) => void;
    const t = setup({ apply: () => new Promise<ReactSaved[]>((resolve) => { commit = resolve; }) });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [react(1, 4, 7, rows(['alice', 'heart', 2]), op('r1', 7, 'alice'))] });
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.reactSets).toEqual([{ convId: 1, serverId: 4, rev: 7, rows: rows(['alice', 'heart', 2]) }]);
    expect(t.applied[0]!.syncedIds.size).toBe(0);
    expect(t.reacts).toEqual([]);
    commit([{ convId: 1, serverId: 4, rev: 7 }]);
    await flush();
    expect(t.reacts).toEqual([[{ convId: 1, serverId: 4, rev: 7, ops: [op('r1', 7, 'alice')] }]]);
    expect(t.changed).toContain(1);
    expect(t.engine.pts).toBe(1);
  });

  it('several updates of one message in a page apply its newest set once; every tap in the page is reported', async () => {
    const t = setup({ apply: async () => [{ convId: 1, serverId: 4, rev: 9 }] });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [
      react(1, 4, 8, rows(['bob', 'heart', 1]), op('r1', 8)),
      react(2, 4, 9, rows(['bob', 'heart', 2]), op('r2', 9)),
    ] });
    await flush();
    expect(t.applied[0]!.reactSets).toEqual([{ convId: 1, serverId: 4, rev: 9, rows: rows(['bob', 'heart', 2]) }]);
    expect(t.reacts[0]).toEqual([{ convId: 1, serverId: 4, rev: 9, ops: [op('r1', 8), op('r2', 9)] }]);
    expect(t.engine.pts).toBe(2);
  });

  it('a message update that carries reactions is a set too, and its stored copy does not carry them twice', async () => {
    const t = setup({ apply: async () => [{ convId: 1, serverId: 4, rev: 3 }] });
    t.engine.onConnected();
    const message = msg(1, 4, 'bob', { reactionRev: 3, reactions: rows(['alice', 'like', 1]) });
    t.engine.handle({ type: 'msgBatch', updates: [{ pts: 1, ptsCount: 1, kind: 'message', convId: 1, serverId: 4, message }] });
    await flush();
    expect(t.applied[0]!.reactSets).toEqual([{ convId: 1, serverId: 4, rev: 3, rows: rows(['alice', 'like', 1]) }]);
    expect(t.applied[0]!.messages[0]).not.toHaveProperty('reactions');
    expect(t.applied[0]!.messages[0]).toMatchObject({ serverId: 4, reactionRev: 3 });
    expect(t.reacts[0]).toEqual([{ convId: 1, serverId: 4, rev: 3, ops: [] }]);
  });

  it('a set the store skipped (not newer, or a message it does not hold) is not reported', async () => {
    const t = setup({ apply: async () => [] });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [react(1, 4, 2, rows(['alice', 'heart', 1]), op('r1', 2, 'alice'))] });
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.reacts).toEqual([]);
    expect(t.engine.pts).toBe(1);
  });

  it('a page whose save fails reports nothing and the same page is handed again', async () => {
    let fail = true;
    const t = setup({ apply: () => (fail ? Promise.reject(new Error('disk')) : Promise.resolve([{ convId: 1, serverId: 4, rev: 2 }])) });
    t.engine.onConnected({ serverTs: 0 });
    t.pendingAsks.shift()!(page([react(1, 4, 2, rows(['alice', 'heart', 1]), op('r1', 2, 'alice'))], 1));
    await flush();
    expect(t.reacts).toEqual([]);
    expect(t.engine.pts).toBe(0);
    fail = false;
    t.answers.push(page([react(1, 4, 2, rows(['alice', 'heart', 1]), op('r1', 2, 'alice'))], 1));
    t.clock.advance(20_000);
    await flush();
    expect(t.reacts).toHaveLength(1);
    expect(t.engine.pts).toBe(1);
  });
});

describe('engine: REACT relay (v1/4, §6.5)', () => {
  it('engine relays REACT batch and its ACK unchanged', () => {
    const lane: unknown[] = [];
    const t = setup();
    // setup() has no react sink: build one by hand with the same deps shape.
    const sent: ChatCommand[] = [];
    const engine = createChatEngine({
      user: 'bob', send: (c) => sent.push(c), persistState: () => Promise.resolve(true), changed: () => undefined, phase: () => undefined,
      schedule: t.clock.schedule, random: () => 0.5, now: () => 5_000, applyUpdates: () => Promise.resolve(),
      difference: () => ({ getDifference: () => new Promise(() => undefined), reset: () => undefined }),
      saveServerOffset: () => Promise.resolve(), sessionEnded: () => undefined, tooFar: () => undefined,
      react: (e) => lane.push(e),
    });
    const items = [
      { clientReactId: 'r1', reactKey: 'heart', op: 'add' as const, effect: 'big' as const, serverId: 3 },
      { clientReactId: 'r2', reactKey: 'heart', op: 'add' as const, serverId: 3 },
    ];
    expect(engine.sendReacts(1, items)).toBe(false); // no socket: the lane's timer resends
    engine.onConnected();
    expect(engine.sendReacts(1, items)).toBe(true);
    expect(sent).toEqual([{ type: 'react', convId: 1, items }]);
    const ack = { type: 'reactAck' as const, convId: 1, items: [{ clientReactId: 'r1', status: 'ok' as const, rev: 7 }, { clientReactId: 'r2', status: 'rejected' as const, code: 'recalled' }] };
    engine.handle(ack);
    expect(lane).toEqual([{ type: 'ack', convId: 1, items: ack.items }]);
    engine.handle({ type: 'reactAck', convId: 1, items: [], status: 'rate_limited', retryAfterMs: 500 });
    expect(lane[1]).toEqual({ type: 'ack', convId: 1, items: [], status: 'rate_limited', retryAfterMs: 500 });
  });
});

describe('engine: receiver state and REACT_READ (v1/5, spec 6.6)', () => {
  /** An engine with the receiver hooks: what the store tells (`apply`), what is written locally (`reads`) and what the Page hears. */
  function rig(opts: { apply?: (p: SyncPage) => Promise<ReactSaved[]>; unread?: { serverId: number; rev: number }[] } = {}) {
    const clock = createFakeScheduler();
    const sent: ChatCommand[] = [];
    const page: unknown[] = [];
    const applied: SyncPage[] = [];
    const reads: [number, number, number][] = [];
    const order: string[] = [];
    const engine = createChatEngine({
      user: 'bob', send: (c) => { sent.push(c); order.push(`send:${c.type}`); }, persistState: () => Promise.resolve(true), changed: () => undefined, phase: () => undefined,
      schedule: clock.schedule, random: () => 0.5, now: () => 5_000,
      applyUpdates: (p) => { applied.push(p); return opts.apply ? opts.apply(p) : Promise.resolve([]); },
      difference: () => ({ getDifference: () => new Promise(() => undefined), reset: () => undefined }),
      saveServerOffset: () => Promise.resolve(), sessionEnded: () => undefined, tooFar: () => undefined,
      react: (e) => page.push(e), reactsSaved: (r) => page.push({ saved: r }),
      markReactRead: async (c, s, r) => { reads.push([c, s, r]); order.push('write'); return { convId: c, serverId: s, rev: r, read: true, unread: false }; },
      unreadReacts: async () => opts.unread ?? [],
    });
    return { engine, clock, sent, page, applied, reads, order, frames: () => sent.filter((c) => c.type === 'reactRead') };
  }
  const reactUpd = (pts: number, serverId: number, rev: number, user = 'alice', effect?: 'big'): Update => ({
    pts, ptsCount: 1, kind: 'react', convId: 1, serverId,
    react: { serverId, rev, rows: [{ userId: user, reactKey: 'heart', count: 2 }], op: { user, device: 'pc', clientReactId: `r${pts}`, reactKey: 'heart', op: 'add', rev, ...(effect && { effect }) } },
  });

  it('the Page hears one state event per message after the commit: unread, with who reacted with what (and the long press)', async () => {
    const t = rig({ apply: async () => [{ convId: 1, serverId: 4, rev: 7, unread: true, added: [{ userId: 'alice', reactKey: 'heart', count: 2 }] }] });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [reactUpd(1, 4, 7, 'alice', 'big')] });
    await flush();
    expect(t.page).toContainEqual({ type: 'state', convId: 1, serverId: 4, unread: true, rev: 7, reactKey: 'heart', from: 'alice', effect: 'big' });
  });

  it('a message the store tells no state for (not mine) gets no state event', async () => {
    const t = rig({ apply: async () => [{ convId: 1, serverId: 4, rev: 7 }] });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [reactUpd(1, 4, 7)] });
    await flush();
    expect(t.page.filter((e) => (e as { type?: string }).type === 'state')).toEqual([]);
  });

  it('react_read from another device: applied in the pts transaction as a read, state unread false, nothing replays', async () => {
    const t = rig({ apply: async () => [{ convId: 1, serverId: 4, rev: 7, read: true, unread: false }] });
    t.engine.onConnected();
    t.engine.handle({ type: 'msgBatch', updates: [{ pts: 1, ptsCount: 1, kind: 'react_read', convId: 1, serverId: 4, reactRead: { serverId: 4, rev: 7 } }] });
    await flush();
    expect(t.applied[0]!.reactReads).toEqual([{ convId: 1, serverId: 4, rev: 7 }]);
    expect(t.applied[0]!.pts).toBe(1);
    expect(t.page).toEqual([{ type: 'state', convId: 1, serverId: 4, unread: false, rev: 7 }]);
    expect(t.frames()).toEqual([]); // never sent again from this device
  });

  it('REACT_READ is written locally at once, then batched: many reads inside 100 ms leave in one frame', async () => {
    const t = rig();
    t.engine.onConnected();
    for (let s = 1; s <= 3; s++) await t.engine.reactRead(1, s, 5);
    expect(t.order).toEqual(['write', 'write', 'write']);
    expect(t.frames()).toEqual([]);
    t.clock.advance(100);
    expect(t.frames()).toEqual([{ type: 'reactRead', items: [{ convId: 1, serverId: 1, rev: 5 }, { convId: 1, serverId: 2, rev: 5 }, { convId: 1, serverId: 3, rev: 5 }] }]);
    expect(t.page).toEqual([1, 2, 3].map((s) => ({ type: 'state', convId: 1, serverId: s, unread: false, rev: 5 })));
  });

  it('REACT_READ is at most 50 per frame', async () => {
    const t = rig();
    t.engine.onConnected();
    for (let s = 1; s <= 60; s++) await t.engine.reactRead(1, s, 1);
    t.clock.advance(100);
    t.clock.advance(100);
    expect(t.frames().map((c) => (c as { items: unknown[] }).items.length)).toEqual([50, 10]);
  });

  it('READ sent once: an answered one is not sent again after a reconnect, an unanswered one is (and nothing is written twice)', async () => {
    const t = rig();
    t.engine.onConnected();
    await t.engine.reactRead(1, 1, 5);
    await t.engine.reactRead(1, 2, 5);
    t.clock.advance(100);
    expect(t.frames()).toHaveLength(1);
    t.engine.handle({ type: 'reactReadAck', items: [{ convId: 1, serverId: 1, pts: 0, ptsCount: 0 }] });
    t.engine.onDisconnected();
    t.engine.onConnected();
    t.clock.advance(100);
    expect(t.frames().at(-1)).toEqual({ type: 'reactRead', items: [{ convId: 1, serverId: 2, rev: 5 }] });
    expect(t.frames()).toHaveLength(2);
    expect(t.reads).toEqual([[1, 1, 5], [1, 2, 5]]); // the retry only transmits: the seen rev is already saved
  });

  it('a READ made offline goes out on reconnect', async () => {
    const t = rig();
    await t.engine.reactRead(1, 9, 3);
    expect(t.reads).toEqual([[1, 9, 3]]);
    t.engine.onConnected();
    t.clock.advance(100);
    expect(t.frames()).toEqual([{ type: 'reactRead', items: [{ convId: 1, serverId: 9, rev: 3 }] }]);
  });

  it('READ_ACK react: the item\'s react_read update enters the pts queue like an ACK (no hole)', async () => {
    const t = rig({ apply: async () => [] });
    t.engine.onConnected();
    await t.engine.reactRead(1, 4, 7);
    t.clock.advance(100);
    t.engine.handle({ type: 'reactReadAck', items: [{ convId: 1, serverId: 4, pts: 1, ptsCount: 1 }] });
    await flush();
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.pts).toBe(1);
    expect(t.applied[0]!.reactReads).toEqual([{ convId: 1, serverId: 4, rev: 7 }]);
  });

  it('mark all read sends REACT_READ for each unread message in the chat, with the rev to read', async () => {
    const t = rig({ unread: [{ serverId: 2, rev: 4 }, { serverId: 5, rev: 9 }] });
    t.engine.onConnected();
    expect(await t.engine.reactReadChat(1)).toBe(2);
    t.clock.advance(100);
    expect(t.reads).toEqual([[1, 2, 4], [1, 5, 9]]);
    expect(t.frames()).toEqual([{ type: 'reactRead', items: [{ convId: 1, serverId: 2, rev: 4 }, { convId: 1, serverId: 5, rev: 9 }] }]);
  });
});

// Spec 6.6 receiver table, C0 NOT LOADED / OFFLINE: "open / reconnect / idle 15 min / back to front → getDifference(pts)". The
// triggers are v1/1's; one test each, so the receiver's first edge is covered where its reaction state starts.
describe('receiver C0: getDifference(pts) on each trigger (spec 6.6)', () => {
  const caughtUp = async (t: ReturnType<typeof setup>) => { t.pendingAsks.shift()!(page([], 0)); await flush(); };

  it('C0 → getDifference on open (login)', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    expect(t.asked).toEqual([0]);
  });

  it('C0 → getDifference on reconnect', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    await caughtUp(t);
    t.engine.onDisconnected();
    t.engine.onConnected({ serverTs: 0 });
    expect(t.asked).toEqual([0, 0]);
  });

  it('C0 → getDifference on idle 15 min', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    await caughtUp(t);
    t.clock.advance(IDLE_DIFFERENCE_MS - 1);
    expect(t.asked).toEqual([0]);
    t.clock.advance(1);
    expect(t.asked).toEqual([0, 0]);
  });

  it('C0 → getDifference on back to front', async () => {
    const t = setup();
    t.engine.onConnected({ serverTs: 0 });
    await caughtUp(t);
    t.engine.front();
    expect(t.asked).toEqual([0, 0]);
  });
});
