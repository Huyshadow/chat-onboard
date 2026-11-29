import { createChatEngine } from '@chat/application/engine';
import type { ChatEngine, ChatEngineDeps, ChatEngineState, ChatEvent } from '@chat/application/chat-engine';
import type { Update } from '@chat/application/inbound-queue';
import { sendBatchItem } from '@chat/application/send-queue';
import type { StoredMessage } from '@shared/domain/chat-domain';
import { FrameType } from './frame';
import { type InboundFrame, type WireMessage, type WireUpdate } from './protocol';

export interface EngineDeps extends Omit<ChatEngineDeps, 'send'> {
  send(type: FrameType, payload: unknown): void;
}

/** Protocol-facing engine used by TCP composition; business rules live in application/engine.ts. */
export interface Engine extends Omit<ChatEngine, 'handle'> {
  handle(...frame: InboundFrame): void;
}

/** What a v1/v2 socket used to get from the server for a sealed message, now shown by the client itself. */
export const SEALED_PLACEHOLDER = '(encrypted message: update your app to read it)';

export function messageFromWire(message: WireMessage, convId = message.conv_id): StoredMessage {
  const attachment = message.attachment;
  return {
    convId,
    serverId: message.server_id,
    serverMsgId: message.server_msg_id,
    sender: message.sender,
    // The row's key (v1 ERD): my own unsent row is matched on (sender, device, client_msg_id) and turned sent.
    ...(message.sender_device && { senderDeviceId: message.sender_device }),
    ...(message.client_msg_id && { clientMsgId: message.client_msg_id }),
    // v3+ sockets get end-to-end encrypted messages as ciphertext; this client cannot open them.
    body: message.sealed && message.body === '' ? SEALED_PLACEHOLDER : message.body,
    ts: message.ts,
    ...(attachment && { attachment: { mediaId: attachment.media_id, name: attachment.name, size: attachment.size, mime: attachment.mime, sha256: attachment.sha256 } }),
    // The baseline of the stored played revision: reactions the message already had when it arrived never play. A
    // history row stores its whole set with it (F8, §8.8).
    ...(message.reaction_revision !== undefined && { reactionRev: Number(message.reaction_revision), reactions: reactionsFromWire(message) ?? [] }),
    // G5: already recalled on the server (a history page): stored blank and marked, so it is never counted unread.
    ...(message.recalled && { recalled: true }),
  };
}

/** A message's reacts as the wire carries them (F8): every member's count, numbers instead of decimal strings. */
export function reactionsFromWire(message: WireMessage): { userId: string; reactKey: string; count: number }[] | undefined {
  return message.reactions?.map((r) => ({ userId: r.user_id, reactKey: r.react_key, count: Number(r.count) }));
}

/** One update of my log (MSG_BATCH or a getDifference page) in the inbound queue's shape. */
export function updateFromWire(update: WireUpdate): Update {
  const conv = update.conv;
  return {
    pts: update.pts, ptsCount: update.pts_count, kind: update.kind, convId: update.conv_id,
    ...(update.server_id !== undefined && { serverId: update.server_id }),
    ...(update.message && { message: messageFromWire(update.message, update.conv_id) }),
    ...(conv && { conv: { convId: conv.conv_id, kind: conv.kind, title: conv.title, members: conv.members ?? [] } }),
    ...(update.message?.ref_seq !== undefined && { refSeq: update.message.ref_seq }),
    ...(update.message?.recalled && { recalled: true }),
    ...(update.read && { read: { upTo: update.read.up_to, readAt: update.read.read_at } }),
    ...(update.react_read && { reactRead: { serverId: update.react_read.server_id, rev: update.react_read.rev } }),
    ...(update.react && {
      react: {
        serverId: update.react.server_id, rev: update.react.rev,
        rows: (update.react.rows ?? []).map((r) => ({ userId: r.user_id, reactKey: r.react_key, count: Number(r.count) })),
        ...(update.react.op && {
          op: {
            user: update.react.op.user, device: update.react.op.device, clientReactId: update.react.op.client_react_id,
            reactKey: update.react.op.react_key ?? null, op: update.react.op.op, ...(update.react.op.effect && { effect: update.react.op.effect }), rev: update.react.op.rev,
          },
        }),
      },
    }),
  };
}

