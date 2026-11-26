import { describe, expect, it, vi } from 'vitest';
import { createFrameEngine, type FrameServer } from '../../../src/chat/application/frames';
import { emptyReacts, rowKey, unplayedOf, type MessageReacts } from '../../../src/chat/application/react-rows';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import type { ServerEvent, ServerFrame, WireOp } from '../../helpers/reaction/contract';
import { createReferenceStore, messageKey } from '../../helpers/reaction/reference-store';
import type { Actor } from '../../helpers/reaction/spec-core';

// Receiver side of reaction animations (spec 5.6): the engine never plays on arrival; it exposes the newest
// unplayed tap by another member (`ReactsView.unplayed`) once the message's stored playedRev is known, and the page
// clears it with markPlayed when the pill was seen.

const me: Actor = { userId: 'u1', deviceId: 'pc' };
const other: Actor = { userId: 'u2', deviceId: 'phone' };
const reactKeyOf = (id: string) => (id === 'love@1' ? 'love' : null);

/** A server the test drives by hand (as in reference-receive.test.ts): frames are pushed, fetches answered on demand. */
function stubServer(history: ServerEvent[]) {
  let push: ((f: ServerFrame) => void) | null = null;
  const fetches: { after: number; through: number; cb: Parameters<FrameServer['fetchEvents']>[2] }[] = [];
  const server: FrameServer = {
    connect(_actor, onFrame) {
      push = onFrame;
      return { send: (_op: WireOp) => undefined, close: () => void (push = null) };
    },
    fetchEvents(_actor, req, cb) {
      fetches.push({ after: req.after, through: req.through, cb });
    },
  };
  return {
    server,
    history,
    /** A live event: appended to the log and pushed on the link. */
    live(e: ServerEvent) {
      history.push(e);
      push?.(e);
    },
    answer() {
      const f = fetches.shift();
      if (!f) throw new Error('no fetch open');
      const high = history.length;
      f.cb({ ok: true, events: history.filter((e) => Number(e.event_seq) > f.after && Number(e.event_seq) <= Math.min(f.through, high)), highWater: high });
    },
  };
}

const created = (seq: number): ServerEvent => ({
  schema_version: 1, type: 'EVENT', conversation_id: 'c1', event_seq: String(seq), kind: 'message_created', message_seq: String(seq),
  actor_user_id: me.userId, actor_device_id: me.deviceId, op_id: `m${seq}`, react_key: null, count: '0', revision: '0', is_noop: false,
});
const added = (eventSeq: number, who: Actor, key: string, count: number, rev: number): ServerEvent => ({
  schema_version: 1, type: 'EVENT', conversation_id: 'c1', event_seq: String(eventSeq), kind: 'reaction_added', message_seq: '1',
  actor_user_id: who.userId, actor_device_id: who.deviceId, op_id: `op${eventSeq}`, react_key: key, count: String(count), revision: String(rev), is_noop: false,
});
const cleared = (eventSeq: number, who: Actor, rev: number): ServerEvent => ({
  ...added(eventSeq, who, 'x', 0, rev), kind: 'reactions_cleared', react_key: null, count: '0',
});

/**
 * An engine on a stub server and a fresh store. `needStored` hydrates like the app's wiring: it restores the store's
 * copy of the message, playedRev as stored (unless `hydrate: false`, where it only records the call).
 */
async function receiver(history: ServerEvent[], opts: { hydrate?: boolean } = {}) {
  const clock = createFakeScheduler();
  const s = stubServer(history);
  const store = createReferenceStore();
  const asked: [string, number][] = [];
  const storedCopy = (convId: string, seq: number): MessageReacts => store.snapshot().messages.get(messageKey(convId, seq)) ?? emptyReacts();
  const needStored = vi.fn((convId: string, seq: number) => {
    asked.push([convId, seq]);
    if (opts.hydrate !== false) client.restore(convId, seq, storedCopy(convId, seq));
  });
  const client = createFrameEngine({ actor: me, server: s.server, store, clock, random: rng(3), convIds: ['c1'], reactKeyOf, needStored });
  const ready = client.ready();
  s.answer();
  await ready;
  return { clock, s, store, client, asked, needStored, storedCopy };
}

