import { describe, expect, it } from 'vitest';
import type { LocalMessage, SyncEvent } from '@shared/domain/chat-events';
import { type ConvProjection, applyEvents } from '../../../src/chat/application/projection';

type EventType = SyncEvent['type'];
type MessagePayload = Extract<SyncEvent, { type: 'message_created' }>['payload'];

const empty = (convId: number): ConvProjection => ({
  convId,
  lastEventSeq: 0,
  lastMsgSeq: 0,
  messages: new Map(),
  reactions: new Map(),
  readState: new Map(),
});

const msg = (messageSeq: number, serverMsgId: string): MessagePayload => ({
  messageSeq,
  serverMsgId,
  senderUserId: 'bob',
  senderDeviceId: null,
  clientMsgId: null,
  body: `body ${messageSeq}`,
  createdAt: 1_000 + messageSeq,
});

const withPending = (
  state: ConvProjection,
  p: Pick<LocalMessage, 'localId' | 'clientMsgId' | 'senderUserId'>,
): ConvProjection => {
  const pending: LocalMessage = {
    localId: p.localId,
    convId: state.convId,
    messageSeq: null,
    serverMsgId: null,
    senderUserId: p.senderUserId,
    senderDeviceId: null,
    clientMsgId: p.clientMsgId,
    requestKey: null,
    body: 'pending body',
    state: 'pending',
    createdAt: 1,
  };
  return { ...state, messages: new Map(state.messages).set(pending.localId, pending) };
};

const ev = (eventSeq: number, type: EventType, payload: unknown): SyncEvent =>
  ({
    convId: 1,
    eventSeq,
    eventId: `e-${eventSeq}`,
    type,
    actorUserId: 'bob',
    actorDeviceId: null,
    opId: null,
    payloadVersion: 1,
    createdAt: 2_000 + eventSeq,
    payload,
  }) as SyncEvent;

describe('applyEvents', () => {
  it('creates an acked message with the deterministic local id and advances both seqs', () => {
    const r = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]);
    expect(r.applied).toBe(1);
    expect(r.state.messages.get('m:1:1')).toMatchObject({ messageSeq: 1, serverMsgId: 's1', state: 'acked' });
    expect(r.state).toMatchObject({ lastEventSeq: 1, lastMsgSeq: 1 });
  });
  it('skips an already-applied eventSeq without changing state', () => {
    const once = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]).state;
    const twice = applyEvents(once, [ev(1, 'message_created', msg(1, 's1'))]);
    expect(twice.applied).toBe(0);
    expect(twice.state.messages.size).toBe(1);
  });
  it('sorts a batch by eventSeq before applying', () => {
    const r = applyEvents(empty(1), [ev(2, 'message_created', msg(2, 's2')), ev(1, 'message_created', msg(1, 's1'))]);
    expect(r.state.lastEventSeq).toBe(2);
  });
  it('reconciles the echo of my own send into the pending bubble: one bubble, same local id', () => {
    const s = withPending(empty(1), { localId: 'c7', clientMsgId: 'c7', senderUserId: 'alice' });
    const r = applyEvents(s, [ev(1, 'message_created', { ...msg(1, 's1'), senderUserId: 'alice', clientMsgId: 'c7' })]);
    expect([...r.state.messages.keys()]).toEqual(['c7']);
    expect(r.state.messages.get('c7')).toMatchObject({ state: 'acked', messageSeq: 1, serverMsgId: 's1' });
  });
  it('does not create a second row for a known serverMsgId', () => {
    const s = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]).state;
    const r = applyEvents(s, [ev(2, 'message_created', msg(1, 's1'))]);
    expect(r.state.messages.size).toBe(1);
    expect(r.state.lastEventSeq).toBe(2);
  });
  it('stores a reaction whose message is not cached and advances the cursor (D9)', () => {
    const r = applyEvents(empty(1), [ev(1, 'reaction_set', { messageSeq: 40, userId: 'bob', reactKey: 'like', revision: 1 })]);
    expect([...r.state.reactions.values()]).toEqual([{ convId: 1, messageSeq: 40, userId: 'bob', reactKey: 'like', revision: 1 }]);
    expect(r.state.lastEventSeq).toBe(1);
  });
  it('treats set and unset as desired state, never a toggle (D10)', () => {
    const set = ev(1, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 1 });
    const unset = ev(2, 'reaction_unset', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 2 });
    const again = ev(3, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 3 });
    expect(applyEvents(empty(1), [set, { ...set, eventSeq: 2 }]).state.reactions.size).toBe(1);
    expect(applyEvents(empty(1), [set, unset]).state.reactions.size).toBe(0);
    expect(applyEvents(empty(1), [set, unset, again]).state.reactions.size).toBe(1);
  });
  it('ignores a reaction_set with a lower revision than the stored one, but still advances', () => {
    const r = applyEvents(empty(1), [
      ev(1, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 5 }),
      ev(2, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 4 }),
    ]);
    expect([...r.state.reactions.values()][0]!.revision).toBe(5);
    expect(r.state.lastEventSeq).toBe(2);
  });
  it('keeps the highest read position per user', () => {
    const r = applyEvents(empty(1), [ev(1, 'read_updated', { userId: 'bob', lastReadSeq: 9 }), ev(2, 'read_updated', { userId: 'bob', lastReadSeq: 4 })]);
    expect(r.state.readState.get('bob')).toBe(9);
  });
  it('stops at a gap and does not advance past it', () => {
    const r = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1')), ev(3, 'message_created', msg(3, 's3'))]);
    expect(r.applied).toBe(1);
    expect(r.state.lastEventSeq).toBe(1);
    expect(r.stopped).toEqual({ reason: 'gap', expected: 2, got: 3 });
  });
  it('stops at an unknown payload version or type without advancing', () => {
    const r = applyEvents(empty(1), [{ ...ev(1, 'read_updated', { userId: 'bob', lastReadSeq: 1 }), payloadVersion: 2 }]);
    expect(r).toMatchObject({ applied: 0, stopped: { reason: 'unsupported', eventSeq: 1, payloadVersion: 2 } });
    expect(r.state.lastEventSeq).toBe(0);
  });
  it('refuses an event for another conversation', () => {
    expect(applyEvents(empty(1), [{ ...ev(1, 'read_updated', { userId: 'b', lastReadSeq: 1 }), convId: 2 }]).stopped).toEqual({ reason: 'wrong_conv', eventSeq: 1, convId: 2 });
  });
  it('does not mutate its input', () => {
    const s = empty(1);
    applyEvents(s, [ev(1, 'message_created', msg(1, 's1'))]);
    expect(s.messages.size).toBe(0);
    expect(s.lastEventSeq).toBe(0);
  });
});
