import { z } from 'zod';
import { MAX_CHAT_BODY } from '@shared/limits';
import { ConvId, Sha256Hex } from '@shared/ipc/primitives';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import { FrameType } from './frame';

// Payload shapes from SRC/backend internal/proto/messages.go. Parsed loosely (extra keys allowed):
// a newer server may add fields, and v in HELLO is what signals an incompatible change.
// v2 because the server answers a v1 socket with the codes of old clients: `session_revoked` and `token_expired` both
// arrive as `forbidden`, so a v1 client could neither sign out when its session ended nor swap an expired token.
// v2 adds recall messages, DELIVERED and RECEIPT frames; this client reads an unknown frame type as nothing.
export const PROTOCOL_VERSION = 2;
export const SYNC_PAGE_SIZE = 200;

const Seq = z.number().int().nonnegative();
// Refusing a frame drops the connection, and SYNC would replay the same message on every reconnect, so
// out-of-range values are read as harmless ones instead. A ts outside the safe range reads as unknown (0).
const Ts = z.number().transform((ts) => (Number.isSafeInteger(ts) && ts >= 0 ? ts : 0));
// The server caps a body at MAX_CHAT_BODY bytes, which is never fewer UTF-16 units; only a broken peer sends more.
const Body = z.string().transform((body) => (body.length > MAX_CHAT_BODY ? body.slice(0, MAX_CHAT_BODY) : body));

export const HelloOK = z.object({ node: z.string().max(128), media: z.string().max(256).optional() });
export const Ack = z.object({ client_msg_id: z.string().max(64), server_msg_id: z.string().max(64), conv_id: ConvId, seq: Seq, ts: Ts });
// The server fills size/mime/sha256 from its own record (ZL-M3 decision 9). mime is still only a label:
// what renders inline is decided by inlineKind, never by this string.
export const WireAttachment = z.object({
  media_id: z.uuid(),
  name: z.string().max(255),
  size: z.number().int().positive().max(MAX_UPLOAD_BYTES),
  mime: z.string().max(255),
  sha256: Sha256Hex,
});
export type WireAttachment = z.infer<typeof WireAttachment>;
export const WireMessage = z.object({
  conv_id: ConvId,
  seq: Seq,
  server_msg_id: z.string().max(64),
  sender: z.string().max(64),
  sender_device: z.string().max(64).optional(),
  body: Body,
  ts: Ts,
  attachment: WireAttachment.nullish(),
});
export type WireMessage = z.infer<typeof WireMessage>;
// from_seq echoes the request, so an answer to the current cursor can be told from a stale one: only the
// former proves a missing seq is a hole in the server's Log. Optional because an older server omits it.
export const SyncResult = z.object({ conv_id: ConvId, from_seq: Seq.optional(), messages: z.array(WireMessage).max(SYNC_PAGE_SIZE).nullable() });
export const InboxResult = z.object({
  items: z.array(z.object({ conv_id: ConvId, last_seq: Seq, read_seq: Seq, unread: z.number().int() })).nullable(),
});
// conv_id names the conversation of a failed SYNC; ref only ever names a failed SEND.
export const ServerError = z.object({ code: z.string().max(64), ref: z.string().max(64).optional(), message: z.string().max(500).optional(), conv_id: ConvId.optional() });

// Each inbound frame type and the schema its payload must pass. The protocol adapter is typed from
// this map, so a payload is only ever translated as the shape its schema checked.
export const INBOUND = {
  [FrameType.HelloOK]: HelloOK,
  [FrameType.Ack]: Ack,
  [FrameType.Deliver]: WireMessage,
  [FrameType.SyncResult]: SyncResult,
  [FrameType.InboxResult]: InboxResult,
  [FrameType.Error]: ServerError,
} as const;
type InboundMap = typeof INBOUND;
export type InboundFrame = { [K in keyof InboundMap]: [type: K, payload: z.output<InboundMap[K]>] }[keyof InboundMap];

/** null: a frame type with no payload contract (PONG, unknown types); 'invalid': it failed its schema. */
export function parseInbound(type: number, payload: unknown): InboundFrame | null | 'invalid' {
  if (!Object.hasOwn(INBOUND, type)) return null;
  const parsed = INBOUND[type as keyof InboundMap].safeParse(payload);
  // The map pairs each type with its schema; this is the one place the compiler has to be told so.
  return parsed.success ? ([type, parsed.data] as InboundFrame) : 'invalid';
}
