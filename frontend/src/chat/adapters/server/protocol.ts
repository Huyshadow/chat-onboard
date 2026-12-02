import { z } from 'zod';
import { BATCH_MAX, MAX_CHAT_BODY } from '@shared/limits';
import { ConvId, Sha256Hex } from '@shared/ipc/primitives';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import { FrameType } from './frame';

// Payload shapes from SRC/backend internal/proto/messages.go. Parsed loosely (extra keys allowed):
// a newer server may add fields, and v in HELLO is what signals an incompatible change.
// v2 because the server answers a v1 socket with the codes of old clients: `session_revoked` and `token_expired` both
// arrive as `forbidden`, so a v1 client could neither sign out when its session ended nor swap an expired token.
// v2 adds recall messages, DELIVERED and RECEIPT frames; this client reads an unknown frame type as nothing.
// v4 (MR-1) adds the multi-react frames and event_seq / reaction fields on messages. It brings v3's sealed
// (end-to-end encrypted) messages too, which this client cannot open: messageFromWire shows a placeholder.
// v5 (v1/1, spec §6.1): per-user pts. HELLO carries the client's pts, HELLO_OK the server clock and this device's
// highest accepted client_msg_id (F3), ACK the sender's pts; pushes are MSG_BATCH, a stalled socket gets SYNC_NEEDED,
// and catch-up is GET /difference over HTTP (difference-api.ts). Since v5 it never sends DELIVER,
// SYNC_RESULT or INBOX_RESULT, so this client has no schema for them (an unknown frame type reads as nothing).
// v6 replaces SEND/ACK with conversation-scoped SEND_BATCH/ACK_BATCH.
// v7 (v1/3): receipts. READ is {conv_id, up_to} and is answered with READ_ACK {conv_id, up_to, pts, pts_count}; DELIVERED
// is {items: [{conv_id, up_to}]} for every chat in one frame; RECEIPT is {conv_id, user, delivered_id, read_id, read_at};
// my own READ reaches my other devices as a `read` update in my log.
// v8 (v1/4): REACT (30) carries a chat's taps and REACT_ACK_BATCH (31) answers them; the state comes as `react` updates
// that carry the message's FULL reaction set and its rev. The seven MR-1 frames (16-22) are reserved: the server answers
// them with bad_request. Messages and ACK items carry no event_seq any more.
// v9 (v1/5): REACTS (23) and REACTS_RESULT (24) are reserved (the catalogue is HTTP only, GET /reacts). REACT_READ (32) carries
// {items: [{conv_id, server_id, rev}]} (≤ 50) and is answered by READ_ACK with a `react` field (one item per item with its pts);
// my READ of reactions reaches my other devices as a `react_read` update in my log.
// v10 (react SIGNAL + pull): reactions leave the pts log. REACT is {conv, ops: [{client_react_id, msg, op, emoji?, effect?}]}, one
// batch per chat with no item cap, answered by REACT_ACK_BATCH {conv, ids, status, msgs: [{msg, rev, counts, mine}], rejected?}.
// Every other device gets REACT_SIGNAL (33) {conv, msgs: [{msg, rev, by, effect?}]} and pulls the counts by rev (POST /reacts/pull).
// REACT_READ (32), the `react` / `react_read` update kinds and READ_ACK's `react` field are gone.
export const PROTOCOL_VERSION = 10;

const Seq = z.number().int().nonnegative();
// Refusing a frame drops the connection, and SYNC would replay the same message on every reconnect, so
// out-of-range values are read as harmless ones instead. A ts outside the safe range reads as unknown (0).
const Ts = z.number().transform((ts) => (Number.isSafeInteger(ts) && ts >= 0 ? ts : 0));
// The server caps a body at MAX_CHAT_BODY bytes, which is never fewer UTF-16 units; only a broken peer sends more.
const Body = z.string().transform((body) => (body.length > MAX_CHAT_BODY ? body.slice(0, MAX_CHAT_BODY) : body));

// server_ts (v5) is always sent; last_client_msg_id only once the device has sent something (F3).
export const HelloOK = z.object({
  node: z.string().max(128), media: z.string().max(256).optional(), server_ts: Ts, last_client_msg_id: z.string().max(64).optional(),
});
// v6: SEND/ACK (5/6) are reserved; the server answers SEND_BATCH with ACK_BATCH only.
// pts/pts_count: the sender's own update. Absent only when the log rows were already pruned.
export const AckItem = z.object({
  client_msg_id: z.string().min(1).max(64),
  status: z.enum(['ok', 'dup', 'rejected']),
  code: z.string().min(1).max(64).optional(),
  server_msg_id: z.string().min(1).max(64).optional(),
  server_id: Seq.optional(),
  ts: Ts.optional(),
  pts: Seq.optional(),
  pts_count: Seq.optional(),
});
export type AckItem = z.infer<typeof AckItem>;

