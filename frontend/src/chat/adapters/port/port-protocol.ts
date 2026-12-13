import { z } from 'zod';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import { MAX_CHAT_BODY, MAX_DAL_UNSENT, MAX_PREFETCH_REACTS } from '@shared/limits';
import { REACT_PART_NAMES } from '@shared/domain/chat-domain';
import { ChatName, ClientMsgId, ConvId } from '@shared/ipc/primitives';
import { ReactEventWire, ReactFilePick, ReactOpWire, ReactViewWire } from '@shared/ipc/channels/chat';

// main ↔ "DeskFlow Chat" utilityProcess. Both sides parse: the worker is a separate crash domain and
// main treats its output like any other untrusted input.

export const ChatIdentity = z
  .object({
    user: ChatName,
    device: ChatName,
    reactUploadDir: z.string().min(1).max(4096).optional(),
    /** `userData/reacts`: the downloaded react parts, shared by every identity on this machine. */
    reactPartsDir: z.string().min(1).max(4096).optional(),
    // Loopback addresses only; the client starts at a device-specific one and fails over along the list.
    servers: z.array(z.object({ host: z.enum(['127.0.0.1', '::1']), port: z.number().int().min(1).max(65_535) }).strict()).min(1).max(8),
  })
  .strict();
export type ChatIdentity = z.infer<typeof ChatIdentity>;

// Main ran the picker and stat'ed the file; the chat process hashes and uploads it. body may be empty.
export const AttachOp = z
  .object({
    op: z.literal('attach'),
    convId: ConvId,
    body: z.string().max(MAX_CHAT_BODY),
    // The Page minted it (v1/2); a retry of the call carries the same one.
    clientMsgId: ClientMsgId,
    ts: z.number().int().nonnegative(),
    file: z
      .object({
        path: z.string().min(1).max(4_096),
        name: z.string().min(1).max(255),
        size: z.number().int().positive().max(MAX_UPLOAD_BYTES),
        mime: z.string().min(1).max(127),
      })
      .strict(),
  })
  .strict();
export type AttachOp = z.infer<typeof AttachOp>;

export const ChatOp = z.discriminatedUnion('op', [
  // v1/2: the Page mints client_msg_id (ts is its value); a retry of the call carries the same one. `held`: drawn
  // before ENGINE_READY, so it is sent after the crash-recovered rows.
  z.object({
    op: z.literal('send'), convId: ConvId, body: z.string().min(1).max(MAX_CHAT_BODY), clientMsgId: ClientMsgId,
    ts: z.number().int().nonnegative(), held: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal('markRead'), convId: ConvId }).strict(),
  z.object({ op: z.literal('receipts'), convId: ConvId }).strict(),
  z.object({ op: z.literal('history'), convId: ConvId, older: z.boolean(), beforeSeq: z.number().int().positive().optional() }).strict(),
  // v1/4: one REACT batch of the Page's sender lane (≤ 12 taps of one chat, tap order, ids kept on a resend).
  z.object({ op: z.literal('reactBatch'), convId: ConvId, ops: z.array(ReactOpWire).min(1) }).strict(),
  ReactViewWire.extend({ op: z.literal('reactView') }).strict(),
  z.object({ op: z.literal('reactPull') }).strict(),
  z.object({ op: z.literal('markReactionPlayed'), convId: ConvId, seq: z.number().int().positive(), rev: z.number().int().positive() }).strict(),
  z.object({ op: z.literal('reactUpload'), pick: ReactFilePick }).strict(),
  z.object({ op: z.literal('reactUploads') }).strict(),
  z.object({ op: z.literal('reactDismiss'), uploadId: z.uuid() }).strict(),
  z.object({ op: z.literal('reactDelete'), reactKey: z.string().min(1).max(64) }).strict(),
  z.object({ op: z.literal('wantReactPart'), key: z.string().min(1).max(64), part: z.enum(REACT_PART_NAMES), missingFile: z.boolean().optional() }).strict(),
  z.object({ op: z.literal('prefetchReactParts'), keys: z.array(z.string().min(1).max(64)).max(MAX_PREFETCH_REACTS) }).strict(),
  z.object({ op: z.literal('discard'), clientMsgId: ClientMsgId }).strict(),
  z.object({ op: z.literal('retry'), clientMsgId: ClientMsgId }).strict(),
  AttachOp,
]);
export type ChatOp = z.infer<typeof ChatOp>;

