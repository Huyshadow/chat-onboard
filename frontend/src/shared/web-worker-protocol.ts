import { z } from 'zod/mini';
import { REACT_PART_NAMES, type ReactEvent, type ReactOpWire, type ReactPartName } from './domain/chat-domain';
import type { ChatViewAction, ChatViewMessage, ChatViewReact, ChatViewReactUpload, ChatViewReceipts, ChatViewSnapshot, ChatViewState, ReactLast } from './domain/chat-view';
import { CHAT_NAME_PATTERN, CHAT_PAGE, MAX_CHAT_BODY, MAX_DAL_UNSENT, MAX_LOG_ROWS, MAX_PREFETCH_REACTS, MAX_REACT_APPLIED, MAX_REACT_ROWS, MAX_REACT_VIEW_CHATS, MAX_REACT_VIEW_MSGS, MAX_TITLE_MEMBERS } from './limits';
import { WebChatSnapshot, WebMessage, WebReactLast, WebReacts, WebReceipts } from './web-chat';

/** Typed messages between the page and the chat Worker. `src/shared` may not import `src/chat`, so both sides meet here. */

const Id = z.number().check(z.int(), z.minimum(1));
const Text = (max: number) => z.string().check(z.minLength(1), z.maxLength(max));
// A Page-minted client_msg_id: decimal milliseconds (v1/2).
const Digits = z.string().check(z.regex(/^\d{1,20}$/));
const Ts = z.number().check(z.int(), z.minimum(0));
const Rev = z.number().check(z.int(), z.minimum(0));
const ReactOpMsg = z.object({
  client_react_id: Text(64), msg: Id, op: z.enum(['add', 'clear']), emoji: z.optional(Text(64)), effect: z.optional(z.literal('big')), amount: z.optional(Rev),
}).check(z.refine((o) => o.op === 'clear' || o.emoji !== undefined, 'an add names its react'));
// The answer to a REACT batch as the Worker's engine relays it (the same shapes as the desktop's).
const ReactAckMsg = z.discriminatedUnion('status', [
  z.object({
    conv: Id, ids: z.array(Text(64)), status: z.literal('OK'),
    seqs: z.array(z.object({ clientReactId: Text(64), seq: Id })),
    rejected: z.optional(z.array(z.object({ client_react_id: Text(64), code: Text(64) }))),
    server_ts: z.optional(Ts),
    ack_enqueued_ms: z.optional(Ts),
  }),
  z.object({ conv: Id, ids: z.array(Text(64)), status: z.literal('RATE_LIMITED'), retry_after_ms: Rev }),
  z.object({ conv: Id, ids: z.array(Text(64)), status: z.literal('RETRY') }),
]);
// A pulled message's rows as the chat view draws them (R4: the page draws them before the store has them); the same shape as the desktop's.
const ReactPulledMsg = z.object({
  msg: Id, rev: Id,
  ownOps: z.optional(z.array(z.object({ id: Text(64), seq: Id })).check(z.maxLength(MAX_LOG_ROWS))),
  rows: z.array(z.object({ userId: z.string().check(z.maxLength(64)), reactKey: Text(64), count: Id })).check(z.maxLength(MAX_REACT_ROWS)),
});
// What the Worker's engine tells the page's reaction lane (see ReactEvent in the domain); the same shapes as the desktop's.
const ReactEventMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('reactsPulled'), conv: Id, msgs: z.array(ReactPulledMsg).check(z.maxLength(MAX_LOG_ROWS)) }),
  z.object({ type: z.literal('ack'), ack: ReactAckMsg }),
  z.object({ type: z.literal('caughtUp') }),
  z.object({ type: z.literal('messageAcked'), clientMsgId: Text(64), serverId: Id }),
  z.object({
    type: z.literal('reactsApplied'),
    applied: z.array(z.object({ conv: Id, serverId: Id, rev: Id, added: z.array(Text(64)), effect: z.optional(z.literal('big')), cleared: z.optional(z.literal(true)), signalAt: z.optional(Ts) })).check(z.maxLength(MAX_REACT_APPLIED)),
  }),
]);

