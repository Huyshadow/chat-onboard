import { describe, expect, it } from 'vitest';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { createFrameLink } from '../../../src/chat/adapters/server/frames-link';
import { parseInbound, PROTOCOL_VERSION, type InboundFrame } from '../../../src/chat/adapters/server/protocol';
import type { ServerFrame, WireOp } from '../../../src/chat/application/frame-contract';
import type { EventsReply } from '../../../src/chat/application/frames';

const me = { userId: 'alice', deviceId: 'phone' };

function inbound(type: number, payload: unknown): InboundFrame {
  const parsed = parseInbound(type, payload);
  if (parsed === null || parsed === 'invalid') throw new Error(`frame ${type} did not parse: ${JSON.stringify(payload)}`);
  return parsed;
}

function setup() {
  const sent: [number, unknown][] = [];
  const link = createFrameLink((type, payload) => {
    sent.push([type, payload]);
    return true;
  });
  const frames: ServerFrame[] = [];
  let closed = 0;
  const conn = link.server.connect(me, (f) => frames.push(f), () => (closed += 1));
  return { link, sent, frames, conn, closed: () => closed };
}

const add: WireOp = { schema_version: 1, type: 'REACT_ADD', op_id: 'phone:1', conversation_id: '7', message_seq: '3', react_id: 'r-1', delta: '5' };
const clear: WireOp = { schema_version: 1, type: 'REACT_CLEAR', op_id: 'phone:2', conversation_id: '7', message_seq: '3' };