// Go omits zero-value fields. In particular a deduplicated message can outlive its update-log pts.
export const AckBatch = z.object({
  conv_id: ConvId,
  status: z.enum(['rate_limited', 'retry']).optional(),
  retry_after_ms: Seq.optional(),
  items: z.array(AckItem).min(1).max(BATCH_MAX).optional(),
}).refine(({ status, items }) => status === undefined ? items !== undefined : items === undefined, {
  message: 'expected either item verdicts or a batch-wide status',
});
export type AckBatch = z.infer<typeof AckBatch>;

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
  server_id: Seq,
  server_msg_id: z.string().max(64),
  sender: z.string().max(64),
  sender_device: z.string().max(64).optional(),
  // v6 (spec §6.2, Ruling R12): the sender's id for the message; with sender and sender_device it keys the row, so my
  // own row is matched and turned sent. Older stored messages can lack it.
  client_msg_id: z.string().min(1).max(64).optional(),
  body: Body,
  ts: Ts,
  attachment: WireAttachment.nullish(),
  // v3: an end-to-end encrypted message carries its ciphertext here (base64) and an empty body.
  sealed: z.string().max(1 << 16).optional(),
  // v4: every member's counts per react, and (v8) the revision of that set: F8's history rows and message updates.
  reactions: z.array(z.object({
    user_id: z.string().min(1).max(64), react_key: z.string().min(1).max(64), count: z.string().regex(/^[1-9]\d{0,9}$/),
  })).max(5000).optional(),
  reaction_revision: z.string().regex(/^\d{1,19}$/).optional(),
  // v2 recall: a recall row names its target; a recalled original has lost its body and attachment.
  kind: z.string().max(32).optional(),
  ref_seq: Seq.optional(),
  recalled: z.boolean().optional(),
});
export type WireMessage = z.infer<typeof WireMessage>;
// One member's cursors (ZL-M4): pushed live as RECEIPT, and as state on a getDifference page (F2a).
// read_at (v7): the server time (Unix ms) read_id last moved; 0 when never.
export const Receipt = z.object({ conv_id: ConvId, user: z.string().max(128), delivered_id: Seq, read_id: Seq, read_at: Ts });
// READ_ACK (v7): where my READ landed in my own log. pts 0 / pts_count 0: nothing moved, so no update was written.
export const ReadAck = z.object({ conv_id: Seq, up_to: Seq, pts: Seq, pts_count: Seq });
export type ReadAck = z.infer<typeof ReadAck>;
// ref only ever names a failed SEND.
export const ServerError = z.object({
  code: z.string().max(64), ref: z.string().max(64).optional(), message: z.string().max(500).optional(), conv_id: ConvId.optional(),
  expect: Seq.optional(), retry_after_ms: z.number().int().nonnegative().max(60_000).optional(),
});

// v5 (v1/1): the update log. SRC/backend internal/contract/proto/messages.go Update, ConvInfo, DifferenceResult,
// TooFar, ConvHead, HistoryResult, MsgBatchMsg, SyncNeededMsg. pts is the END of the range the write took, pts_count
// its length: an update covers (pts − pts_count, pts].
export const DIFFERENCE_PAGE_MAX = 1000;
export const HISTORY_PAGE_MAX = 50;
const Pts = z.number().int().nonnegative();
export const WireConvInfo = z.object({
  conv_id: ConvId, kind: z.string().max(32), title: z.string().max(1024).nullable(), members: z.array(z.string().max(128)).max(1000).nullable(),
});
export const WireUpdate = z.object({
  pts: Pts.min(1), pts_count: Pts.min(1), kind: z.string().max(32), conv_id: ConvId, server_id: Seq.optional(),
  message: WireMessage.optional(), conv: WireConvInfo.optional(),
  // kind read (v7): my read_id in the chat now, and when it moved.
  read: z.object({ up_to: Seq, read_at: Ts }).optional(),
}).refine((u) => u.pts_count <= u.pts, { message: 'pts_count past pts' });
export type WireUpdate = z.infer<typeof WireUpdate>;
// A MSG_BATCH is bounded by MAX_FRAME (the CS splits a batch that would pass it), not by a count.
export const MsgBatch = z.object({ updates: z.array(WireUpdate).max(20_000) });
export const SyncNeeded = z.object({ pts: Pts });
// last_ts: the last message's time (Unix ms, 0 when empty); an older server leaves it out.
export const WireConvHead = z.object({ conv_id: ConvId, last_server_id: Seq, read_id: Seq, last_ts: Ts.optional() });
export const DifferenceResult = z.object({
  // The server never sends null, but Go's encoder would for a nil slice: read it as empty.
  updates: z.array(WireUpdate).max(DIFFERENCE_PAGE_MAX).nullable(),
  pts: Pts,
  more: z.boolean(),
  too_far: z.object({ pts: Pts, convs: z.array(WireConvHead).max(100_000).nullable() }).optional(),
  receipts: z.array(Receipt).max(100_000).nullish(),
});
export const HistoryResult = z.object({
  conv_id: ConvId, messages: z.array(WireMessage).max(HISTORY_PAGE_MAX).nullable(), receipts: z.array(Receipt).max(1000).nullish(),
});