describe('receiver: played revision and unplayed (spec 5.6)', () => {
  it('N taps → one unplayed', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(added(2, other, 'love', 1, 5));
    s.live(added(3, other, 'love', 2, 6));
    s.live(added(4, other, 'love', 3, 7));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 7 });
    expect(client.stats().playCalls).toBe(0);
  });

  it('markPlayed clears it', async () => {
    const { s, client, store } = await receiver([created(1)]);
    for (const [i, rev] of [5, 6, 7].entries()) s.live(added(2 + i, other, 'love', i + 1, rev));
    client.markPlayed('c1', 1, 7);
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    expect(store.snapshot().messages.get(messageKey('c1', 1))?.playedRev).toBe(7);
  });

  it('markPlayed keeps the max: an older rev never re-opens a played period', async () => {
    const { s, client, store } = await receiver([created(1)]);
    s.live(added(2, other, 'love', 1, 7));
    client.markPlayed('c1', 1, 7);
    client.markPlayed('c1', 1, 5);
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    expect(store.snapshot().messages.get(messageKey('c1', 1))?.playedRev).toBe(7);
  });

  it('new tap after played → unplayed again', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(added(2, other, 'love', 1, 7));
    client.markPlayed('c1', 1, 7);
    s.live(added(3, other, 'love', 2, 8));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 8 });
    expect(client.stats().playCalls).toBe(0);
  });

  it('my own taps never unplayed', async () => {
    const { s, client, asked } = await receiver([created(1)]);
    s.live(added(2, me, 'love', 1, 5));
    s.live(added(3, { userId: me.userId, deviceId: 'phone' }, 'love', 2, 6));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'u1', reactKey: 'love', count: 2 }]);
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    // My own changes need no stored playedRev: nothing of mine is ever unplayed.
    expect(asked).toEqual([]);
  });

  it('catch-up → unplayed, and nothing plays on arrival', async () => {
    const { client } = await receiver([created(1), added(2, other, 'love', 1, 3), added(3, other, 'love', 4, 4)]);
    expect(client.stats().eventCursor).toBe(3);
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 4 });
    expect(client.stats().playCalls).toBe(0);
  });

  it('history (stored playedRev = reactionRev) → none', async () => {
    const { client } = await receiver([created(1)]);
    const stored: MessageReacts = {
      rows: new Map([[rowKey('u2', 'love'), { userId: 'u2', reactKey: 'love', count: 3, rev: 9 }]]),
      cleared: new Map(), baseRev: 9, reactionRev: 9, playedRev: 9, bigRev: 0,
    };
    client.restore('c1', 1, stored);
    expect(client.reactsOf('c1', 1)).toMatchObject({ rows: [{ userId: 'u2', reactKey: 'love', count: 3 }], revision: 9, unplayed: null });
    expect(client.stats().playCalls).toBe(0);
  });

  it('history with nothing new: restore still marks the message known (a later tap is unplayed at once)', async () => {
    const { s, client, store, asked } = await receiver([created(1)], { hydrate: false });
    s.live(added(2, other, 'love', 1, 5));
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    // The stored copy holds exactly what the engine holds, played through 5: merging it changes no row.
    client.restore('c1', 1, { ...store.snapshot().messages.get(messageKey('c1', 1))!, playedRev: 5 });
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    s.live(added(3, other, 'love', 2, 6));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 6 });
    expect(asked).toEqual([['c1', 1]]);
  });

  it('restart after played → none', async () => {
    const { s, client, store, storedCopy } = await receiver([created(1)]);
    for (const [i, rev] of [5, 6, 7].entries()) s.live(added(2 + i, other, 'love', i + 1, rev));
    client.markPlayed('c1', 1, 7);
    client.crashAndRestart();
    s.answer();
    expect(store.snapshot().messages.get(messageKey('c1', 1))?.playedRev).toBe(7);
    client.restore('c1', 1, storedCopy('c1', 1));
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    expect(client.stats().playCalls).toBe(0);
    // The restored playedRev is what holds it back: the next tap opens a new period.
    s.live(added(5, other, 'love', 4, 8));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 8 });
  });

  it('stays null until stored playedRev is known', async () => {
    const { s, client, needStored } = await receiver([created(1)], { hydrate: false });
    s.live(added(2, other, 'love', 1, 5));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([{ userId: 'u2', reactKey: 'love', count: 1 }]);
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    expect(needStored).toHaveBeenCalledTimes(1);
    expect(needStored).toHaveBeenCalledWith('c1', 1);
  });

  it('known state is in memory: a restart forgets it until the message is restored again', async () => {
    const { s, client } = await receiver([created(1)], { hydrate: false });
    s.live(added(2, other, 'love', 1, 5));
    client.restore('c1', 1, emptyReacts());
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 5 });
    await client.reload();
    s.answer();
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
  });

  it('a SYNC snapshot with another member\'s react asks for the stored state, then shows it unplayed', async () => {
    const { client, asked } = await receiver([created(1)]);
    client.observeMessage('c1', 1, [{ userId: 'u2', reactKey: 'love', count: 2 }], 4);
    expect(asked).toEqual([['c1', 1]]);
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 4 });
    expect(client.stats().playCalls).toBe(0);
  });

  it('clear never plays', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(added(2, other, 'love', 1, 5));
    client.markPlayed('c1', 1, 5);
    s.live(cleared(3, other, 6));
    expect(client.reactsOf('c1', 1)?.rows).toEqual([]);
    expect(client.reactsOf('c1', 1)?.unplayed).toBeNull();
    expect(client.stats().playCalls).toBe(0);
  });
});