describe('react link over the chat protocol', () => {
  it('speaks protocol v7 (the react frames are v4\'s, unchanged)', () => {
    expect(PROTOCOL_VERSION).toBe(7);
  });

  it('sends ops as REACT_ADD / REACT_CLEAR with the wire fields only', () => {
    const { sent, conn } = setup();
    conn.send(add);
    conn.send(clear);
    expect(sent).toEqual([
      [FrameType.ReactAdd, { op_id: 'phone:1', conversation_id: '7', message_seq: '3', react_id: 'r-1', delta: '5' }],
      [FrameType.ReactClear, { op_id: 'phone:2', conversation_id: '7', message_seq: '3' }],
    ]);
  });

  it('hands REACT_ACK, REACT_REJECT and EVENT to the engine in the harness shapes', () => {
    const { link, frames } = setup();
    const ack = { op_id: 'phone:1', outcome: 'APPLIED', conversation_id: '7', message_seq: '3', event_seq: '12', react_key: 'heart', count: '7', revision: '9' };
    const reject = { op_id: 'phone:2', code: 'UNKNOWN_MESSAGE' };
    const event = { conversation_id: '7', event_seq: '13', kind: 'reactions_cleared', message_seq: '3', actor_user_id: 'bob', actor_device_id: 'pc', op_id: 'pc:9', react_key: null, count: '0', revision: '10', is_noop: false };
    expect(link.handle(...inbound(FrameType.ReactAck, ack))).toBe(true);
    expect(link.handle(...inbound(FrameType.ReactReject, reject))).toBe(true);
    expect(link.handle(...inbound(FrameType.Event, event))).toBe(true);
    expect(frames).toEqual([
      { schema_version: 1, type: 'ACK', ...ack },
      { schema_version: 1, type: 'REJECT', ...reject },
      { schema_version: 1, type: 'EVENT', ...event },
    ]);
  });

  it('keeps a long press on an EVENT, live and in catch-up; an unknown effect reads as a click', () => {
    const { link, frames } = setup();
    const added = { conversation_id: '7', event_seq: '14', kind: 'reaction_added', message_seq: '3', actor_user_id: 'bob', actor_device_id: 'pc', op_id: 'pc:10', react_key: 'heart', count: '1', revision: '11', is_noop: false };
    link.handle(...inbound(FrameType.Event, { ...added, effect: 'big' }));
    link.handle(...inbound(FrameType.Event, { ...added, event_seq: '15', effect: 'huge' }));
    expect(frames.map((f) => (f.type === 'EVENT' ? f.effect : null))).toEqual(['big', undefined]);
    const page = inbound(FrameType.EventSyncResult, { conversation_id: '7', events: [{ ...added, effect: 'big' }], high_water: '14' });
    expect((page[1] as { events: { effect?: string }[] }).events[0]!.effect).toBe('big');
  });

  it('leaves chat frames to the chat engine', () => {
    const { link } = setup();
    expect(link.handle(...inbound(FrameType.AckBatch, { conv_id: 7, items: [{ client_msg_id: 'c', status: 'ok', server_msg_id: 's', server_id: 1, ts: 1 }] }))).toBe(false);
    expect(link.handle(...inbound(FrameType.Error, { code: 'retry', ref: 'c-1' }))).toBe(false);
    expect(link.handle(...inbound(FrameType.Error, { code: 'retry', conv_id: 7 }))).toBe(false);
  });

  it('pages catch-up with EVENT_SYNC and answers each conversation from its own result', () => {
    const { link, sent } = setup();
    const got: Record<string, EventsReply> = {};
    link.server.fetchEvents(me, { convId: '7', after: 4, through: Number.MAX_SAFE_INTEGER, limit: 50 }, (r) => (got['7'] = r));
    link.server.fetchEvents(me, { convId: '8', after: 0, through: 40, limit: 50 }, (r) => (got['8'] = r));
    expect(sent).toEqual([
      [FrameType.EventSync, { conversation_id: '7', after_event_seq: '4', limit: 50 }],
      [FrameType.EventSync, { conversation_id: '8', after_event_seq: '0', through_event_seq: '40', limit: 50 }],
    ]);
    const ev = { conversation_id: '8', event_seq: '1', kind: 'message_created', message_seq: '1', actor_user_id: 'bob', actor_device_id: 'pc', op_id: 'c-1', react_key: null, count: '0', revision: '0', is_noop: false };
    expect(link.handle(...inbound(FrameType.EventSyncResult, { conversation_id: '8', events: [ev], high_water: '40', has_more: true }))).toBe(true);
    expect(got['8']).toEqual({ ok: true, events: [{ schema_version: 1, type: 'EVENT', ...ev }], highWater: 40 });
    expect(got['7']).toBeUndefined();
    // A refused catch-up (its ERROR names the conversation) fails that fetch, so the engine pauses and retries;
    // the chat engine sees the ERROR too, in case it was its own SYNC.
    expect(link.handle(...inbound(FrameType.Error, { code: 'retry', conv_id: 7 }))).toBe(false);
    expect(got['7']).toEqual({ ok: false });
  });

  it('turns an ERROR about one of its ops into what the engine acts on', () => {
    const { link, conn, frames } = setup();
    conn.send(add);
    expect(link.handle(...inbound(FrameType.Error, { code: 'rate_limited', ref: 'phone:1', retry_after_ms: 50 }))).toBe(true);
    expect(link.handle(...inbound(FrameType.Error, { code: 'bad_request', ref: 'phone:1' }))).toBe(true);
    // retry: nothing to hand on, the engine resends the same op_id when its answer does not come.
    expect(link.handle(...inbound(FrameType.Error, { code: 'retry', ref: 'phone:1' }))).toBe(true);
    expect(frames).toEqual([
      { schema_version: 1, type: 'REJECT', op_id: 'phone:1', code: 'RATE_LIMITED', retry_after_ms: 50 },
      { schema_version: 1, type: 'REJECT', op_id: 'phone:1', code: 'FORBIDDEN' },
    ]);
  });

  it('on a lost socket fails the open fetches and closes the engine link', () => {
    const { link, closed } = setup();
    let reply: EventsReply | undefined;
    link.server.fetchEvents(me, { convId: '7', after: 0, through: 9, limit: 50 }, (r) => (reply = r));
    link.disconnected();
    expect(reply).toEqual({ ok: false });
    expect(closed()).toBe(1);
  });

  it('reads v4 message fields and keeps v2 messages valid', () => {
    const m = { conv_id: 7, server_id: 3, server_msg_id: 's', sender: 'bob', body: 'hi', ts: 1, event_seq: 12, reactions: [{ user_id: 'bob', react_key: 'heart', count: '2' }], reaction_revision: '4' };
    // v5: messages come inside MSG_BATCH updates; the message schema is the same.
    const batch = (message: Record<string, unknown>) => ({ updates: [{ pts: 1, pts_count: 1, kind: 'message', conv_id: 7, server_id: 3, message }] });
    const [, parsed] = inbound(FrameType.MsgBatch, batch(m)) as [number, { updates: { message: Record<string, unknown> }[] }];
    expect(parsed.updates[0]!.message).toMatchObject({ event_seq: 12, reactions: [{ user_id: 'bob', react_key: 'heart', count: '2' }], reaction_revision: '4' });
    expect(parseInbound(FrameType.MsgBatch, batch({ conv_id: 7, server_id: 3, server_msg_id: 's', sender: 'bob', body: 'hi', ts: 1 }))).not.toBe('invalid');
    expect(parseInbound(FrameType.MsgBatch, batch({ ...m, reactions: [{ user_id: 'bob', react_key: 'heart', count: '0' }] }))).toBe('invalid');
  });
});

describe('message events', () => {
  it('hands a message creation to the engine as its message_created event, so the cursor passes it', () => {
    const { link, frames } = setup();
    link.messageCreated({ convId: 7, seq: 3, eventSeq: 12, sender: 'bob', senderDevice: 'pc', opId: 's-3' });
    link.messageCreated({ convId: 7, seq: 4, eventSeq: 0, sender: 'bob', senderDevice: 'pc', opId: 's-4' }); // a v3 server: nothing
    expect(frames).toEqual([{
      schema_version: 1, type: 'EVENT', conversation_id: '7', event_seq: '12', kind: 'message_created', message_seq: '3',
      actor_user_id: 'bob', actor_device_id: 'pc', op_id: 's-3', react_key: null, count: '0', revision: '0', is_noop: false,
    }]);
  });
});