/** A chat list row as the account service names it; the page keeps the last answer in the chat runtime's store. */
export interface ConversationTitleRow { convId: number; kind: 'direct' | 'group'; title: string | null; peer: string | null; memberCount: number; members: { userId: string; name: string }[] }
const TitleRow = z.object({
  convId: Id, kind: z.enum(['direct', 'group']), title: z.nullable(z.string().check(z.maxLength(200))),
  peer: z.nullable(z.string().check(z.maxLength(200))), memberCount: z.number().check(z.int(), z.minimum(0)),
  members: z.array(z.object({ userId: z.string().check(z.minLength(1), z.maxLength(64)), name: z.string().check(z.maxLength(255)) })).check(z.maxLength(MAX_TITLE_MEMBERS)),
});

const WorkerAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('configure'), user: z.string().check(z.regex(CHAT_NAME_PATTERN)) }),
  z.object({ type: z.literal('send'), convId: Id, body: Text(MAX_CHAT_BODY), clientMsgId: Digits, ts: Ts, held: z.optional(z.boolean()) }),
  z.object({
    type: z.literal('sendFile'), convId: Id, body: z.string().check(z.maxLength(MAX_CHAT_BODY)), clientMsgId: Digits, ts: Ts,
    // Size limits are the Worker's to refuse with a code; a file that fails here would get no reply at all.
    file: z.custom<File>((v) => v instanceof Blob && 'name' in v && typeof v.name === 'string' && v.name.length <= 255 && Number.isSafeInteger(v.size)),
  }),
  z.object({ type: z.literal('retry'), clientMsgId: Text(64) }),
  z.object({ type: z.literal('discard'), clientMsgId: Text(64) }),
  z.object({ type: z.literal('reactBatch'), convId: Id, ops: z.array(ReactOpMsg).check(z.minLength(1)) }),
  z.object({
    type: z.literal('reactView'), active: z.nullable(Id), open: z.array(Id).check(z.maxLength(MAX_REACT_VIEW_CHATS)),
    visible: z.record(z.string().check(z.regex(/^[1-9][0-9]{0,15}$/)), z.array(Id).check(z.maxLength(MAX_REACT_VIEW_MSGS))),
  }),
  z.object({ type: z.literal('reactPull') }),
  z.object({ type: z.literal('markReactionPlayed'), convId: Id, seq: Id, rev: Id }),
  // v1/5 custom reacts: the size and type are the Worker's to check (and refuse with a reason row), like sendFile.
  z.object({
    type: z.literal('reactUpload'), name: Text(64), replacesKey: z.optional(Text(64)),
    file: z.custom<File>((v) => v instanceof Blob && 'name' in v && typeof v.name === 'string' && v.name.length <= 255 && Number.isSafeInteger(v.size)),
    still: z.optional(z.custom<File>((v) => v instanceof Blob && Number.isSafeInteger(v.size))),
  }),
  z.object({ type: z.literal('reactDismiss'), uploadId: Text(64) }),
  z.object({ type: z.literal('reactDelete'), reactKey: Text(64) }),
  z.object({ type: z.literal('signOut') }),
]);

export type ToWorker =
  // `observe`: the page was opened with ?observe=1 (the test harness); the Worker then writes its reaction events to its log.
  | { type: 'attach'; user: string; observe?: { runId?: string; url?: string } }
  | { type: 'action'; id: number; action: ChatViewAction; convId?: number }
  | { type: 'useHere' }
  | { type: 'signOut'; clearLocal: boolean }
  // The account service's latest chat list, kept for when it cannot be reached (offline chat list).
  | { type: 'titles'; items: ConversationTitleRow[] }
  // The page shows this conversation: the Worker keeps posting its receipts.
  | { type: 'receipts'; convId: number }
  // The person sees this conversation (shown, tab visible): the Worker marks it read up to what it has.
  | { type: 'read'; convId: number }
  // The page wants one part of a react (a pill's still, a clip): the Worker's catalogue downloads it first in line. No reply.
  | { type: 'wantReactPart'; key: string; part: ReactPartName; missingFile?: boolean }
  // The page opened the picker's full panel: the Worker's catalogue queues these reacts' parts at low priority. No reply.
  | { type: 'prefetchReactParts'; keys: string[] }
  // The tab became visible: the Worker's engine asks getDifference.
  | { type: 'front' }
  // "Load older" (G7): the page before `beforeSeq` from the store, and from the server once the store runs out.
  | { type: 'older'; id: number; convId: number; beforeSeq: number };

