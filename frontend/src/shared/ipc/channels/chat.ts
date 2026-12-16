import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { CHAT_PAGE, MAX_CHAT_BODY, MAX_DAL_UNSENT, MAX_LOG_ROWS, MAX_PREFETCH_REACTS, MAX_QUERY_CHARS, MAX_CHAT_SEARCH_HITS, MAX_REACT_APPLIED, MAX_REACT_ROWS, MAX_REACT_STILL_BYTES, MAX_REACT_VIEW_CHATS, MAX_REACT_VIEW_MSGS, MAX_TITLE_MEMBERS } from '@shared/limits';
import { MAX_REACT_BYTES, REACT_PART_NAMES, type ReactEvent } from '@shared/domain/chat-domain';
import { REACT_PART_VIEW_PATH } from '@shared/react-part-path';
import { ChatName, ClientMsgId, ConvId } from '../primitives';

export { CHAT_PAGE, MAX_CHAT_BODY };

export const ChatUser = ChatName;

// The backend server has no TLS and trusts the user named in HELLO, so it is only safe on this machine.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
export const ChatServer = z
  .string()
  .max(64)
  .refine((value) => {
    const match = /^(.+):(\d{1,5})$/.exec(value);
    if (!match) return false;
    const port = Number(match[2]);
    return LOOPBACK.has(match[1]!.toLowerCase()) && port >= 1 && port <= 65_535;
  }, 'must be localhost:<port>, 127.0.0.1:<port> or [::1]:<port>');

export const ChatState = z.enum(['off', 'offline', 'connecting', 'syncing', 'online', 'unavailable', 'storage_full', 'sync_failed', 'keystore_unavailable', 'key_lost', 'db_newer', 'db_failed', 'signedOut']);
export const ChatStatus = z
  .object({
    state: ChatState,
    node: z.string().max(128).nullable(),
    user: ChatUser.nullable(),
    device: z.string().max(128).nullable(),
    // Desktop only: the remote server's origin the app uses (the login form's Server field), null for this Mac's own.
    server: z.string().max(256).nullable().optional(),
    pending: z.number().int().nonnegative(),
    storageWarning: z.literal('draft_cleanup_incomplete').optional(),
    // v1/2: ENGINE_READY (the Page arms its client_msg_id clock with it) and each chat's send state.
    engine: z.object({
      readyId: z.number().int().positive(),
      last: z.number().int().nonnegative(),
      serverOffset: z.number().int(),
      unsent: z.array(z.object({ clientMsgId: ClientMsgId, convId: ConvId, status: z.enum(['pending', 'uploading', 'failed']) }).strict()).max(MAX_DAL_UNSENT),
    }).strict().nullable().optional(),
    sends: z.array(z.object({
      convId: ConvId, pending: z.number().int().nonnegative(),
      sendState: z.enum(['idle', 'sending', 'waiting_network', 'rate_limited', 'retrying']),
      retryAfterMs: z.number().int().nonnegative().optional(),
    }).strict()).max(MAX_DAL_UNSENT).optional(),
  })
  .strict();
export type ChatStatus = z.infer<typeof ChatStatus>;


export const Conversation = z
  .object({
    convId: ConvId,
    lastSeq: z.number().int().nonnegative(),
    readSeq: z.number().int().nonnegative(),
    unread: z.number().int().nonnegative(),
    // v12: the newest reaction by someone else on a message of mine (the list's reaction line and time).
    lastReact: z.object({ at: z.number().int().nonnegative(), by: z.string().min(1).max(64), emoji: z.string().min(1).max(64) }).strict().optional(),
    preview: z.string().max(80).nullable(),
    lastTs: z.number().nullable(),
  })
  .strict();
export type Conversation = z.infer<typeof Conversation>;

export const ChatAttachment = z
  .object({
    // null while the file is still uploading: the server has not named it yet.
    mediaId: z.uuid().nullable(),
    name: z.string().max(255),
    size: z.number().int().positive(),
    // From inlineKind over the server's mime: the page renders 'image'/'video' through media:// and offers
    // everything else as "Save as…".
    kind: z.enum(['image', 'video', 'file']),
  })
  .strict();
export type ChatAttachment = z.infer<typeof ChatAttachment>;

