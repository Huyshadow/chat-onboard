import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import type { ServerEvent } from '../../../src/chat/application/frame-contract';
import { createFrameStore } from '../../../src/chat/application/frame-store';
import type { ReactionStorage } from '../../../src/chat/application/reaction-storage';
import { createSessionFrames, writeThrough } from '../../../src/chat/frames-wiring';
import type { Engine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { parseInbound, type InboundFrame } from '../../../src/chat/adapters/server/protocol';
import type { ReactRecord } from '../../../src/shared/domain/chat-domain';
import { createLogger } from '../../../src/platform/logger';
import { openDalLink } from '../../helpers/dal-link';
import { batch, msg } from '../../contract/chat-persistence/cases';

function event(seq: number, messageSeq: number, frame: string | null, rev: number, kind: ServerEvent['kind'] = 'frame_selected'): ServerEvent {
  return {
    schema_version: 1, type: 'EVENT', conversation_id: '7', event_seq: String(seq), kind, message_seq: String(messageSeq),
    actor_user_id: 'bob', actor_device_id: 'pc', op_id: `op-${seq}`, frame_asset_id: frame, frame_revision: String(rev), is_noop: false,
  };
}

/** A durable store that records each applyFrames call; `hold` keeps every write open until released. */
function storage(opts: { failConv?: number; hold?: boolean } = {}) {
  const calls: string[] = [];
  const held: (() => void)[] = [];
  const s: Pick<ReactionStorage, 'applyFrames'> = {
    async applyFrames(conv, frames, cursor) {
      if (opts.hold) await new Promise<void>((resolve) => held.push(resolve));
      if (conv === opts.failConv) throw new Error('disk full');
      calls.push(`write ${conv} [${frames.map((f) => `${f.seq}=${f.frameId}@${f.frameRev}`).join(' ')}] cursor ${cursor}`);
      return cursor;
    },
  };
  const release = () => { for (const r of held.splice(0)) r(); };
  return { s, calls, release, held };
}

const quiet = { warn: () => undefined };

describe('writeThrough (KR3/KR4: one write per batch, latest frame per message)', () => {
  it('a catch-up page of 50 changes is ONE write holding only the latest frame of each message', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    // The engine applies a page one event at a time, in the same tick: 10 messages, 5 changes each.
    for (let i = 1; i <= 50; i += 1) {
      expect(store.applyEvents('7', [event(i, ((i - 1) % 10) + 1, `r-${i}`, Math.ceil(i / 10))], i, [])).toBe(true);
    }
    await store.settled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(`write 7 [${Array.from({ length: 10 }, (_, k) => `${k + 1}=r-${41 + k}@5`).join(' ')}] cursor 50`);
    expect(store.snapshot().cursors.get('7')).toBe(50);
  });

  it('message events only move the cursor; a fetched message brings its frame', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyEvents('7', [event(1, 1, null, 0, 'message_created')], 1, []);
    store.applyEvents('7', [], 1, [], [{ messageSeq: 4, state: { frameId: 'r-2', revision: 3 } }]);
    await store.settled();
    expect(calls).toEqual(['write 7 [4=r-2@3] cursor 1']);
  });

  it('live events that arrive while a write runs go out together in the next write (short batches)', async () => {
    const { s, calls, release, held } = storage({ hold: true });
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyEvents('7', [event(1, 1, 'r-1', 1)], 1, []);
    await Promise.resolve();
    await Promise.resolve();
    expect(held).toHaveLength(1); // first write in flight
    for (let i = 2; i <= 6; i += 1) store.applyEvents('7', [event(i, i, 'r-1', 1)], i, []);
    for (let n = 0; n < 5 && held.length > 0; n += 1) { release(); await new Promise((r) => setTimeout(r, 0)); }
    await store.settled();
    expect(calls).toEqual(['write 7 [1=r-1@1] cursor 1', 'write 7 [2=r-1@1 3=r-1@1 4=r-1@1 5=r-1@1 6=r-1@1] cursor 6']);
  });

  it('never moves the stored cursor past a frame it failed to save: that conversation stops writing', async () => {
    const { s, calls } = storage({ failConv: 7 });
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyEvents('7', [event(5, 1, 'r-1', 1)], 5, []);
    store.applyEvents('8', [{ ...event(1, 1, 'r-1', 1), conversation_id: '8' }], 1, []);
    await store.settled();
    store.applyEvents('7', [event(6, 2, 'r-1', 1)], 6, []);
    await store.settled();
    // Conversation 7 is refetched from its stored cursor next session; conversation 8 is unaffected.
    expect(calls).toEqual(['write 8 [1=r-1@1] cursor 1']);
  });

  it('desktop: frames and the cursor reach the SQLite file over the DAL and are there next session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'frames-dal-'));
    const key = randomBytes(32);
    const log = createLogger([]);
    try {
      let link = openDalLink(dir, key);
      let dal = await openChatPersistence(link.client, log);
      expect((await dal.append(batch(7, [msg(7, 1)], 1))).ok).toBe(true);
      const store = writeThrough(createFrameStore(), dal, quiet);
      store.applyEvents('7', [event(3, 1, 'r-1', 2)], 3, []);
      await store.settled();
      link.shutdown();

      link = openDalLink(dir, key);
      dal = await openChatPersistence(link.client, log);
      expect(await dal.frame(7, 1)).toEqual({ frameId: 'r-1', frameRev: 2 });
      expect(await dal.eventCursor(7)).toBe(3);
      link.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('receiver check 11: an event for a message this device has not stored', () => {
  it('moves the cursor anyway; the frame comes with the history page that brings the message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'frames-unstored-'));
    const log = createLogger([]);
    try {
      const link = openDalLink(dir, randomBytes(32));
      const dal = await openChatPersistence(link.client, log);
      const store = writeThrough(createFrameStore(), dal, quiet);
      store.applyEvents('7', [event(4, 5, 'r-1', 1)], 4, []);
      await store.settled();
      expect(await dal.eventCursor(7)).toBe(0); // no conv_state yet: nothing stored for 7
      expect(await dal.frame(7, 5)).toBeNull();

      expect((await dal.append(batch(7, [msg(7, 1)], 1))).ok).toBe(true);
      store.applyEvents('7', [event(5, 6, 'r-1', 1)], 5, []);
      await store.settled();
      expect(await dal.eventCursor(7)).toBe(5); // message 6 is not stored, the cursor moved past its event
      expect(await dal.frame(7, 6)).toBeNull();

      // The history page carries message 6 and its frame.
      expect((await dal.append(batch(7, [msg(7, 6)], 6, 2))).ok).toBe(true);
      store.applyEvents('7', [], 5, [], [{ messageSeq: 6, state: { frameId: 'r-1', revision: 1 } }]);
      await store.settled();
      expect(await dal.frame(7, 6)).toEqual({ frameId: 'r-1', frameRev: 1 });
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
      eventCursor: async () => 0, setFrame: async () => true, advanceEventCursor: async (_c: number, n: number) => n,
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

  it('refuses a catalogue row whose path names a scheme', () => {
    expect(parseInbound(FrameType.ReactsResult, { reacts: [{ ...wire, static_path: 'https://evil.example/x.svg' }] })).toBe('invalid');
  });
});