export const ToWorker = z.discriminatedUnion('type', [
  z.object({ type: z.literal('attach'), user: z.string().check(z.regex(CHAT_NAME_PATTERN)), observe: z.optional(z.object({ runId: z.optional(Text(64)), url: z.optional(Text(256)) })) }),
  z.object({ type: z.literal('action'), id: z.number().check(z.int(), z.minimum(0)), action: WorkerAction, convId: z.optional(Id) }),
  z.object({ type: z.literal('useHere') }),
  z.object({ type: z.literal('signOut'), clearLocal: z.boolean() }),
  z.object({ type: z.literal('titles'), items: z.array(TitleRow).check(z.maxLength(500)) }),
  z.object({ type: z.literal('receipts'), convId: Id }),
  z.object({ type: z.literal('read'), convId: Id }),
  z.object({ type: z.literal('wantReactPart'), key: Text(64), part: z.enum(REACT_PART_NAMES), missingFile: z.optional(z.boolean()) }),
  z.object({ type: z.literal('prefetchReactParts'), keys: z.array(Text(64)).check(z.maxLength(MAX_PREFETCH_REACTS)) }),
  // The tab became visible: getDifference (spec §6.3 "app back to front").
  z.object({ type: z.literal('front') }),
  z.object({ type: z.literal('older'), id: z.number().check(z.int(), z.minimum(0)), convId: Id, beforeSeq: Id }),
]);
const toWorkerConforms: z.ZodMiniType<ToWorker> = ToWorker;
void toWorkerConforms;

/** `signedOut`: the account service ended the session (revoked, expired or disabled); the page shows the login with that reason. */
export type WorkerStatus = ChatViewState | 'elsewhere' | 'error' | 'signedOut';

/**
 * `snapshot` replaces the page's messages for every conversation in `byConv`; `snapshot.messages` is the same set
 * flattened. The attach snapshot covers every conversation, a later one only the conversation that overflowed a delta.
 * Keys of `byConv` are conversation ids as JSON object keys.
 * A snapshot with an empty `byConv` carries only the header fields (state, device) and leaves the page's messages alone.
 */
export type FromWorker =
  | { type: 'snapshot'; snapshot: ChatViewSnapshot; byConv: Record<string, ChatViewMessage[]> }
  | { type: 'delta'; upsert: ChatViewMessage[]; remove: string[]; conversations?: number[] }
  | { type: 'status'; state: WorkerStatus; node?: string | null; message?: string }
  | { type: 'reply'; id: number; ok: boolean; error?: string }
  /** Chunks of an attachment's upload the media service has so far, out of `total`; one post per chunk. */
  | { type: 'progress'; clientMsgId: string; done: number; total: number }
  // v1/4: what the Worker's engine tells the page's reaction lane (ACK of a REACT batch, a saved set, caught up, my message ACKed).
  | { type: 'reactEvent'; event: ReactEvent }
  // The chat list rows kept from the account service's last answer, sent once the store is open.
  | { type: 'titles'; items: ConversationTitleRow[] }
  // The stored react catalogue, sent once the store is open and again whenever it changes (GET /reacts, a lookup, a downloaded part).
  | { type: 'reacts'; items: ChatViewReact[] }
  // v1/5: my custom react uploads (newest first), whenever one is added, moves on, is rejected or becomes ready.
  | { type: 'reactUploads'; items: ChatViewReactUpload[] }
  // The shown conversation's receipts changed (or were first known).
  | { type: 'receipts'; convId: number; receipts: ChatViewReceipts | null }
  // Unread counts changed (a message came, or a device read up to it); the whole map, only conversations above zero.
  | { type: 'unread'; counts: Record<string, number>; reactLast?: Record<string, ReactLast> }
  // The answer to `older` (a failure is a `reply` with ok false): rows below what the page shows, oldest first, and
  // whether the server may still hold older ones.
  | { type: 'older'; id: number; convId: number; messages: ChatViewMessage[]; more: boolean }
  // ENGINE_READY (v1/2, spec §6.3): the page arms its client_msg_id clock with it and sends what it held.
  | { type: 'engineReady'; last: number; serverOffset: number; unsent: { clientMsgId: string; convId: number; status: 'pending' | 'uploading' | 'failed' }[] }
  // A chat's unsent count and send-queue state (R5's count; v1/6 shows the state).
  | { type: 'sendState'; convId: number; pending: number; sendState: 'idle' | 'sending' | 'waiting_network' | 'rate_limited' | 'retrying'; retryAfterMs?: number };

