import { describe, expect, it } from 'vitest';
import { ChatOp } from '../../../src/chat/adapters/port/port-protocol';
import { ReactEventWire } from '../../../src/shared/ipc/channels/chat';
import { PORT_CHANNELS } from '../../../src/shared/ipc/chat-port';
import { CHANNELS } from '../../../src/shared/ipc/channel-names';
import { ToWorker, FromWorker } from '../../../src/shared/web-worker-protocol';

// v10 took reactions off the pts log and dropped the local "seen" marker: the engine says nothing about a saved set or an unread
// state, and there is no read action. None of them may come back through a schema (a message nobody sends is a message nobody checks).
describe('the dead reaction read wire stays gone', () => {
  it('the Page does not accept a `saved` or `state` reaction event', () => {
    const saved = { type: 'saved', convId: 1, serverId: 2, rev: 3, ops: [] };
    const state = { type: 'state', convId: 1, serverId: 2, unread: true, rev: 3 };
    expect(ReactEventWire.safeParse(saved).success).toBe(false);
    expect(ReactEventWire.safeParse(state).success).toBe(false);
    expect(FromWorker.safeParse({ type: 'reactEvent', event: saved }).success).toBe(false);
    expect(FromWorker.safeParse({ type: 'reactEvent', event: state }).success).toBe(false);
    expect(ReactEventWire.safeParse({ type: 'caughtUp' }).success).toBe(true);
  });

  it('there is no reactRead op, channel or worker action', () => {
    expect(ChatOp.safeParse({ op: 'reactRead', convId: 1 }).success).toBe(false);
    expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactRead', convId: 1 } }).success).toBe(false);
    expect(PORT_CHANNELS.map((c) => c.name)).not.toContain('chat:reactRead');
    expect(Object.values(CHANNELS)).not.toContain('chat:reactRead');
  });
});