export const ToChat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), identity: ChatIdentity }).strict(),
  z.object({ type: z.literal('stop') }).strict(),
  z.object({ type: z.literal('reconnectNow') }).strict(),
  // A DeskFlow window got focus: the app is back in front, so the engine asks getDifference (spec §6.3).
  z.object({ type: z.literal('front') }).strict(),
  z.object({ type: z.literal('request'), correlationId: z.uuid(), requestId: z.string().max(64), op: AttachOp }).strict(),
  // Arrives with a renderer's end of a channel main brokered; that page then calls the chat process directly.
  z.object({ type: z.literal('rendererPort'), portId: z.uuid(), windowId: z.number().int().nonnegative() }).strict(),
  // Arrives with this process's end of the channel main brokered to the DB process.
  z.object({ type: z.literal('dalPort'), portId: z.uuid() }).strict(),
  // Answers to a worker's tokenRequest. `code` is the auth service's failure; only session_ended ends the session.
  z.object({ type: z.literal('token'), id: z.number().int().positive(), token: z.string().min(1).max(4_096) }).strict(),
  z.object({ type: z.literal('tokenError'), id: z.number().int().positive(), code: z.enum(['session_ended', 'unavailable']) }).strict(),
]);
export type ToChat = z.infer<typeof ToChat>;

export const UnsentRef = z.object({ clientMsgId: ClientMsgId, convId: ConvId, status: z.enum(['pending', 'uploading', 'failed']) }).strict();
export const EngineReady = z.object({
  type: z.literal('engineReady'),
  /** max(DB's highest client_msg_id of this device, HELLO_OK.last_client_msg_id) (F3). */
  last: z.number().int().nonnegative(),
  serverOffset: z.number().int(),
  unsent: z.array(UnsentRef).max(MAX_DAL_UNSENT),
}).strict();
export const SendState = z.enum(['idle', 'sending', 'waiting_network', 'rate_limited', 'retrying']);
export const SendStateMsg = z.object({ type: z.literal('sendState'), convId: ConvId, pending: z.number().int().nonnegative(), sendState: SendState, retryAfterMs: z.number().int().nonnegative().optional() }).strict();

// storage_full (G10) and sync_failed (a final getDifference refusal) stop catch-up until the next session.
export const ConnState = z.enum(['offline', 'connecting', 'syncing', 'online', 'unavailable', 'storage_full', 'sync_failed']);

export const FromChat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({ type: z.literal('stopped') }).strict(),
  z
    .object({ type: z.literal('status'), state: ConnState, node: z.string().max(128).nullable(), pending: z.number().int().nonnegative(), mediaBase: z.string().max(2_048).nullable() })
    .strict(),
  z.object({ type: z.literal('changed'), convId: ConvId }).strict(),
  // ENGINE_READY (spec §6.3): the DB is locked and read; the Page arms its id clock with it.
  EngineReady,
  // Per chat: unsent rows and what the send queue is doing (R5's count; v1/6 shows the state).
  SendStateMsg,
  z.object({ type: z.literal('needDal') }).strict(),
  // The worker holds no credentials: it asks main for an access token whenever the client needs one.
  z.object({ type: z.literal('tokenRequest'), id: z.number().int().positive() }).strict(),
  // v1/4: what the Engine tells the Page's reaction lane; main passes it on to the windows.
  z.object({ type: z.literal('reactEvent'), event: ReactEventWire }).strict(),
  z.object({ type: z.literal('reactLibraryChanged') }).strict(),
  z.object({ type: z.literal('uploadProgress'), clientMsgId: ClientMsgId, done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict(),
  z
    .object({
      type: z.literal('reply'),
      requestId: z.string().max(64),
      ok: z.boolean(),
      data: z.unknown().optional(),
      code: z.enum(['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE', 'E_INTERNAL', 'E_MEDIA_UNAVAILABLE', 'E_ATTACHMENT_UNREADABLE']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('log'),
      level: z.enum(['debug', 'info', 'warn', 'error']),
      event: z.string().max(100),
      fields: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])),
    })
    .strict(),
]);
export type FromChat = z.infer<typeof FromChat>;