/** What a message's reacts show (multi-react): each member's taps per react; pending/failed are about my own taps. */
export const ChatMessageReacts = z
  .object({
    rows: z.array(z.object({ userId: z.string().max(64), reactKey: z.string().min(1).max(64), count: z.number().int().positive() }).strict()).max(MAX_REACT_ROWS),
    pending: z.boolean(),
    failed: z.boolean(),
    // The newest tap by another member not played yet (spec 5.6); only live changes carry it, never a history page.
    unplayed: z.object({ reactKey: z.string().min(1).max(64), rev: z.number().int().positive(), effect: z.literal('big').optional() }).strict().nullable().optional(),
  })
  .strict();
export type ChatMessageReacts = z.infer<typeof ChatMessageReacts>;

export const ChatMessage = z
  .object({
    convId: ConvId,
    seq: z.number().int().positive().nullable(),
    clientMsgId: ClientMsgId.nullable(),
    sender: z.string().max(64),
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
    mine: z.boolean(),
    state: z.enum(['sent', 'uploading', 'pending', 'failed']),
    // Absent while uploading: there is no mediaId to point at yet.
    attachment: ChatAttachment.nullable(),
    // Sent messages only, and only when someone reacted: the counts the database has from the server.
    reacts: ChatMessageReacts.optional(),
    // The revision of that set (`reaction_rev`), when above 0: the Page's +1 overlay goes once it is saved (D1).
    reactionRev: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ChatSearchHit = z
  .object({
    convId: ConvId,
    seq: z.number().int().positive(),
    sender: z.string().max(64),
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
  })
  .strict();
export type ChatSearchHit = z.infer<typeof ChatSearchHit>;


export const chatStatus = defineChannel({
  name: CHANNELS.chatStatus,
  request: z.undefined(),
  response: ChatStatus,
  errors: [],
  timeoutMs: 1_000,
  log: [],
});

/** What the account service said when it refused a login; `unavailable` (network, 5xx) is the only one worth retrying as is. */
export const LoginFailure = z.enum(['invalid_credentials', 'session_ended', 'device_revoked', 'rate_limited', 'bad_request', 'unavailable']);

export const chatLogin = defineChannel({
  name: CHANNELS.chatLogin,
  // The password is used for this one call and is neither stored nor logged (no field is in `log`).
  // server: the desktop's Server field as typed; a different one than the app uses is saved and the app restarts on it.
  request: z.object({ login: z.string().min(1).max(64), password: z.string().min(1).max(4_096), server: z.string().max(256).optional() }).strict(),
  response: z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), code: LoginFailure }).strict()]),
  errors: ['E_NOT_SAVED'],
  // The account call (10 s at most) and the store opening; a sign-in over an old session also drains its worker.
  timeoutMs: 20_000,
  log: [],
});

export const chatLogout = defineChannel({
  name: CHANNELS.chatLogout,
  request: z.undefined(),
  response: z.object({ notice: z.string().max(200).nullable() }).strict(),
  errors: ['E_NOT_SAVED'],
  // Draft cleanup plus both worker drains can take 6.5 seconds during an unresponsive sign-out, then the account call.
  timeoutMs: 20_000,
  log: [],
});

export const chatTryAgain = defineChannel({
  name: CHANNELS.chatTryAgain,
  request: z.undefined(),
  response: ChatStatus,
  errors: ['E_NOT_SAVED'],
  timeoutMs: 10_000,
  log: [],
});

/** How many people a search offers at once; the page says how many matched in all and asks for more letters. */
export const SEARCH_HITS = 5;
const ConvKind = z.enum(['direct', 'group']);

export const chatSearchUsers = defineChannel({
  name: CHANNELS.chatSearchUsers,
  request: z.object({ query: z.string().trim().min(2).max(64) }).strict(),
  response: z
    .object({ users: z.array(z.object({ id: ChatUser, displayName: z.string().max(128) }).strict()).max(SEARCH_HITS), total: z.number().int().nonnegative() })
    .strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 12_000,
  log: [],
});

