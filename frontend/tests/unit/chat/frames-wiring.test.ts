import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

function storage(failAt?: [conv: number, seq: number]) {
  const calls: string[] = [];
  const s: Pick<ReactionStorage, 'setFrame' | 'advanceEventCursor'> = {
    async setFrame(conv, seq, frameId, rev) {
      if (failAt && conv === failAt[0] && seq === failAt[1]) throw new Error('disk full');
      calls.push(`frame ${conv}:${seq}=${frameId}@${rev}`);
      return true;
    },
    async advanceEventCursor(conv, n) {
      calls.push(`cursor ${conv}=${n}`);
      return n;
    },
  };
  return { s, calls };
}

const quiet = { warn: () => undefined };

describe('writeThrough', () => {
  it('writes each frame, then the cursor, in commit order; message events only move the cursor', async () => {
    const { s, calls } = storage();
    const store = writeThrough(createFrameStore(), s, quiet);
    expect(store.applyEvents('7', [event(1, 1, null, 0, 'message_created')], 1, [])).toBe(true);
    expect(store.applyEvents('7', [event(2, 1, 'r-1', 1)], 2, [])).toBe(true);
    expect(store.applyEvents('7', [], 2, [], [{ messageSeq: 4, state: { frameId: 'r-2', revision: 3 } }])).toBe(true);
    await store.settled();
    expect(calls).toEqual(['cursor 7=1', 'frame 7:1=r-1@1', 'cursor 7=2', 'frame 7:4=r-2@3', 'cursor 7=2']);
    expect(store.snapshot().cursors.get('7')).toBe(2);
  });

  it('never moves the stored cursor past a frame it failed to save: that conversation stops writing', async () => {
    const { s, calls } = storage([7, 1]);
    const store = writeThrough(createFrameStore(), s, quiet);
    store.applyEvents('7', [event(5, 1, 'r-1', 1)], 5, []);
    store.applyEvents('7', [event(6, 2, 'r-1', 1)], 6, []);
    store.applyEvents('8', [{ ...event(1, 1, 'r-1', 1), conversation_id: '8' }], 1, []);
    await store.settled();
    // Conversation 7 is refetched from its stored cursor next session; conversation 8 is unaffected.
    expect(calls).toEqual(['frame 8:1=r-1@1', 'cursor 8=1']);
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

  async function session(persistence: object) {
    const sent: [number, unknown][] = [];
    const passed: number[] = [];
    const frames = await createSessionFrames({
      user: 'bob', device: 'pc', persistence, now: () => 0, schedule: () => () => undefined, log: quiet,
      send: (type, payload) => { sent.push([type, payload]); return true; },
    });
    const chat = frames.attach({ handle: (...f: InboundFrame) => void passed.push(f[0]), onConnected: () => undefined, onDisconnected: () => undefined } as unknown as Engine);
    return { chat, sent, passed };
  }

  it('is asked for on every connect and kept in the durable store; the chat engine never sees it', async () => {
    const kept: ReactRecord[][] = [];
    const durable = { eventCursor: async () => 0, setFrame: async () => true, advanceEventCursor: async (_c: number, n: number) => n, upsertReacts: async (rows: ReactRecord[]) => void kept.push(rows) };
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

  it('is not asked for when the session keeps nothing', async () => {
    const { chat, sent } = await session({});
    chat.onConnected();
    expect(sent.some(([t]) => t === FrameType.Reacts)).toBe(false);
  });

  it('refuses a catalogue row whose path names a scheme', () => {
    expect(parseInbound(FrameType.ReactsResult, { reacts: [{ ...wire, static_path: 'https://evil.example/x.svg' }] })).toBe('invalid');
  });
});