/** Exported for tests; the engine below is the only production caller. */
export function eventFromFrame(...[type, payload]: InboundFrame): ChatEvent | null {
  switch (type) {
    case FrameType.Receipt:
      return { type: 'receipt', convId: payload.conv_id, user: payload.user, deliveredId: payload.delivered_id, readId: payload.read_id, readAt: payload.read_at > 0 ? payload.read_at : null };
    case FrameType.ReadAck:
      // v9: the answer to a REACT_READ (R6): one item per message, each with where its `react_read` landed in my log.
      if (payload.react) return { type: 'reactReadAck', items: (payload.react.items ?? []).map((i) => ({ convId: i.conv_id, serverId: i.server_id, pts: i.pts, ptsCount: i.pts_count })) };
      return { type: 'readAck', convId: payload.conv_id, upTo: payload.up_to, pts: payload.pts, ptsCount: payload.pts_count };
    case FrameType.AckBatch:
      return {
        type: 'ackBatch', convId: payload.conv_id,
        ...(payload.status && { status: payload.status }),
        ...(payload.retry_after_ms !== undefined && { retryAfterMs: payload.retry_after_ms }),
        items: (payload.items ?? []).map((item) => ({
          clientMsgId: item.client_msg_id, status: item.status,
          ...(item.code && { code: item.code }),
          ...(item.server_msg_id && { serverMsgId: item.server_msg_id }),
          ...(item.server_id !== undefined && { serverId: item.server_id }),
          ...(item.ts !== undefined && { ts: item.ts }),
          ...(item.pts !== undefined && { pts: item.pts }),
          ...(item.pts_count !== undefined && { ptsCount: item.pts_count }),
        })),
      };
    case FrameType.MsgBatch:
      return { type: 'msgBatch', updates: payload.updates.map(updateFromWire) };
    case FrameType.SyncNeeded:
      return { type: 'syncNeeded', pts: payload.pts };
    case FrameType.Error:
      return null; // SEND_BATCH refusals are returned in ACK_BATCH.
    case FrameType.HelloOK:
      return null; // Handshake belongs to the TCP client, not the application.
    case FrameType.ReactAckBatch:
      return {
        type: 'reactAck', convId: payload.conv_id,
        ...(payload.status && { status: payload.status }),
        ...(payload.retry_after_ms !== undefined && { retryAfterMs: payload.retry_after_ms }),
        items: (payload.items ?? []).map((item) => ({
          clientReactId: item.client_react_id, status: item.status,
          ...(item.code && { code: item.code }),
          ...(item.rev !== undefined && item.rev > 0 && { rev: item.rev }),
        })),
      };
    case FrameType.ReactsResult:
      return null; // The catalogue's (react-catalogue.ts); never the chat engine's.
  }
}

export function createEngine(deps: EngineDeps, initial?: ChatEngineState): Engine {
  const application = createChatEngine({
    ...deps,
    send(command) {
      switch (command.type) {
        case 'sendBatch':
          deps.send(FrameType.SendBatch, { conv_id: command.convId, items: command.items.map(sendBatchItem) });
          return;
        case 'read':
          deps.send(FrameType.Read, { conv_id: command.convId, up_to: command.upTo });
          return;
        case 'reactRead':
          deps.send(FrameType.ReactRead, { items: command.items.map((i) => ({ conv_id: i.convId, server_id: i.serverId, rev: i.rev })) });
          return;
        case 'delivered':
          deps.send(FrameType.Delivered, { items: command.items.map((i) => ({ conv_id: i.convId, up_to: i.upTo })) });
          return;
        case 'react':
          deps.send(FrameType.React, {
            conv_id: command.convId,
            items: command.items.map((t) => ({
              client_react_id: t.clientReactId, op: t.op, server_id: t.serverId,
              ...(t.reactKey !== null && { react_key: t.reactKey }), ...(t.effect && { effect: t.effect }),
            })),
          });
          return;
      }
    },
  }, initial);
  return {
    ...application,
    get convs() { return application.convs; },
    get outbox() { return application.outbox; },
    get pts() { return application.pts; },
    snapshot() { return application.snapshot(); },
    handle(...frame) {
      const event = eventFromFrame(...frame);
      if (event) application.handle(event);
    },
  };
}
