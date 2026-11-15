import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '../../../src/chat/application/frame-contract';
import { createFrameStore } from '../../../src/chat/application/frame-store';
import type { ReactionStorage } from '../../../src/chat/application/reaction-storage';
import { writeThrough } from '../../../src/chat/frames-wiring';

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
});
