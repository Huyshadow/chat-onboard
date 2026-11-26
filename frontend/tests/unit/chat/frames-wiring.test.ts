import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { createFrameStore } from '../../../src/chat/application/frame-store';
import type { ReactionStorage } from '../../../src/chat/application/reaction-storage';
import { createSessionFrames, writeThrough } from '../../../src/chat/frames-wiring';
import type { Engine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { parseInbound, type InboundFrame } from '../../../src/chat/adapters/server/protocol';
import type { ReactChange, ReactRecord } from '../../../src/shared/domain/chat-domain';
import { createLogger } from '../../../src/platform/logger';
import { openDalLink } from '../../helpers/dal-link';
import { batch, msg } from '../../contract/chat-persistence/cases';

const set = (seq: number, userId: string, reactKey: string, count: number, rev: number): ReactChange => ({ kind: 'set', seq, userId, reactKey, count, rev });

/** A durable store that records each write; `hold` keeps every write open until released. */
function storage(opts: { failConv?: number; hold?: boolean } = {}) {
  const calls: string[] = [];
  const held: (() => void)[] = [];
  const s: Pick<ReactionStorage, 'applyReactChanges' | 'applyReactSnapshots'> = {
    async applyReactChanges(conv, changes, cursor) {
      if (opts.hold) await new Promise<void>((resolve) => held.push(resolve));
      if (conv === opts.failConv) throw new Error('disk full');
      calls.push(`write ${conv} [${changes.map((c) => (c.kind === 'set' ? `${c.seq}:${c.userId}:${c.reactKey}=${c.count}@${c.rev}` : `${c.seq}:${c.userId}:clear@${c.rev}`)).join(' ')}] cursor ${cursor}`);
      return cursor;
    },
    async applyReactSnapshots(conv, snapshots) {
      if (conv === opts.failConv) throw new Error('disk full');
      calls.push(`history ${conv} [${snapshots.map((x) => `${x.seq}@${x.rev}`).join(' ')}]`);
    },
  };
  const release = () => { for (const r of held.splice(0)) r(); };
  return { s, calls, release, held };
}

const quiet = { warn: () => undefined };

describe('writeThrough (KR3/KR4: one write per batch)', () => {
  it('a catch-up page of 50 changes is ONE write, with the cursor after the last', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    // The engine applies a page one event at a time, in the same tick.
    for (let i = 1; i <= 50; i += 1) expect(store.applyChanges('7', [set(((i - 1) % 10) + 1, 'bob', 'heart', i, i)], i)).toBe(true);
    await store.settled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^write 7 \[1:bob:heart=1@1 .* 10:bob:heart=50@50\] cursor 50$/);
    expect(store.snapshot().cursors.get('7')).toBe(50);
  });

  it('message events only move the cursor; an ACK that is not the next event writes its count with no cursor', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyChanges('7', [], 1);
    await store.settled();
    store.applyChanges('7', [set(1, 'bob', 'heart', 2, 3)], 0);
    await store.settled();
    expect(calls).toEqual(['write 7 [] cursor 1', 'write 7 [1:bob:heart=2@3] cursor 0']);
  });

  it('live events that arrive while a write runs go out together in the next write (short batches)', async () => {
    const { s, calls, release, held } = storage({ hold: true });
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyChanges('7', [set(1, 'bob', 'heart', 1, 1)], 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(held).toHaveLength(1); // first write in flight
    for (let i = 2; i <= 4; i += 1) store.applyChanges('7', [set(i, 'bob', 'heart', 1, 1)], i);
    for (let n = 0; n < 5 && held.length > 0; n += 1) { release(); await new Promise((r) => setTimeout(r, 0)); }
    await store.settled();
    expect(calls).toEqual(['write 7 [1:bob:heart=1@1] cursor 1', 'write 7 [2:bob:heart=1@1 3:bob:heart=1@1 4:bob:heart=1@1] cursor 4']);
  });

  it('history sets go out before the changes of the same batch', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applySnapshots('7', [{ seq: 3, rev: 4, rows: [{ userId: 'bob', reactKey: 'heart', count: 2 }] }]);
    store.applyChanges('7', [set(3, 'ann', 'wow', 1, 5)], 9);
    await store.settled();
    expect(calls).toEqual(['history 7 [3@4]', 'write 7 [3:ann:wow=1@5] cursor 9']);
  });

  it('never moves the stored cursor past a change it failed to save: that conversation stops writing', async () => {
    const { s, calls } = storage({ failConv: 7 });
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyChanges('7', [set(1, 'bob', 'heart', 1, 1)], 5);
    store.applyChanges('8', [set(1, 'bob', 'heart', 1, 1)], 1);
    await store.settled();
    store.applyChanges('7', [set(2, 'bob', 'heart', 1, 1)], 6);
    await store.settled();
    expect(calls).toEqual(['write 8 [1:bob:heart=1@1] cursor 1']);
  });

  it('desktop: counts and the cursor reach the SQLite file over the DAL and are there next session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reacts-dal-'));
    const key = randomBytes(32);
    const log = createLogger([]);
    try {
      let link = openDalLink(dir, key);
      let dal = await openChatPersistence(link.client, log);
      expect((await dal.append(batch(7, [msg(7, 1)], 1))).ok).toBe(true);
      const store = writeThrough(createFrameStore(), dal, quiet);
      store.applyChanges('7', [set(1, 'bob', 'heart', 3, 2)], 3);
      await store.settled();
      link.shutdown();

      link = openDalLink(dir, key);
      dal = await openChatPersistence(link.client, log);
      expect(await dal.messageReacts(7, 1)).toEqual({ rows: [{ userId: 'bob', reactKey: 'heart', count: 3, rev: 2 }], reactionRev: 2, baseRev: 0, playedRev: 0 });
      expect(await dal.eventCursor(7)).toBe(3);
      link.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('receiver check 10: an event for a message this device has not stored', () => {
  it('moves the cursor anyway; the counts come with the history page that brings the message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reacts-unstored-'));
    const log = createLogger([]);
    try {
      const link = openDalLink(dir, randomBytes(32));
      const dal = await openChatPersistence(link.client, log);
      const store = writeThrough(createFrameStore(), dal, quiet);
      expect((await dal.append(batch(7, [msg(7, 1)], 1))).ok).toBe(true);
      store.applyChanges('7', [set(6, 'bob', 'heart', 1, 1)], 5);
      await store.settled();
      expect(await dal.eventCursor(7)).toBe(5); // message 6 is not stored, the cursor moved past its event
      expect(await dal.messageReacts(7, 6)).toBeNull();

      // The history page carries message 6 and its counts.
      expect((await dal.append(batch(7, [msg(7, 6)], 6, 2))).ok).toBe(true);
      store.applySnapshots('7', [{ seq: 6, rev: 1, rows: [{ userId: 'bob', reactKey: 'heart', count: 1 }] }]);
      await store.settled();
      expect((await dal.messageReacts(7, 6))?.rows).toEqual([{ userId: 'bob', reactKey: 'heart', count: 1, rev: 1 }]);
      link.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the react catalogue', () => {
  const wire = { react_id: '00000000-0000-7000-8000-000000000001', react_key: 'like', renderer: 'svg', static_path: 'reacts/like/1.svg', sha256: '0'.repeat(64) };

  async function session(persistence: object, onReacts?: (rows: ReactRecord[]) => void) {
    const sent: [number, unknown][] = [];
    const passed: number[] = [];
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence, now: () => 0, schedule: () => () => undefined, log: quiet,
      send: (type, payload) => { sent.push([type, payload]); return true; },
      ...(onReacts && { onReacts }),
    });
    const chat = frames.attach({ handle: (...f: InboundFrame) => void passed.push(f[0]), onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine);
    return { chat, sent, passed };
  }

  it('is asked for on every connect and kept in the durable store; the chat engine never sees it', async () => {
    const kept: ReactRecord[][] = [];
    const durable = {
      eventCursor: async () => 0, advanceEventCursor: async (_c: number, n: number) => n,
      upsertReacts: async (rows: ReactRecord[]) => void kept.push(rows), reacts: async () => kept.flat(),
    };
    const { chat, sent, passed } = await session(durable);
    chat.onConnected();
    expect(sent.filter(([t]) => t === FrameType.Reacts)).toEqual([[FrameType.Reacts, {}]]);
    const frame = parseInbound(FrameType.ReactsResult, { reacts: [wire, { ...wire, react_id: '00000000-0000-7000-8000-000000000002', react_key: 'heart', animation_path: 'reacts/heart/1.lottie' }] });
    expect(frame).not.toBe('invalid');
    chat.handle(...(frame as InboundFrame));
    await Promise.resolve();
    expect(kept).toEqual([[
      { reactId: wire.react_id, reactKey: 'like', renderer: 'svg', staticPath: 'reacts/like/1.svg', animationPath: null, sha256: '0'.repeat(64) },
      { reactId: '00000000-0000-7000-8000-000000000002', reactKey: 'heart', renderer: 'svg', staticPath: 'reacts/like/1.svg', animationPath: 'reacts/heart/1.lottie', sha256: '0'.repeat(64) },
    ]]);
    expect(passed).not.toContain(FrameType.ReactsResult);
  });

  it('hands the whole stored catalogue on once the answer is saved', async () => {
    const older = { reactId: '00000000-0000-7000-8000-000000000009', reactKey: 'clap', renderer: 'svg', staticPath: 'reacts/clap/1.svg', animationPath: null, sha256: '0'.repeat(64) };
    const stored: ReactRecord[] = [older];
    const durable = { upsertReacts: async (rows: ReactRecord[]) => void stored.unshift(...rows), reacts: async () => [...stored] };
    const seen: ReactRecord[][] = [];
    const { chat } = await session(durable, (rows) => seen.push(rows));
    chat.handle(...(parseInbound(FrameType.ReactsResult, { reacts: [wire] }) as InboundFrame));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]!.map((r) => r.reactKey)).toEqual(['like', 'clap']);
  });

  it('is not asked for when the session keeps nothing', async () => {
    const { chat, sent } = await session({});
    chat.onConnected();
    expect(sent.some(([t]) => t === FrameType.Reacts)).toBe(false);
  });

  it('a react learned from REACTS_RESULT can be tapped: the engine knows its key', async () => {
    const sent: [number, unknown][] = [];
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence: {}, now: () => 0, schedule: () => () => undefined, log: quiet,
      send: (type, payload) => { sent.push([type, payload]); return true; },
    });
    const chat = frames.attach({ handle: () => undefined, onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine);
    chat.onConnected();
    frames.engine.tap('7', 1, 'new-react');
    expect(frames.engine.reactsOf('7', 1)).toBeNull(); // unknown: ignored
    chat.handle(...(parseInbound(FrameType.ReactsResult, { reacts: [{ ...wire, react_id: 'new-react', react_key: 'clap' }] }) as InboundFrame));
    frames.engine.tap('7', 1, 'new-react');
    frames.engine.tap('7', 1, '00000000-0000-7000-8000-000000000002'); // a seeded one works before any catalogue
    expect(frames.engine.reactsOf('7', 1)?.rows).toEqual([{ userId: 'bob', reactKey: 'clap', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 }]);
    expect(sent.filter(([t]) => t === FrameType.ReactAdd)).toHaveLength(1);
  });

  it('after a restart, the first tap on a message is summed against the counts the device stored', async () => {
    const durable = {
      eventCursor: async () => 0, applyReactChanges: async (_c: number, _x: ReactChange[], cursor: number) => cursor, applyReactSnapshots: async () => undefined,
      messageReacts: vi.fn(async () => ({ rows: [{ userId: 'alice', reactKey: 'haha', count: 69, rev: 5 }], reactionRev: 5, baseRev: 0 })),
    };
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence: durable, now: () => 0, schedule: () => () => undefined, log: quiet, send: () => true,
    });
    frames.attach({ handle: () => undefined, onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine).onConnected();
    frames.engine.tap('7', 1, '00000000-0000-7000-8000-000000000002');
    await vi.waitFor(() => expect(frames.engine.reactsOf('7', 1)?.rows).toEqual([
      { userId: 'alice', reactKey: 'haha', count: 69 }, { userId: 'bob', reactKey: 'heart', count: 1 },
    ]));
    frames.engine.tap('7', 1, '00000000-0000-7000-8000-000000000002');
    expect(durable.messageReacts).toHaveBeenCalledTimes(1);
  });

  it('refuses a catalogue row whose path names a scheme', () => {
    expect(parseInbound(FrameType.ReactsResult, { reacts: [{ ...wire, static_path: 'https://evil.example/x.svg' }] })).toBe('invalid');
  });
});