describe('unplayedOf', () => {
  const m = (rows: { userId: string; reactKey: string; count: number; rev: number }[], playedRev = 0): MessageReacts => ({
    ...emptyReacts(), rows: new Map(rows.map((r) => [rowKey(r.userId, r.reactKey), r])), playedRev,
  });

  it('picks the newest rev by another member, past playedRev, with a count', () => {
    expect(unplayedOf(m([
      { userId: 'u2', reactKey: 'love', count: 1, rev: 3 },
      { userId: 'u3', reactKey: 'fire', count: 2, rev: 6 },
      { userId: 'u1', reactKey: 'haha', count: 5, rev: 9 },
      { userId: 'u4', reactKey: 'sad', count: 0, rev: 8 },
    ], 2), 'u1')).toEqual({ reactKey: 'fire', rev: 6 });
  });

  it('ties on rev: larger count, then the smaller key', () => {
    expect(unplayedOf(m([
      { userId: 'u2', reactKey: 'love', count: 1, rev: 4 },
      { userId: 'u3', reactKey: 'wow', count: 3, rev: 4 },
    ]), 'u1')).toEqual({ reactKey: 'wow', rev: 4 });
    expect(unplayedOf(m([
      { userId: 'u2', reactKey: 'wow', count: 2, rev: 4 },
      { userId: 'u3', reactKey: 'haha', count: 2, rev: 4 },
    ]), 'u1')).toEqual({ reactKey: 'haha', rev: 4 });
  });

  it('null when everything is played or mine', () => {
    expect(unplayedOf(m([{ userId: 'u2', reactKey: 'love', count: 1, rev: 4 }], 4), 'u1')).toBeNull();
    expect(unplayedOf(m([{ userId: 'u1', reactKey: 'love', count: 1, rev: 4 }]), 'u1')).toBeNull();
  });
});

describe('long press (effect "big"): the author plays what the sender saw', () => {
  const big = (e: ServerEvent): ServerEvent => ({ ...e, effect: 'big' });

  it('a long press by another member is unplayed big; a click is not', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(added(2, other, 'love', 1, 5));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 5 });
    s.live(big(added(3, other, 'love', 2, 6)));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 6, effect: 'big' });
  });

  it('taps merged while unplayed play once, big when any was a long press', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(big(added(2, other, 'love', 1, 5)));
    s.live(added(3, other, 'love', 2, 6));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 6, effect: 'big' });
  });

  it('after the play, a new click is a click again', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(big(added(2, other, 'love', 1, 5)));
    client.markPlayed('c1', 1, 5);
    s.live(added(3, other, 'love', 2, 6));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 6 });
  });

  it('my own long press never marks big', async () => {
    const { s, client } = await receiver([created(1)]);
    s.live(big(added(2, { userId: me.userId, deviceId: 'phone' }, 'love', 1, 5)));
    s.live(added(3, other, 'love', 1, 6));
    expect(client.reactsOf('c1', 1)?.unplayed).toEqual({ reactKey: 'love', rev: 6 });
  });

  it('the sender sends effect "big" for a long press, also when it sums into queued clicks', async () => {
    const sent: WireOp[] = [];
    const s = stubServer([created(1)]);
    let toEngine: ((f: ServerFrame) => void) | null = null;
    const server: FrameServer = {
      connect: (actor, onFrame, onClose) => {
        toEngine = onFrame;
        const link = s.server.connect(actor, onFrame, onClose);
        return { send: (op: WireOp) => void sent.push(op), close: link.close };
      },
      fetchEvents: s.server.fetchEvents,
    };
    const clock = createFakeScheduler();
    const client = createFrameEngine({ actor: me, server, store: createReferenceStore(), clock, random: rng(3), convIds: ['c1'], reactKeyOf });
    const ready = client.ready();
    s.answer();
    await ready;
    client.tap('c1', 1, 'love@1');
    client.tap('c1', 1, 'love@1');
    client.tap('c1', 1, 'love@1', 'big');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'REACT_ADD', delta: '1' });
    expect(sent[0]).not.toHaveProperty('effect');
    // The two taps queued behind the first op go out as one op, a long press because one of them was.
    toEngine!({ schema_version: 1, type: 'ACK', op_id: sent[0]!.op_id, outcome: 'APPLIED', conversation_id: 'c1', message_seq: '1',
      event_seq: '2', react_key: 'love', count: '1', revision: '1' });
    clock.advance(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: 'REACT_ADD', delta: '2', effect: 'big' });
  });
});