// REACT_ACK_BATCH (v10): the answer to one REACT batch, wire names as the server sends them. `ids` are the batch's
// client_react_ids. OK: `msgs` has one state per message (rev, the count of every emoji, my emojis) and `rejected` lists the
// ops that cannot apply (final, never resent). RATE_LIMITED (with retry_after_ms) and RETRY decided nothing: resend the same batch.
// Counts of 0 and a null `mine` are read as empty: Go's encoder writes nil for an empty slice.
const ReactMsgState = z.object({
  msg: Seq.min(1),
  rev: Seq,
  counts: z.record(z.string().min(1).max(64), z.number().int().positive()).nullable().transform((c) => c ?? {}),
  mine: z.array(z.string().min(1).max(64)).nullable().transform((m) => m ?? []),
  // My taps per emoji; left out when empty (and by an older server).
  mine_counts: z.record(z.string().min(1).max(64), z.number().int().positive()).optional(),
});
export const ReactAckBatch = z.discriminatedUnion('status', [
  z.object({
    conv: ConvId, ids: z.array(z.string().min(1).max(64)).nullable().transform((i) => i ?? []), status: z.literal('OK'),
    msgs: z.array(ReactMsgState).nullable().transform((m) => m ?? []),
    // Additive optional (observability): the core's clock, Unix ms, after the commit. Objects are not strict: older and newer peers both parse.
    server_ts: z.number().int().nonnegative().optional(),
    rejected: z.array(z.object({ client_react_id: z.string().min(1).max(64), code: z.string().min(1).max(64) })).nullable().optional()
      .transform((r) => r ?? undefined),
  }),
  z.object({
    conv: ConvId, ids: z.array(z.string().min(1).max(64)).nullable().transform((i) => i ?? []), status: z.literal('RATE_LIMITED'),
    retry_after_ms: z.number().int().nonnegative().max(60_000),
  }),
  z.object({ conv: ConvId, ids: z.array(z.string().min(1).max(64)).nullable().transform((i) => i ?? []), status: z.literal('RETRY') }),
]);
export type ReactAckBatch = z.infer<typeof ReactAckBatch>;

// REACT_SIGNAL (v10, S to C push, not stored): no counts, only "these messages changed": the receiver pulls them by rev.
// `effect` is `big` for a long press; anything else a newer server sends reads as a click.
export const ReactSignal = z.object({
  type: z.literal('REACT_SIGNAL'),
  conv: ConvId,
  msgs: z.array(z.object({
    msg: Seq.min(1), rev: Seq.min(1), by: z.string().max(128), effect: z.literal('big').optional().catch(undefined),
    // Additive optional (observability): the core's clock, Unix ms, after that rev committed.
    commit_ms: z.number().int().nonnegative().optional().catch(undefined),
  })).max(20_000),
});
export type ReactSignal = z.infer<typeof ReactSignal>;

// Catalogue paths are relative to the asset root; one that names a scheme ("https:", "data:") would make the
// client fetch from elsewhere, so it is refused here as the server's CHECK refuses it there.
const AssetPath = z.string().max(1024).regex(/^(?![a-z]+:)/);
export const ReactsResult = z.object({
  reacts: z.array(z.object({
    react_id: z.string().min(1).max(64), react_key: z.string().max(64), renderer: z.string().max(32),
    static_path: AssetPath, animation_path: AssetPath.optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })).max(1000).nullable(),
});

// Each inbound frame type and the schema its payload must pass. The protocol adapter is typed from
// this map, so a payload is only ever translated as the shape its schema checked.
export const INBOUND = {
  [FrameType.HelloOK]: HelloOK,
  [FrameType.AckBatch]: AckBatch,
  [FrameType.ReadAck]: ReadAck,
  [FrameType.Error]: ServerError,
  [FrameType.Receipt]: Receipt,
  [FrameType.ReactAckBatch]: ReactAckBatch,
  [FrameType.ReactSignal]: ReactSignal,
  [FrameType.ReactsResult]: ReactsResult,
  [FrameType.MsgBatch]: MsgBatch,
  [FrameType.SyncNeeded]: SyncNeeded,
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