export const FromWorker = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), snapshot: WebChatSnapshot, byConv: z.record(z.string(), z.array(WebMessage)) }),
  z.object({ type: z.literal('delta'), upsert: z.array(WebMessage), remove: z.array(z.string()), conversations: z.optional(z.array(Id)) }),
  z.object({
    type: z.literal('status'),
    state: z.enum(['off', 'offline', 'connecting', 'syncing', 'online', 'elsewhere', 'error', 'signedOut']),
    node: z.optional(z.nullable(z.string())),
    message: z.optional(z.string()),
  }),
  z.object({ type: z.literal('reply'), id: z.number().check(z.int(), z.minimum(0)), ok: z.boolean(), error: z.optional(z.string()) }),
  z.object({ type: z.literal('progress'), clientMsgId: Text(64), done: z.number().check(z.int(), z.minimum(0)), total: z.number().check(z.int(), z.minimum(0)) }),
  z.object({ type: z.literal('reactEvent'), event: ReactEventMsg }),
  z.object({ type: z.literal('titles'), items: z.array(TitleRow).check(z.maxLength(500)) }),
  z.object({ type: z.literal('reacts'), items: WebReacts }),
  z.object({
    type: z.literal('reactUploads'),
    items: z.array(z.object({
      uploadId: Text(64), name: Text(64), status: z.enum(['uploading', 'processing', 'rejected']), error: z.nullable(z.string().check(z.maxLength(64))),
    })),
  }),
  z.object({ type: z.literal('receipts'), convId: Id, receipts: z.nullable(WebReceipts) }),
  z.object({ type: z.literal('unread'), counts: z.record(z.string(), z.number().check(z.int(), z.minimum(1))), reactLast: z.optional(z.record(z.string(), WebReactLast)) }),
  z.object({ type: z.literal('older'), id: z.number().check(z.int(), z.minimum(0)), convId: Id, messages: z.array(WebMessage).check(z.maxLength(CHAT_PAGE)), more: z.boolean() }),
  z.object({
    type: z.literal('engineReady'), last: Ts, serverOffset: z.number().check(z.int()),
    unsent: z.array(z.object({ clientMsgId: Digits, convId: Id, status: z.enum(['pending', 'uploading', 'failed']) })).check(z.maxLength(MAX_DAL_UNSENT)),
  }),
  z.object({
    type: z.literal('sendState'), convId: Id, pending: z.number().check(z.int(), z.minimum(0)),
    sendState: z.enum(['idle', 'sending', 'waiting_network', 'rate_limited', 'retrying']),
    retryAfterMs: z.optional(z.number().check(z.int(), z.minimum(0))),
  }),
]);
const fromWorkerConforms: z.ZodMiniType<FromWorker> = FromWorker;
const reactOpConforms: z.ZodMiniType<ReactOpWire> = ReactOpMsg;
void reactOpConforms;
void fromWorkerConforms;
