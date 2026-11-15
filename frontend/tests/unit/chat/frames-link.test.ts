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

const select: WireOp = { schema_version: 1, type: 'FRAME_SELECT', op_id: 'phone:1', conversation_id: '7', message_seq: '3', frame_asset_id: 'r-1', base_revision: '0' };
const remove: WireOp = { schema_version: 1, type: 'FRAME_REMOVE', op_id: 'phone:2', conversation_id: '7', message_seq: '3', base_revision: '1' };

describe('frame link over the chat protocol', () => {
  it('speaks protocol v4', () => {
    expect(PROTOCOL_VERSION).toBe(4);
  });

  it('sends ops as FRAME_SELECT / FRAME_REMOVE with the wire fields only', () => {
    const { sent, conn } = setup();
    conn.send(select);
    conn.send(remove);
    expect(sent).toEqual([
      [FrameType.FrameSelect, { op_id: 'phone:1', conversation_id: '7', message_seq: '3', frame_asset_id: 'r-1', base_revision: '0' }],
      [FrameType.FrameRemove, { op_id: 'phone:2', conversation_id: '7', message_seq: '3', base_revision: '1' }],
    ]);
  });

  it('hands FRAME_ACK, FRAME_REJECT and EVENT to the engine in the harness shapes', () => {
    const { link, frames } = setup();
    const ack = { op_id: 'phone:1', outcome: 'APPLIED', conversation_id: '7', message_seq: '3', event_seq: '12', frame_asset_id: 'r-1', frame_revision: '1' };
    const reject = { op_id: 'phone:2', code: 'FORBIDDEN', current: { frame_asset_id: 'r-1', frame_revision: '1' } };
    const event = { conversation_id: '7', event_seq: '13', kind: 'frame_removed', message_seq: '3', actor_user_id: 'bob', actor_device_id: 'pc', op_id: 'pc:9', frame_asset_id: null, frame_revision: '2', is_noop: false };
    expect(link.handle(...inbound(FrameType.FrameAck, ack))).toBe(true);
    expect(link.handle(...inbound(FrameType.FrameReject, reject))).toBe(true);
    expect(link.handle(...inbound(FrameType.Event, event))).toBe(true);
    expect(frames).toEqual([
      { schema_version: 1, type: 'ACK', ...ack },
      { schema_version: 1, type: 'REJECT', ...reject },
      { schema_version: 1, type: 'EVENT', ...event },
    ]);
  });

  it('leaves chat frames to the chat engine', () => {
    const { link } = setup();
    expect(link.handle(...inbound(FrameType.Ack, { client_msg_id: 'c', server_msg_id: 's', conv_id: 7, seq: 1, ts: 1 }))).toBe(false);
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
    const ev = { conversation_id: '8', event_seq: '1', kind: 'message_created', message_seq: '1', actor_user_id: 'bob', actor_device_id: 'pc', op_id: 'c-1', frame_asset_id: null, frame_revision: '0', is_noop: false };
    expect(link.handle(...inbound(FrameType.EventSyncResult, { conversation_id: '8', events: [ev], high_water: '40', has_more: true }))).toBe(true);
    expect(got['8']).toEqual({ ok: true, events: [{ schema_version: 1, type: 'EVENT', ...ev }], highWater: 40 });
    expect(got['7']).toBeUndefined();
    // A refused catch-up (its ERROR names the conversation) fails that fetch, so the engine pauses and retries;
    // the chat engine sees the ERROR too, in case it was its own SYNC.
    expect(link.handle(...inbound(FrameType.Error, { code: 'retry', conv_id: 7 }))).toBe(false);
    expect(got['7']).toEqual({ ok: false });
  });

  it("swallows an ERROR about one of its ops: the engine resends it with the same op_id", () => {
    const { link, conn, frames } = setup();
    conn.send(select);
    expect(link.handle(...inbound(FrameType.Error, { code: 'rate_limited', ref: 'phone:1', retry_after_ms: 50 }))).toBe(true);
    expect(frames).toEqual([]);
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
    const m = { conv_id: 7, seq: 3, server_msg_id: 's', sender: 'bob', body: 'hi', ts: 1, event_seq: 12, frame_asset_id: 'r-1', frame_revision: 1 };
    const [, parsed] = inbound(FrameType.Deliver, m) as [number, Record<string, unknown>];
    expect(parsed).toMatchObject({ event_seq: 12, frame_asset_id: 'r-1', frame_revision: 1 });
    expect(parseInbound(FrameType.Deliver, { conv_id: 7, seq: 3, server_msg_id: 's', sender: 'bob', body: 'hi', ts: 1 })).not.toBe('invalid');
  });
});

describe('message events', () => {
  it('hands a message creation to the engine as its message_created event, so the cursor passes it', () => {
    const { link, frames } = setup();
    link.messageCreated({ convId: 7, seq: 3, eventSeq: 12, sender: 'bob', senderDevice: 'pc', opId: 's-3' });
    link.messageCreated({ convId: 7, seq: 4, eventSeq: 0, sender: 'bob', senderDevice: 'pc', opId: 's-4' }); // a v3 server: nothing
    expect(frames).toEqual([{
      schema_version: 1, type: 'EVENT', conversation_id: '7', event_seq: '12', kind: 'message_created', message_seq: '3',
      actor_user_id: 'bob', actor_device_id: 'pc', op_id: 's-3', frame_asset_id: null, frame_revision: '0', is_noop: false,
    }]);
  });
});