describe('RC-30: the events after the cursor were pruned', () => {
  const wireMsg = (seq: number, count: number, rev: number) => ({
    conv_id: 7, server_id: seq, server_msg_id: `s${seq}`, sender: 'alice', body: 'hi', ts: 1,
    reactions: [{ user_id: 'alice', react_key: 'heart', count: String(count) }], reaction_revision: String(rev),
  });
  const inbound = (type: FrameType, payload: unknown) => {
    const f = parseInbound(type, payload);
    expect(f).not.toBe('invalid');
    return f as InboundFrame;
  };

  it('jumps the cursor and reloads counts from message SYNC, page after page, again after a reconnect', async () => {
    const sent: [number, unknown][] = [];
    let open = true;
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence: {}, now: () => 0, schedule: () => () => undefined, log: quiet,
      send: (type, payload) => { if (open) sent.push([type, payload]); return open; },
    });
    const passed: number[] = [];
    const chat = frames.attach({ handle: (...f: InboundFrame) => void passed.push(f[0]), onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine);
    const syncs = () => sent.filter(([t]) => t === FrameType.Sync).map(([, p]) => p);
    chat.onConnected();
    frames.addConversation(7);
    await vi.waitFor(() => expect(sent.some(([t]) => t === FrameType.EventSync)).toBe(true));

    chat.handle(...inbound(FrameType.EventSyncResult, { conversation_id: '7', events: [], high_water: '9', pruned_through: '9' }));
    expect(syncs()).toEqual([{ conv_id: 7, from_seq: 0 }]);
    expect(frames.engine.stats().eventCursor).toBe(9);

    // The socket drops before the answer: the page is asked for again on the next connect.
    open = false;
    chat.onDisconnected();
    open = true;
    chat.onConnected();
    expect(syncs()).toEqual([{ conv_id: 7, from_seq: 0 }, { conv_id: 7, from_seq: 0 }]);

    chat.handle(...inbound(FrameType.SyncResult, { conv_id: 7, from_seq: 0, messages: [wireMsg(1, 3, 2), wireMsg(2, 1, 1)] }));
    expect(frames.engine.reactsOf('7', 1)?.rows).toEqual([{ userId: 'alice', reactKey: 'heart', count: 3 }]);
    expect(syncs().at(-1)).toEqual({ conv_id: 7, from_seq: 2 });
    expect(passed).toContain(FrameType.SyncResult); // the chat engine sees it too, and ignores a page it did not ask for

    chat.handle(...inbound(FrameType.SyncResult, { conv_id: 7, from_seq: 2, messages: [] }));
    expect(syncs()).toHaveLength(3); // an empty page ends the reload
  });
});

