import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { CHAT_PAGE, MAX_CHAT_BODY, MAX_QUERY_CHARS, MAX_CHAT_SEARCH_HITS } from '../../limits';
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

export const ChatState = z.enum(['off', 'offline', 'connecting', 'syncing', 'online', 'unavailable', 'keystore_unavailable', 'key_lost', 'db_newer', 'db_failed', 'migrating', 'migration_failed']);
export const ChatStatus = z
  .object({
    state: ChatState,
    node: z.string().max(128).nullable(),
    user: ChatUser.nullable(),
    server: z.string().max(64).nullable(),
    pending: z.number().int().nonnegative(),
    storageWarning: z.literal('draft_cleanup_incomplete').optional(),
    migration: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().nullable(),
  })
  .strict();
export type ChatStatus = z.infer<typeof ChatStatus>;


export const Conversation = z
  .object({
    convId: ConvId,
    lastSeq: z.number().int().nonnegative(),
    readSeq: z.number().int().nonnegative(),
    unread: z.number().int().nonnegative(),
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

export const chatConfigure = defineChannel({
  name: CHANNELS.chatConfigure,
  request: z.object({ user: ChatUser, server: ChatServer }).strict().nullable(),
  response: ChatStatus,
  errors: ['E_NOT_SAVED'],
  // Draft cleanup plus both worker drains can take 6.5 seconds during an unresponsive sign-out.
  timeoutMs: 10_000,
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
  // The page picks a request key once per draft: a send it saw time out may still have gone through, and
  // pressing Enter again must reuse the key so the chat process answers with the id it already minted.
  // client_msg_id itself is minted there, from the server clock (Zalo PC's scheme).
  request: z.object({ convId: ConvId, body: z.string().trim().min(1).max(MAX_CHAT_BODY), requestKey: z.uuid() }).strict(),
  response: z.object({ clientMsgId: ClientMsgId }).strict(),
  errors: ['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE'],
  timeoutMs: 3_000,
  log: ['convId'],
});

// The page never names a path: main opens the native picker, so a compromised page can only ever send a
// file the user just chose. queued: false (and no client id) means the picker was cancelled.
export const chatAttach = defineChannel({
  name: CHANNELS.chatAttach,
  request: z.object({ convId: ConvId, requestKey: z.uuid(), caption: z.string().trim().max(MAX_CHAT_BODY).optional() }).strict(),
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

export const chatSearch = defineChannel({
  name: CHANNELS.chatSearch,
  request: z.object({ query: z.string().max(MAX_QUERY_CHARS) }).strict(),
  response: z.object({ hits: z.array(ChatSearchHit).max(MAX_CHAT_SEARCH_HITS) }).strict(),
  errors: storageErrors,
  timeoutMs: 5_000,
  log: [],
});

export const chatImportLegacyDrafts = defineChannel({
  name: CHANNELS.chatImportLegacyDrafts,
  request: z.object({ rows: z.array(DraftRow).min(1).max(50) }).strict(),
  response: z.object({ accepted: z.array(ConvId).max(50) }).strict(),
  errors: storageErrors,
  timeoutMs: 5_000,
  log: [],
});

export const chatFinishLegacyDraftImport = defineChannel({
  name: CHANNELS.chatFinishLegacyDraftImport,
  request: z.undefined(),
  response: z.object({ complete: z.literal(true) }).strict(),
  errors: storageErrors,
  timeoutMs: 5_000,
  log: [],
});

export const chatLegacyDraftState = defineChannel({
  name: CHANNELS.chatLegacyDraftState,
  request: z.undefined(),
  response: z.object({ complete: z.boolean() }).strict(),
  errors: storageErrors,
  timeoutMs: 3_000,
  log: [],
});

export const chatLegacyDraftStatus = defineChannel({
  name: CHANNELS.chatLegacyDraftStatus,
  request: z.undefined(),
  response: z.object({ identity: z.string().max(129).nullable(), allowed: z.boolean() }).strict(),
  errors: [],
  timeoutMs: 1_000,
  log: [],
});
