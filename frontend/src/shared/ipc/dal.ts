import type { ConvMeta as DomainConvMeta, StoredAttachment as DomainStoredAttachment, StoredMessage as DomainStoredMessage, OutboxAttachment as DomainOutboxAttachment, OutboxEntry as DomainOutboxEntry } from '../chat-domain';
import { z } from 'zod';
import { defineChannel } from './contract';
import { chatConversations, chatMessages, chatLoadDraft, chatSaveDraft, chatSearch, chatImportLegacyDrafts, chatFinishLegacyDraftImport, chatLegacyDraftState } from './channels/chat';
import { ClientMsgId, ConvId, Sha256Hex } from './primitives';
import { CHAT_PAGE, MAX_CHAT_BODY, MAX_DAL_CONVS, MAX_DAL_OUTBOX, RECENT_REQUESTS } from '../limits';
import { MAX_UPLOAD_BYTES } from '../media';

const Count = z.number().int().nonnegative();

export const ConvMeta = z.object({ convId: ConvId, cursor: Count, lastSeq: Count, readSeq: Count }).strict() satisfies z.ZodType<ConvMeta>;
export type ConvMeta = DomainConvMeta;

export const StoredAttachment = z
  .object({ mediaId: z.uuid(), name: z.string().max(255), size: z.number().int().positive(), mime: z.string().max(255), sha256: Sha256Hex })
  .strict() satisfies z.ZodType<StoredAttachment>;
export type StoredAttachment = DomainStoredAttachment;

export const StoredMessage = z
  .object({
    convId: ConvId,
    seq: z.number().int().positive(),
    serverMsgId: z.string().max(64),
    sender: z.string().max(64),
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
    attachment: StoredAttachment.optional(),
    clientMsgId: ClientMsgId.optional(),
  })
  .strict() satisfies z.ZodType<StoredMessage>;
export type StoredMessage = DomainStoredMessage;

export const OutboxAttachment = z
  .object({
    path: z.string().min(1).max(4096),
    name: z.string().max(255),
    size: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
    mime: z.string().max(127),
    sha256: Sha256Hex.optional(),
    mediaId: z.uuid().optional(),
  })
  .strict() satisfies z.ZodType<OutboxAttachment>;
export type OutboxAttachment = DomainOutboxAttachment;

export const OutboxEntry = z
  .object({
    clientMsgId: ClientMsgId,
    convId: ConvId,
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
    state: z.enum(['uploading', 'pending', 'failed']),
    attachment: OutboxAttachment.optional(),
  })
  .strict() satisfies z.ZodType<OutboxEntry>;
export type OutboxEntry = DomainOutboxEntry;

export const ChatSnapshot = z
  .object({
    convs: z.array(ConvMeta).max(MAX_DAL_CONVS),
    outbox: z.array(OutboxEntry).max(MAX_DAL_OUTBOX),
    lastClientId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    recentRequests: z.array(z.tuple([z.uuid(), ClientMsgId])).max(RECENT_REQUESTS),
  })
  .strict();
export type ChatSnapshot = z.infer<typeof ChatSnapshot>;

export const dalLoad = defineChannel({
  name: 'dal:load',
  request: z.undefined(),
  response: ChatSnapshot,
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 5_000,
  log: [],
});

export const dalAppendPage = defineChannel({
  name: 'dal:appendPage',
  request: z.object({ convId: ConvId, messages: z.array(StoredMessage).min(1).max(CHAT_PAGE), meta: ConvMeta }).strict(),
  response: z.object({ stored: Count }).strict(),
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 5_000,
  log: [],
});

export const dalSaveState = defineChannel({
  name: 'dal:saveState',
  request: ChatSnapshot,
  response: z.object({ saved: z.literal(true) }).strict(),
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 5_000,
  log: [],
});

export const DAL_CHAT_CHANNELS = [dalLoad, dalAppendPage, dalSaveState] as const;
export const DAL_WINDOW_CHANNELS = [chatConversations, chatMessages, chatLoadDraft, chatSaveDraft, chatSearch, chatImportLegacyDrafts, chatFinishLegacyDraftImport, chatLegacyDraftState] as const;
export type DalChatChannel = (typeof DAL_CHAT_CHANNELS)[number];
export type DalWindowChannel = (typeof DAL_WINDOW_CHANNELS)[number];
