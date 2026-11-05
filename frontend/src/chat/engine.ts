import { createChatEngine } from './application/engine';
import type { ChatEngine, ChatEngineDeps, ChatEngineState, ChatEvent } from './application/chat-engine';
import type { StoredMessage } from '../shared/chat-domain';
import { FrameType } from './frame';
import { SYNC_PAGE_SIZE, type InboundFrame, type WireMessage } from './protocol';

export interface EngineDeps extends Omit<ChatEngineDeps, 'send' | 'historyPageSize'> {
  send(type: FrameType, payload: unknown): void;
}

/** Protocol-facing engine used by TCP composition; business rules live in application/engine.ts. */
export interface Engine extends Omit<ChatEngine, 'handle'> {
  handle(...frame: InboundFrame): void;
}

function messageFromWire(message: WireMessage, convId = message.conv_id): StoredMessage {
  const attachment = message.attachment;
  return {
    convId,
    seq: message.seq,
    serverMsgId: message.server_msg_id,
    sender: message.sender,
    body: message.body,
    ts: message.ts,
    ...(attachment && { attachment: { mediaId: attachment.media_id, name: attachment.name, size: attachment.size, mime: attachment.mime, sha256: attachment.sha256 } }),
  };
}

function eventFromFrame(...[type, payload]: InboundFrame): ChatEvent | null {
  switch (type) {
    case FrameType.InboxResult:
      return { type: 'inbox', items: (payload.items ?? []).map((item) => ({ convId: item.conv_id, lastSeq: item.last_seq, readSeq: item.read_seq })) };
    case FrameType.SyncResult:
      return { type: 'history', convId: payload.conv_id, fromSeq: payload.from_seq, messages: (payload.messages ?? []).map((message) => messageFromWire(message, payload.conv_id)) };
    case FrameType.Deliver:
      return { type: 'message', message: messageFromWire(payload) };
    case FrameType.Ack:
      return { type: 'accepted', convId: payload.conv_id, clientMsgId: payload.client_msg_id, serverMsgId: payload.server_msg_id, seq: payload.seq, ts: payload.ts };
    case FrameType.Error:
      return { type: 'error', code: payload.code, ref: payload.ref, convId: payload.conv_id };
    case FrameType.HelloOK:
      return null; // Handshake belongs to the TCP client, not the application.
  }
}

export function createEngine(deps: EngineDeps, initial?: ChatEngineState): Engine {
  const application = createChatEngine({
    ...deps,
    historyPageSize: SYNC_PAGE_SIZE,
    send(command) {
      switch (command.type) {
        case 'inbox':
          deps.send(FrameType.Inbox, {});
          return;
        case 'sync':
          deps.send(FrameType.Sync, { conv_id: command.convId, from_seq: command.fromSeq });
          return;
        case 'send': {
          const attachment = command.attachment;
          deps.send(FrameType.Send, {
            conv_id: command.convId, client_msg_id: command.clientMsgId, body: command.body,
            ...(attachment && { attachment: { media_id: attachment.mediaId, name: attachment.name } }),
          });
          return;
        }
        case 'read':
          deps.send(FrameType.Read, { conv_id: command.convId, up_to_seq: command.upToSeq });
          return;
      }
    },
  }, initial);
  return {
    ...application,
    handle(...frame) {
      const event = eventFromFrame(...frame);
      if (event) application.handle(event);
    },
  };
}
