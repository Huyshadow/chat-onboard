import { createChatEngine } from '@chat/application/engine';
import type { ChatEngine, ChatEngineDeps, ChatEngineState, ChatEvent } from '@chat/application/chat-engine';
import type { StoredMessage } from '@shared/domain/chat-domain';
import { FrameType } from './frame';
import { SYNC_PAGE_SIZE, type InboundFrame, type WireMessage } from './protocol';

export interface EngineDeps extends Omit<ChatEngineDeps, 'send' | 'historyPageSize'> {
  send(type: FrameType, payload: unknown): void;
}

/** Protocol-facing engine used by TCP composition; business rules live in application/engine.ts. */
export interface Engine extends Omit<ChatEngine, 'handle'> {
  handle(...frame: InboundFrame): void;
}

/** What a v1/v2 socket used to get from the server for a sealed message, now shown by the client itself. */
export const SEALED_PLACEHOLDER = '(encrypted message: update your app to read it)';

function messageFromWire(message: WireMessage, convId = message.conv_id): StoredMessage {
  const attachment = message.attachment;
  return {
    convId,
    serverId: message.server_id,
    serverMsgId: message.server_msg_id,
    sender: message.sender,
    // v3+ sockets get end-to-end encrypted messages as ciphertext; this client cannot open them.
    body: message.sealed && message.body === '' ? SEALED_PLACEHOLDER : message.body,
    ts: message.ts,
    ...(attachment && { attachment: { mediaId: attachment.media_id, name: attachment.name, size: attachment.size, mime: attachment.mime, sha256: attachment.sha256 } }),
    // The baseline of the stored played revision: reactions the message already had when it arrived never play.
    ...(message.reaction_revision !== undefined && { reactionRev: Number(message.reaction_revision) }),
  };
}

function eventFromFrame(...[type, payload]: InboundFrame): ChatEvent | null {
  switch (type) {
    case FrameType.InboxResult:
      return { type: 'inbox', items: (payload.items ?? []).map((item) => ({ convId: item.conv_id, lastSeq: item.last_seq, readSeq: item.read_seq })) };
    case FrameType.SyncResult:
      return {
        type: 'history', convId: payload.conv_id, fromSeq: payload.from_seq, messages: (payload.messages ?? []).map((message) => messageFromWire(message, payload.conv_id)),
        ...(payload.receipts && { receipts: payload.receipts.map((r) => ({ user: r.user, deliveredSeq: r.delivered_seq, readSeq: r.read_seq })) }),
      };
    case FrameType.Receipt:
      return { type: 'receipt', convId: payload.conv_id, user: payload.user, deliveredSeq: payload.delivered_seq, readSeq: payload.read_seq };
    case FrameType.Deliver:
      return { type: 'message', message: messageFromWire(payload) };
    case FrameType.Ack:
      return { type: 'accepted', convId: payload.conv_id, clientMsgId: payload.client_msg_id, serverMsgId: payload.server_msg_id, seq: payload.server_id, ts: payload.ts };
    case FrameType.Error:
      // Only SEND failures have a reference. The application decides catch-up relevance.
      return payload.ref
        ? {
            type: 'sendRejected', clientMsgId: payload.ref,
            // A wait, not a verdict: resend the window in order (out_of_order: an earlier one has not committed yet).
            retryable: payload.code === 'retry' || payload.code === 'rate_limited' || payload.code === 'out_of_order',
            ...(payload.retry_after_ms !== undefined && { retryAfterMs: payload.retry_after_ms }),
          }
        : { type: 'catchUpRejected', convId: payload.conv_id, retryable: payload.code === 'retry' };
    case FrameType.HelloOK:
      return null; // Handshake belongs to the TCP client, not the application.
    case FrameType.ReactAck:
    case FrameType.ReactReject:
    case FrameType.Event:
    case FrameType.EventSyncResult:
    case FrameType.ReactsResult:
      return null; // The react path's (frames-link.ts, frames-wiring.ts); never the chat engine's.
  }
}

export function createEngine(deps: EngineDeps, initial?: ChatEngineState): Engine {
  let rejectionCode: string | undefined;
  let rejectedClientMsgId: string | undefined;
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
            conv_id: command.convId, client_msg_id: command.clientMsgId, body: command.body, dev_seq: command.devSeq, inc: command.inc,
            ...(attachment && { attachment: { media_id: attachment.mediaId, name: attachment.name } }),
          });
          return;
        }
        case 'read':
          deps.send(FrameType.Read, { conv_id: command.convId, up_to_seq: command.upToSeq });
          return;
        case 'delivered':
          deps.send(FrameType.Delivered, { conv_id: command.convId, up_to_seq: command.upToSeq });
          return;
      }
    },
    stage(entry, stage, fields) {
      const isRejectedSend = entry.clientMsgId === rejectedClientMsgId && (stage === 'retry' || stage === 'failed');
      deps.stage?.(entry, stage, { ...fields, ...(isRejectedSend && rejectionCode !== undefined && { code: rejectionCode }) });
    },
  }, initial);
  return {
    ...application,
    get convs() { return application.convs; },
    get outbox() { return application.outbox; },
    snapshot() { return application.snapshot(); },
    handle(...frame) {
      const event = eventFromFrame(...frame);
      rejectionCode = frame[0] === FrameType.Error ? frame[1].code : undefined;
      rejectedClientMsgId = event?.type === 'sendRejected' ? event.clientMsgId : undefined;
      try {
        if (event) application.handle(event);
      } finally {
        rejectionCode = undefined;
        rejectedClientMsgId = undefined;
      }
    },
  };
}