describe('receiver: the stored played revision (spec 5.6)', () => {
  // A SYNC page carrying alice's taps on bob's message 1, at revision `rev`.
  const page = (rev: number, count: number) => {
    const f = parseInbound(FrameType.SyncResult, { conv_id: 7, from_seq: 0, messages: [{
      conv_id: 7, server_id: 1, server_msg_id: 's1', sender: 'bob', body: 'hi', ts: 1,
      reactions: [{ user_id: 'alice', react_key: 'heart', count: String(count) }], reaction_revision: String(rev),
    }] });
    expect(f).not.toBe('invalid');
    return f as InboundFrame;
  };

  async function session(messageReacts: ReactionStorage['messageReacts'], markReactionPlayed: ReactionStorage['markReactionPlayed'] = async () => undefined) {
    const warns: [string, object | undefined][] = [];
    const durable = {
      eventCursor: async () => 0, applyReactChanges: async (_c: number, _x: ReactChange[], cursor: number) => cursor, applyReactSnapshots: async () => undefined,
      messageReacts: vi.fn(messageReacts), markReactionPlayed: vi.fn(markReactionPlayed),
    };
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence: durable, now: () => 0, schedule: () => () => undefined, send: () => true,
      log: { warn: (event, fields) => void warns.push([event, fields]) },
    });
    const chat = frames.attach({ handle: () => undefined, onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine);
    chat.onConnected();
    return { frames, chat, durable, warns };
  }

  it('needStored triggers hydrate; null stored allows a retry', async () => {
    let stored: Awaited<ReturnType<ReactionStorage['messageReacts']>> = null;
    const { frames, chat, durable } = await session(async () => stored);
    chat.handle(...page(3, 1));
    await vi.waitFor(() => expect(durable.messageReacts).toHaveBeenCalledTimes(1));
    expect(durable.messageReacts).toHaveBeenLastCalledWith(7, 1);
    // Not stored yet (the chat engine saves the message beside this): nothing is known, so nothing is unplayed.
    await new Promise((r) => setTimeout(r, 0));
    expect(frames.engine.reactsOf('7', 1)?.unplayed).toBeNull();

    // The next change asks again, and this time the message is there with its played revision.
    stored = { rows: [{ userId: 'alice', reactKey: 'heart', count: 1, rev: 3 }], reactionRev: 3, baseRev: 0, playedRev: 0 };
    chat.handle(...page(4, 2));
    await vi.waitFor(() => expect(durable.messageReacts).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(frames.engine.reactsOf('7', 1)?.unplayed).toEqual({ reactKey: 'heart', rev: 4 }));

    // Once known, later changes do not read the store again.
    chat.handle(...page(5, 3));
    await new Promise((r) => setTimeout(r, 0));
    expect(durable.messageReacts).toHaveBeenCalledTimes(2);
  });

  it('a hydrate already in flight is not asked twice', async () => {
    let answer!: (v: null) => void;
    const { chat, durable } = await session(() => new Promise((r) => { answer = r; }));
    chat.handle(...page(3, 1));
    chat.handle(...page(4, 2));
    expect(durable.messageReacts).toHaveBeenCalledTimes(1);
    answer(null);
  });

  it('markPlayed reaches the engine and the durable store', async () => {
    const stored = { rows: [{ userId: 'alice', reactKey: 'heart', count: 1, rev: 3 }], reactionRev: 3, baseRev: 0, playedRev: 0 };
    const { frames, chat, durable } = await session(async () => stored);
    chat.handle(...page(3, 1));
    await vi.waitFor(() => expect(frames.engine.reactsOf('7', 1)?.unplayed).toEqual({ reactKey: 'heart', rev: 3 }));
    frames.engine.markPlayed('7', 1, 3);
    expect(frames.engine.reactsOf('7', 1)?.unplayed).toBeNull();
    expect(durable.markReactionPlayed).toHaveBeenCalledWith(7, 1, 3);
  });

  it('a failed durable mark is logged, not thrown, and the engine still counts it played', async () => {
    const { frames, durable, warns } = await session(async () => null, async () => { throw new Error('disk full'); });
    expect(() => frames.engine.markPlayed('7', 1, 3)).not.toThrow();
    await vi.waitFor(() => expect(warns.map(([e]) => e)).toContain('chat.react_played_save_failed'));
    expect(durable.markReactionPlayed).toHaveBeenCalledWith(7, 1, 3);
    expect(frames.engine.reactsOf('7', 1)?.unplayed ?? null).toBeNull();
  });
});