export const chatCreateConversation = defineChannel({
  name: CHANNELS.chatCreateConversation,
  request: z.object({ kind: ConvKind, title: z.string().max(200).optional(), members: z.array(ChatUser).min(1).max(100) }).strict(),
  response: z.object({ convId: ConvId, kind: ConvKind, title: z.string().max(200).nullable(), created: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE', 'E_NOT_FOUND'],
  timeoutMs: 12_000,
  log: ['kind'],
});

export const ConversationTitle = z
  .object({
    convId: ConvId, kind: ConvKind, title: z.string().max(200).nullable(), peer: ChatUser.nullable(), memberCount: z.number().int().nonnegative(),
    // Everyone who has been in it, those who left too: the reactions dialog names them.
    members: z.array(z.object({ userId: z.string().min(1).max(64), name: z.string().max(255) }).strict()).max(MAX_TITLE_MEMBERS),
  })
  .strict();
export type ConversationTitle = z.infer<typeof ConversationTitle>;

export const chatConversationTitles = defineChannel({
  name: CHANNELS.chatConversationTitles,
  request: z.undefined(),
  response: z.object({ items: z.array(ConversationTitle).max(500) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 12_000,
  log: [],
});

/**
 * A saved Lottie part's JSON (react asset sync). `media:` bytes are not script-readable, so the page asks main, which reads
 * only `userData/reacts/<sha256>`: the request is the part's `r/<sha256>` path and nothing else.
 */
export const chatReactPartText = defineChannel({
  name: CHANNELS.chatReactPartText,
  request: z.object({ localPath: z.string().regex(/^r\/[0-9a-f]{64}$/) }).strict(),
  response: z.object({ text: z.string() }).strict(),
  errors: ['E_NOT_FOUND'],
  timeoutMs: 3_000,
  log: [],
});

/** Which of these accounts are online. The account service only answers for people who share a conversation with the caller. */
export const chatPresence = defineChannel({
  name: CHANNELS.chatPresence,
  request: z.object({ users: z.array(ChatUser).max(100) }).strict(),
  response: z.object({ online: z.array(ChatUser).max(100) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 12_000,
  log: [],
});

export const chatConversations = defineChannel({
  name: CHANNELS.chatConversations,
  request: z.undefined(),
  response: z.object({ items: z.array(Conversation).max(CHAT_PAGE) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

export const chatMessages = defineChannel({
  name: CHANNELS.chatMessages,
  request: z.object({ convId: ConvId, beforeSeq: z.number().int().positive().optional(), limit: z.number().int().min(1).max(CHAT_PAGE) }).strict(),
  response: z.object({ messages: z.array(ChatMessage).max(CHAT_PAGE + 100), hasMore: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

export const chatSend = defineChannel({
  name: CHANNELS.chatSend,
  // v1/2: the Page mints client_msg_id (Chat PC's scheme, from the server clock ENGINE_READY gave it); ts is its
  // value. A send it saw time out may still have gone through: the retry carries the same id, so the engine answers
  // with the row it has. `held`: drawn before ENGINE_READY, so it goes after the crash-recovered rows.
  request: z.object({
    convId: ConvId, body: z.string().trim().min(1).max(MAX_CHAT_BODY), clientMsgId: ClientMsgId.min(1),
    ts: z.number().int().nonnegative(), held: z.boolean().optional(),
  }).strict(),
  response: z.object({ clientMsgId: ClientMsgId }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

// The page never names a path: main opens the native picker, so a compromised page can only ever send a
// file the user just chose. queued: false (and no client id) means the picker was cancelled.
export const chatAttach = defineChannel({
  name: CHANNELS.chatAttach,
  // The Page mints the id before the picker opens (a cancelled pick leaves a gap, which is fine); a retry reuses it.
  request: z.object({ convId: ConvId, clientMsgId: ClientMsgId.min(1), ts: z.number().int().nonnegative(), caption: z.string().trim().max(MAX_CHAT_BODY).optional() }).strict(),
  response: z.object({ clientMsgId: ClientMsgId.nullable(), queued: z.boolean() }).strict(),
  errors: ['E_BUSY', 'E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE', 'E_ATTACHMENT_TOO_LARGE', 'E_ATTACHMENT_UNREADABLE', 'E_MEDIA_UNAVAILABLE'],
  // Covers the picker, which waits on the user.
  timeoutMs: 600_000,
  log: ['convId'],
});

export const chatSaveAttachment = defineChannel({
  name: CHANNELS.chatSaveAttachment,
  request: z.object({ mediaId: z.uuid() }).strict(),
  response: z.object({ saved: z.boolean() }).strict(),
  errors: ['E_BUSY', 'E_CHAT_UNAVAILABLE', 'E_MEDIA_UNAVAILABLE', 'E_NOT_FOUND'],
  // The save dialog, then up to 200 MiB from the server.
  timeoutMs: 600_000,
  log: [],
});

/** Removes a message that failed to send. A pending or sent one is refused: it may already be on the server. */
export const chatDiscard = defineChannel({
  name: CHANNELS.chatDiscard,
  request: z.object({ clientMsgId: ClientMsgId }).strict(),
  response: z.object({ discarded: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

/** Sends a failed message again; an attachment that never finished uploading starts its upload over. */
export const chatRetry = defineChannel({
  name: CHANNELS.chatRetry,
  request: z.object({ clientMsgId: ClientMsgId }).strict(),
  response: z.object({ retried: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

export const chatMarkRead = defineChannel({
  name: CHANNELS.chatMarkRead,
  request: z.object({ convId: ConvId }).strict(),
  response: z.object({ readSeq: z.number().int().nonnegative() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

/** How far each other member got, null until the server has said: the ticks under my last message (G12). */
export const chatReceipts = defineChannel({
  name: CHANNELS.chatReceipts,
  request: z.object({ convId: ConvId }).strict(),
  response: z.object({
    receipts: z.object({
      members: z.array(z.object({
        userId: z.string().min(1).max(128), deliveredId: z.number().int().nonnegative(), readId: z.number().int().nonnegative(), readAt: z.number().int().nonnegative().nullable(),
      }).strict()).max(1000),
    }).strict().nullable(),
  }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

/**
 * History paging (G7): opening a chat (`older` false) loads its newest 50 from the server when none are stored yet
 * (history_from NULL); scrolling to the top (`older`) loads the 50 before history_from, or before `beforeSeq` when lower.
 * The rows land in the local database; the page reads them from there. `more`: the server may hold older ones.
 */
export const chatHistory = defineChannel({
  name: CHANNELS.chatHistory,
  request: z.object({ convId: ConvId, older: z.boolean(), beforeSeq: z.number().int().positive().optional() }).strict(),
  response: z.object({ loaded: z.number().int().nonnegative(), more: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  // One HTTP page (10 s timeout) plus its save.
  timeoutMs: 15_000,
  log: ['convId'],
});

/**
 * One op of a REACT batch (protocol v11, the wire's names): the Page's sender lane keeps the id and the content for every
 * resend. `emoji` is the react_key: an add names it, a clear may (that emoji only) or may not (all of mine on the message).
 */
export const ReactOpWire = z
  .object({
    client_react_id: z.string().min(1).max(64),
    msg: z.number().int().positive(),
    op: z.enum(['add', 'clear']),
    emoji: z.string().min(1).max(64).optional(),
    effect: z.literal('big').optional(),
    // A clear's hint (protocol v11): the sender's count of its own taps on that emoji.
    amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine((o) => o.op === 'clear' || o.emoji !== undefined, 'an add names its react');

/**
 * The answer to one REACT batch (REACT_ACK_BATCH), as the chat process relays it. OK: the log seq of each decided op and the ops
 * the server rejected (no counts); RATE_LIMITED / RETRY decided nothing.
 */
const ReactAckWire = z.discriminatedUnion('status', [
  z.object({
    conv: ConvId, ids: z.array(z.string().min(1).max(64)), status: z.literal('OK'),
    seqs: z.array(z.object({ clientReactId: z.string().min(1).max(64), seq: z.number().int().positive() }).strict()),
    rejected: z.array(z.object({ client_react_id: z.string().min(1).max(64), code: z.string().min(1).max(64) }).strict()).optional(),
    // Observability: the core's clock after the commit. The wire carries it on every ACK, so the relay must accept it.
    server_ts: z.number().int().nonnegative().optional(),
    ack_enqueued_ms: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({ conv: ConvId, ids: z.array(z.string().min(1).max(64)), status: z.literal('RATE_LIMITED'), retry_after_ms: z.number().int().nonnegative().max(60_000) }).strict(),
  z.object({ conv: ConvId, ids: z.array(z.string().min(1).max(64)), status: z.literal('RETRY') }).strict(),
]);

/**
 * One REACT batch of one chat (every merged op of the chat, tap order, no item cap): the chat process relays it to the server
 * unchanged. `sent` says whether the socket took it; the answer (REACT_ACK_BATCH) comes back as a `chat:reactEvent`, never in this reply.
 */
export const chatReactBatch = defineChannel({
  name: CHANNELS.chatReactBatch,
  request: z.object({ convId: ConvId, ops: z.array(ReactOpWire).min(1) }).strict(),
  response: z.object({ sent: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

/**
 * The chats and messages the Page shows now (an open chat, a scroll): the receiver pulls the visible messages (stale ones
 * included) of the open chats at once, the active chat first. The reply only says the view was taken.
 */
export const ReactViewWire = z.object({
  active: ConvId.nullable(),
  open: z.array(ConvId).max(MAX_REACT_VIEW_CHATS),
  visible: z.record(z.string().regex(/^[1-9][0-9]{0,15}$/), z.array(z.number().int().positive()).max(MAX_REACT_VIEW_MSGS)).refine((v) => Object.keys(v).length <= MAX_REACT_VIEW_CHATS),
}).strict();
export const chatReactView = defineChannel({
  name: CHANNELS.chatReactView,
  request: ReactViewWire,
  response: z.object({ accepted: z.literal(true) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

/**
 * The priority pull of a reconnect or app start (the open chats' visible messages and stale ones, the active chat first). The reply
 * comes when the pull is done or failed: the sender lane waits for it before it resends. It gives up waiting after
 * REACT_PULL_TIMEOUT_MS on its own, so this channel's timeout only has to be longer.
 */
export const chatReactPull = defineChannel({
  name: CHANNELS.chatReactPull,
  request: z.undefined(),
  response: z.object({ pulled: z.literal(true) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 8_000,
  log: [],
});

/** What the chat process tells the Page's reaction lane (see ReactEvent in the domain). */
export const ReactEventWire = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ack'), ack: ReactAckWire,
  }).strict(),
  z.object({ type: z.literal('caughtUp') }).strict(),
  z.object({ type: z.literal('messageAcked'), clientMsgId: ClientMsgId.min(1), serverId: z.number().int().positive() }).strict(),
  // R4: a log page's folded states, sent before the store has written them (the Page draws them under the rev rule: rev = the seq of the last row folded).
  z.object({
    type: z.literal('reactsPulled'), conv: ConvId,
    msgs: z.array(z.object({
      msg: z.number().int().positive(), rev: z.number().int().positive(),
      rows: z.array(z.object({ userId: z.string().max(64), reactKey: z.string().min(1).max(64), count: z.number().int().positive() }).strict()).max(MAX_REACT_ROWS),
      ownOps: z.array(z.object({ id: z.string().min(1).max(64), seq: z.number().int().positive() }).strict()).max(MAX_LOG_ROWS).optional(),
    }).strict()).max(MAX_LOG_ROWS),
  }).strict(),
  z.object({
    type: z.literal('reactsApplied'),
    applied: z.array(z.object({
      conv: ConvId, serverId: z.number().int().positive(), rev: z.number().int().positive(),
      added: z.array(z.string().min(1).max(64)).max(MAX_REACT_ROWS), effect: z.literal('big').optional(), cleared: z.literal(true).optional(),
      signalAt: z.number().int().nonnegative().optional(),
    }).strict()).max(MAX_REACT_APPLIED),
  }).strict(),
]) satisfies z.ZodType<ReactEvent>;

/** The pill of my message was seen and its unplayed tap played through `rev` (spec 5.6): it never plays again. */
export const chatMarkReactionPlayed = defineChannel({
  name: CHANNELS.chatMarkReactionPlayed,
  request: z.object({ convId: ConvId, seq: z.number().int().positive(), rev: z.number().int().positive() }).strict(),
  response: z.object({ played: z.boolean() }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

const ReactKey = z.string().min(1).max(64);
const ReactUploadId = z.uuid();
const ReactBytes = (max: number) => z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= max);
export const ReactFilePick = z.object({
  name: z.string().trim().min(1).max(64),
  size: z.number().int().nonnegative(),
  bytes: ReactBytes(MAX_REACT_BYTES),
  still: ReactBytes(MAX_REACT_STILL_BYTES).optional(),
  replacesKey: ReactKey.optional(),
}).strict().refine(({ size, bytes }) => bytes.byteLength === (size > MAX_REACT_BYTES ? 0 : size));

const ReactUploadView = z.object({
  uploadId: ReactUploadId,
  name: z.string().min(1).max(64),
  status: z.enum(['uploading', 'processing', 'rejected']),
  error: z.string().max(64).nullable(),
}).strict();
const ReactView = z.object({
  id: ReactKey, key: ReactKey, name: z.string().max(64), ownerId: ReactKey.nullable(),
  rev: z.number().int().positive(), deleted: z.boolean(), stillMediaId: z.uuid().nullable(),
  parts: z.partialRecord(z.enum(REACT_PART_NAMES), z.string().regex(REACT_PART_VIEW_PATH)).optional(),
}).strict();

const reactLibraryErrors = ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'] as const;

export const chatReactUpload = defineChannel({
  name: CHANNELS.chatReactUpload,
  request: ReactFilePick,
  response: z.object({ uploadId: ReactUploadId }).strict(),
  errors: reactLibraryErrors,
  timeoutMs: 10_000,
  log: [],
});

export const chatReactUploads = defineChannel({
  name: CHANNELS.chatReactUploads,
  request: z.undefined(),
  response: z.object({ catalogue: z.array(ReactView), uploads: z.array(ReactUploadView) }).strict(),
  errors: reactLibraryErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatReactDismiss = defineChannel({
  name: CHANNELS.chatReactDismiss,
  request: z.object({ uploadId: ReactUploadId }).strict(),
  response: z.object({ accepted: z.literal(true) }).strict(),
  errors: reactLibraryErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatReactDelete = defineChannel({
  name: CHANNELS.chatReactDelete,
  request: z.object({ reactKey: ReactKey }).strict(),
  response: z.object({ accepted: z.literal(true) }).strict(),
  errors: reactLibraryErrors,
  timeoutMs: 12_000,
  log: [],
});

/**
 * The page wants one part of a react (a pill with no still, a clip that is not on the device): the chat process downloads that
 * part and puts it first in line. Fire and forget: the reply only says the ask was taken; the saved part arrives as a catalogue
 * change (`chat:reactLibraryChanged` / the view's reacts), never in this reply. `missingFile`: the page could not read the part's
 * saved file; the chat process checks it and, when it is gone, clears the path and downloads the part again.
 */
export const chatWantReactPart = defineChannel({
  name: CHANNELS.chatWantReactPart,
  request: z.object({ key: ReactKey, part: z.enum(REACT_PART_NAMES), missingFile: z.boolean().optional() }).strict(),
  response: z.object({ accepted: z.literal(true) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

/**
 * The page opened the picker's full panel: the chat process queues these reacts' parts (stills, then hover clips, then each
 * react's tap pair) at low priority, in this order, behind anything the page wants now. Fire and forget, like `chatWantReactPart`.
 */
export const chatPrefetchReactParts = defineChannel({
  name: CHANNELS.chatPrefetchReactParts,
  request: z.object({ keys: z.array(ReactKey).max(MAX_PREFETCH_REACTS) }).strict(),
  response: z.object({ accepted: z.literal(true) }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: [],
});

// false means that process is not running yet; main remembers the window and hands it a port when one starts.
export const chatOpenPort = defineChannel({
  name: CHANNELS.chatOpenPort,
  request: z.undefined(),
  response: z.object({ chat: z.boolean(), dal: z.boolean() }).strict(),
  errors: [],
  timeoutMs: 1_000,
  log: [],
});

export const chatResetData = defineChannel({
  name: CHANNELS.chatResetData,
  request: z.undefined(),
  response: ChatStatus,
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_NOT_SAVED'],
  timeoutMs: 10_000,
  log: [],
});

const DraftRow = z.object({ convId: ConvId, text: z.string().max(MAX_CHAT_BODY) }).strict();
const storageErrors = ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'] as const;

export const chatLoadDraft = defineChannel({
  name: CHANNELS.chatLoadDraft,
  request: z.object({ convId: ConvId }).strict(),
  response: z.object({ text: z.string().max(MAX_CHAT_BODY) }).strict(),
  errors: storageErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatSaveDraft = defineChannel({
  name: CHANNELS.chatSaveDraft,
  request: DraftRow,
  response: z.object({ saved: z.literal(true) }).strict(),
  errors: storageErrors,
  timeoutMs: 3_000,
  log: [],
});

/** The last chat list the account service gave, kept in the local database for when it cannot be reached. */
export const chatKeptTitles = defineChannel({
  name: CHANNELS.chatKeptTitles,
  request: z.undefined(),
  response: z.object({ items: z.array(ConversationTitle).max(500) }).strict(),
  errors: storageErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatKeepTitles = defineChannel({
  name: CHANNELS.chatKeepTitles,
  request: z.object({ items: z.array(ConversationTitle).max(500) }).strict(),
  response: z.object({ saved: z.literal(true) }).strict(),
  errors: storageErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatSearch = defineChannel({
  name: CHANNELS.chatSearch,
  request: z.object({ query: z.string().max(MAX_QUERY_CHARS) }).strict(),
  response: z.object({ hits: z.array(ChatSearchHit).max(MAX_CHAT_SEARCH_HITS) }).strict(),
  errors: storageErrors,
  timeoutMs: 5_000,
  log: [],
});
