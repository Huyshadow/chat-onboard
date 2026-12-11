import { REACT_PART_NAMES } from '../domain/chat-domain';
import type { ReceiptRow as DomainReceiptRow, ConversationRecord as DomainConversationRecord, ConvMeta as DomainConvMeta, MemberRecord as DomainMemberRecord, MessageReacts as DomainMessageReacts, ReactCount as DomainReactCount, ReactRecord as DomainReactRecord, ReactUploadRecord as DomainReactUploadRecord, AppliedReact as DomainAppliedReact, StoredAttachment as DomainStoredAttachment, StoredMessage as DomainStoredMessage, PersistedOutboxAttachment, PersistedUnsentRow, WriteOp as DomainWriteOp } from '../domain/chat-domain';
import { z } from 'zod';
import { chatConversations, chatMessages, chatKeepTitles, chatKeptTitles, chatLoadDraft, chatSaveDraft, chatSearch } from './channels/chat';
import { defineChannel } from './contract';
import { ClientMsgId, ConvId, Sha256Hex } from './primitives';
import { CHAT_PAGE, MAX_CHAT_BODY, MAX_DAL_CONVS, MAX_DAL_UNSENT, MAX_DAL_MEMBERS, MAX_DAL_RECEIPTS, MAX_DAL_REACTS, MAX_LOG_ROWS, MAX_REACT_ROWS } from '../limits';
import { MAX_UPLOAD_BYTES } from '../media';

const Count = z.number().int().nonnegative();

export const ConvMeta = z.object({ convId: ConvId, cursor: Count, lastSeq: Count, readSeq: Count }).strict() satisfies z.ZodType<ConvMeta>;
export type ConvMeta = DomainConvMeta;

export const StoredAttachment = z
  .object({ mediaId: z.uuid(), name: z.string().max(255), size: z.number().int().positive(), mime: z.string().max(255), sha256: Sha256Hex })
  .strict() satisfies z.ZodType<StoredAttachment>;
export type StoredAttachment = DomainStoredAttachment;

const ReactCountRow = z
  .object({ userId: z.string().max(64), reactKey: z.string().min(1).max(64), count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) })
  .strict() satisfies z.ZodType<DomainReactCount>;

export const StoredMessage = z
  .object({
    convId: ConvId,
    serverId: z.number().int().positive(),
    serverMsgId: z.string().max(64),
    sender: z.string().max(64),
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
    attachment: StoredAttachment.optional(),
    clientMsgId: ClientMsgId.optional(),
    senderDeviceId: z.string().max(64).optional(),
    recalled: z.boolean().optional(),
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
  .strict() satisfies z.ZodType<PersistedOutboxAttachment>;
export type OutboxAttachment = PersistedOutboxAttachment;

export const UnsentStatus = z.enum(['uploading', 'pending', 'failed']);

/** v1 ERD: one of my rows with no server_id yet, as the DAL carries it (the attachment by path). */
export const UnsentRow = z
  .object({
    clientMsgId: ClientMsgId.min(1),
    convId: ConvId,
    body: z.string().max(MAX_CHAT_BODY),
    ts: z.number(),
    status: UnsentStatus,
    attempts: z.number().int().min(0).max(1000),
    attachment: OutboxAttachment.optional(),
  })
  .strict() satisfies z.ZodType<PersistedUnsentRow>;
export type UnsentRow = PersistedUnsentRow;


/** The view state the engine saves (conv_state's view columns). Unsent rows go through `dal:writeBatch` (schema v8). */
export const ChatSnapshot = z
  .object({
    convs: z.array(ConvMeta).max(MAX_DAL_CONVS),
  })
  .strict();
export type ChatSnapshot = z.infer<typeof ChatSnapshot>;

export const dalLoad = defineChannel({
  name: 'dal:load',
  request: z.undefined(),
  response: ChatSnapshot,
  errors: ['E_DB_UNAVAILABLE', 'E_FENCED'],
  timeoutMs: 5_000,
  log: [],
});

export const dalAppendPage = defineChannel({
  name: 'dal:appendPage',
  request: z.object({ convId: ConvId, messages: z.array(StoredMessage).min(1).max(CHAT_PAGE), meta: ConvMeta }).strict(),
  response: z.object({ stored: Count }).strict(),
  errors: ['E_DB_UNAVAILABLE', 'E_FENCED'],
  timeoutMs: 5_000,
  log: [],
});

export const dalSaveState = defineChannel({
  name: 'dal:saveState',
  request: ChatSnapshot,
  response: z.object({ saved: z.literal(true) }).strict(),
  errors: ['E_DB_UNAVAILABLE', 'E_FENCED'],
  timeoutMs: 5_000,
  log: [],
});

const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const FrameId = z.string().min(1).max(64);
const MessageAt = z.object({ convId: ConvId, seq: z.number().int().positive() }).strict();


export const ConversationRecord = z
  .object({
    convId: ConvId,
    kind: z.enum(['direct', 'group']),
    title: z.string().max(255).nullable(),
    peerUser: z.string().max(64).nullable(),
    peerName: z.string().max(255).nullable(),
    memberCount: Count,
    updatedAt: z.number(),
  })
  .strict() satisfies z.ZodType<ConversationRecord>;
export type ConversationRecord = DomainConversationRecord;

const ReactPart = z
  .object({ mediaId: FrameId, sha256: Sha256Hex, bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), localPath: z.string().min(1).max(1024).optional() })
  .strict();
const ReactPartName = z.enum(REACT_PART_NAMES);
export const ReactRecord = z
  .object({
    reactKey: z.string().min(1).max(64),
    reactId: FrameId,
    name: z.string().max(64),
    ownerId: z.string().min(1).max(64).nullable(),
    rev: Revision,
    deleted: z.boolean(),
    renderer: z.string().max(32),
    staticPath: z.string().max(1024).nullable(),
    animationPath: z.string().max(1024).nullable(),
    sha256: Sha256Hex,
    parts: z.partialRecord(ReactPartName, ReactPart),
  })
  .strict() satisfies z.ZodType<ReactRecord>;
export type ReactRecord = DomainReactRecord;

const UserId = z.string().min(1).max(64);
/** Messages of one chat in one write or read: a log page of 500 rows touches at most that many messages; the Page names at most 200 in view. */
const MAX_SYNC_PULL_MSGS = 5_000;

export const MessageReacts = z
  .object({ rows: z.array(ReactCountRow).max(MAX_REACT_ROWS), reactionRev: Revision, playedRev: Revision.optional() })
  .strict() satisfies z.ZodType<DomainMessageReacts>;

export const MemberRecord = z.object({ userId: UserId, name: z.string().max(255) }).strict() satisfies z.ZodType<DomainMemberRecord>;

const dalChannel = <const Name extends `dal:${string}`, Req extends z.ZodType, Res extends z.ZodType>(name: Name, request: Req, response: Res) =>
  defineChannel({ name, request, response, errors: ['E_DB_UNAVAILABLE', 'E_FENCED'], timeoutMs: 5_000, log: [] });

export const dalMessageReacts = dalChannel('dal:messageReacts', MessageAt, MessageReacts.nullable());
export const dalMarkReactionPlayed = dalChannel('dal:markReactionPlayed',
  z.object({ convId: ConvId, seq: z.number().int().positive(), rev: Revision }).strict(), z.object({ saved: z.literal(true) }).strict());
const AppliedReactWire = z
  .object({ conv: ConvId, serverId: z.number().int().positive(), rev: Revision, added: z.array(z.string().min(1).max(64)).max(MAX_REACT_ROWS), mismatch: z.number().int().positive().optional(), cleared: z.literal(true).optional() })
  .strict() satisfies z.ZodType<DomainAppliedReact>;
/**
 * One page of the react log (a chat's rows after its cursor): the rows of GET /reacts/log. `key` may be "": a clear-all that removed
 * nothing is one row with no react (amount 0). The store's checkLogRow refuses "" on any other row; refusing it here refused the whole
 * page, and the chat's cursor never got past it.
 */
const LogRowWire = z
  .object({
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), msg: z.number().int().positive(), user: UserId, key: z.string().max(64),
    clientReactId: z.string().min(1).max(64).optional(),
    op: z.enum(['add', 'clear']), amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), at: z.string().max(64),
  })
  .strict();
/** One rule for a log page: each message folds its rows (seq <= its reaction_rev skipped), and the rows, the chat's cursor (`react_last_seq`, never lower) and `last_react_sync_at` are ONE transaction. */
export const dalApplyReactLog = dalChannel('dal:applyReactLog',
  z.object({
    convId: ConvId, rows: z.array(LogRowWire).max(MAX_LOG_ROWS), lastSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    syncedAt: z.number().finite().optional(), play: z.boolean().optional(),
  }).strict(),
  z.object({ applied: z.array(AppliedReactWire).max(MAX_SYNC_PULL_MSGS) }).strict());
export const dalReactLastSeq = dalChannel('dal:reactLastSeq', z.object({ convId: ConvId }).strict(), z.object({ seq: Revision }).strict());
export const dalMarkReactResync = dalChannel('dal:markReactResync',
  z.object({ convId: ConvId, logStartSeq: Revision }).strict(), z.object({ saved: z.literal(true) }).strict());
/** The stored rows and seq of messages, to fold a page in memory before it is written (the early draw). */
export const dalReactStates = dalChannel('dal:reactStates',
  z.object({ convId: ConvId, serverIds: z.array(z.number().int().positive()).max(MAX_SYNC_PULL_MSGS) }).strict(),
  z.array(z.object({
    msg: z.number().int().positive(), rev: Revision, mine: z.boolean(),
    rows: z.array(z.object({ userId: z.string().max(64), reactKey: z.string().min(1).max(64), count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), reactedAt: z.number().finite().nullable() }).strict()).max(MAX_REACT_ROWS),
  }).strict()).max(MAX_SYNC_PULL_MSGS));
export const dalMarkReactStale = dalChannel('dal:markReactStale',
  z.object({ convId: ConvId, serverIds: z.array(z.number().int().positive()).max(MAX_SYNC_PULL_MSGS) }).strict(),
  z.object({ saved: z.literal(true) }).strict());
export const dalStaleReacts = dalChannel('dal:staleReacts', z.object({ convId: ConvId }).strict(),
  z.array(z.object({ serverId: z.number().int().positive(), rev: Revision }).strict()).max(MAX_SYNC_PULL_MSGS));
export const dalDueReactChats = dalChannel('dal:dueReactChats',
  z.object({ now: z.number().finite(), limit: z.number().int().min(1).max(MAX_DAL_CONVS) }).strict(),
  z.array(z.object({ conv: ConvId, lastReactSyncAt: z.number().finite().nullable() }).strict()).max(MAX_DAL_CONVS));
export const dalKnownRevs = dalChannel('dal:knownRevs',
  z.object({ convId: ConvId, serverIds: z.array(z.number().int().positive()).max(MAX_SYNC_PULL_MSGS) }).strict(),
  z.array(z.object({ msg: z.number().int().positive(), rev: Revision }).strict()).max(MAX_SYNC_PULL_MSGS));
export const dalUpsertMembers = dalChannel('dal:upsertMembers',
  z.object({ convId: ConvId, rows: z.array(MemberRecord).max(MAX_DAL_MEMBERS) }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalMembers = dalChannel('dal:members', z.object({ convId: ConvId }).strict(), z.array(MemberRecord).max(MAX_DAL_MEMBERS));
export const dalUpsertConversations = dalChannel('dal:upsertConversations', z.array(ConversationRecord).max(MAX_DAL_CONVS), z.object({ saved: z.literal(true) }).strict());
export const dalConversations = dalChannel('dal:conversations', z.undefined(), z.array(ConversationRecord).max(MAX_DAL_CONVS));
export const dalUpsertReacts = dalChannel('dal:upsertReacts',
  z.object({ rows: z.array(ReactRecord).max(MAX_DAL_REACTS), catalogueRev: Revision.optional() }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalReacts = dalChannel('dal:reacts', z.undefined(), z.array(ReactRecord).max(MAX_DAL_REACTS));
// v1/5 catalogue (spec §6.5): "My reacts" through the owner index, the catalogue cursor, a downloaded still.
export const dalMyReacts = dalChannel('dal:myReacts', z.object({ ownerId: UserId }).strict(), z.array(ReactRecord).max(MAX_DAL_REACTS));
export const dalReactsRev = dalChannel('dal:reactsRev', z.undefined(), z.object({ rev: Revision }).strict());
const ReactUploadRecord = z
  .object({
    uploadId: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    filePath: z.string().max(4096).nullable(),
    sha256: Sha256Hex,
    replacesKey: z.string().min(1).max(64).nullable(),
    status: z.enum(['uploading', 'processing', 'rejected']),
    error: z.string().max(64).nullable(),
    createdAt: z.number().finite(),
  })
  .strict() satisfies z.ZodType<DomainReactUploadRecord>;
export const dalReactUploads = dalChannel('dal:reactUploads', z.undefined(), z.array(ReactUploadRecord));
export const dalSaveReactUpload = dalChannel('dal:saveReactUpload', ReactUploadRecord, z.object({ saved: z.literal(true) }).strict());
export const dalDeleteReactUpload = dalChannel('dal:deleteReactUpload', z.object({ uploadId: z.string().min(1).max(64) }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalFinishReactUpload = dalChannel('dal:finishReactUpload',
  z.object({ uploadId: z.string().min(1).max(64), react: ReactRecord }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalSetReactStill = dalChannel('dal:setReactStill',
  z.object({ reactKey: z.string().min(1).max(64), rev: Revision, staticPath: z.string().min(1).max(1024) }).strict(), z.object({ saved: z.boolean() }).strict());
export const dalSetReactPart = dalChannel('dal:setReactPart',
  z.object({ reactKey: z.string().min(1).max(64), rev: Revision, part: ReactPartName, localPath: z.string().min(1).max(1024) }).strict(), z.object({ saved: z.boolean() }).strict());

// v1 ERD: account_store, conv_state.synced_id and conv_receipts. A getDifference page holds up to 1000 updates (spec F5).
const MAX_SYNC_MESSAGES = 1000;
const Pts = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ServerId = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const ReceiptRow = z
  .object({ convId: ConvId, userId: UserId, deliveredId: ServerId, readId: ServerId, readAt: z.number().finite().nullable() })
  .strict() satisfies z.ZodType<DomainReceiptRow>;

export const WriteOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('saveUnsent'), row: UnsentRow }).strict(),
  z.object({ op: z.literal('setStatus'), clientMsgId: ClientMsgId.min(1), status: UnsentStatus }).strict(),
  z.object({ op: z.literal('setAttempts'), clientMsgId: ClientMsgId.min(1), attempts: z.number().int().min(0).max(1000) }).strict(),
  z.object({ op: z.literal('markSent'), message: StoredMessage }).strict(),
  z.object({ op: z.literal('deleteUnsent'), clientMsgId: ClientMsgId.min(1) }).strict(),
  z.object({ op: z.literal('receipts'), rows: z.array(ReceiptRow).max(MAX_DAL_RECEIPTS) }).strict(),
]) satisfies z.ZodType<DomainWriteOp<PersistedOutboxAttachment>>;
export type WriteOp = DomainWriteOp<PersistedOutboxAttachment>;

export const dalApplyUpdates = dalChannel('dal:applyUpdates',
  z.object({
    messages: z.array(StoredMessage).max(MAX_SYNC_MESSAGES), syncedIds: z.array(z.tuple([ConvId, ServerId])).max(MAX_DAL_CONVS), pts: Pts, snapshot: z.boolean().optional(),
    readIds: z.array(z.tuple([ConvId, ServerId])).max(MAX_DAL_CONVS).optional(),
    recalls: z.array(z.object({ convId: ConvId, serverId: ServerId }).strict()).max(MAX_SYNC_MESSAGES).optional(),
    // too_far (D2): the snapshot's conversation heads, with `snapshot`.
    heads: z.array(z.object({ convId: ConvId, lastServerId: ServerId, readId: ServerId, lastTs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).strict()).max(MAX_DAL_CONVS).optional(),
  }).strict(),
  z.object({ saved: z.literal(true) }).strict());
// History paging (G7): 50 per page from the server; history_from null = none loaded yet, 0 = nothing older is left.
export const dalHistoryFrom = dalChannel('dal:historyFrom', z.object({ convId: ConvId }).strict(), z.object({ historyFrom: ServerId.nullable() }).strict());
export const dalSaveHistory = dalChannel('dal:saveHistory',
  z.object({ convId: ConvId, messages: z.array(StoredMessage).max(CHAT_PAGE), historyFrom: ServerId }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalSyncState = dalChannel('dal:syncState', z.undefined(),
  z.object({ pts: Pts, serverOffset: z.number().int(), syncedIds: z.array(z.tuple([ConvId, ServerId])).max(MAX_DAL_CONVS) }).strict());
export const dalSaveServerOffset = dalChannel('dal:saveServerOffset', z.object({ offsetMs: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER) }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalSaveReceipts = dalChannel('dal:saveReceipts', z.array(ReceiptRow).max(MAX_DAL_RECEIPTS), z.object({ saved: z.literal(true) }).strict());
export const dalReceipts = dalChannel('dal:receipts', z.undefined(), z.array(ReceiptRow).max(MAX_DAL_RECEIPTS));
export const dalClearCache = dalChannel('dal:clearCache', z.undefined(), z.object({ saved: z.literal(true) }).strict());
// Schema v8: my unsent rows live in `messages` (spec §6.2). One writeBatch is one transaction.
export const dalWriteBatch = dalChannel('dal:writeBatch', z.array(WriteOp).max(MAX_DAL_UNSENT), z.object({ saved: z.literal(true) }).strict());
export const dalClaimWriter = dalChannel('dal:claimWriter', z.undefined(), z.object({ epoch: Revision }).strict());
export const dalLoadUnsent = dalChannel('dal:loadUnsent', z.undefined(), z.array(UnsentRow).max(MAX_DAL_UNSENT));
// No device: the device the database was opened for.
export const dalMaxClientMsgId = dalChannel('dal:maxClientMsgId', z.object({ device: z.string().max(64).optional() }).strict(), z.object({ clientMsgId: z.string().max(64) }).strict());

export const DAL_CHAT_CHANNELS = [
  dalLoad, dalAppendPage, dalSaveState,
  dalApplyUpdates, dalSyncState, dalSaveServerOffset, dalSaveReceipts, dalReceipts, dalClearCache, dalHistoryFrom, dalSaveHistory,
  dalClaimWriter, dalWriteBatch, dalLoadUnsent, dalMaxClientMsgId,
  dalMessageReacts, dalMarkReactionPlayed, dalApplyReactLog, dalReactLastSeq, dalMarkReactResync, dalReactStates, dalMarkReactStale, dalStaleReacts, dalDueReactChats, dalKnownRevs, dalUpsertMembers, dalMembers, dalUpsertConversations, dalConversations, dalUpsertReacts, dalReacts,
  dalMyReacts, dalReactsRev, dalSetReactStill, dalSetReactPart, dalReactUploads, dalSaveReactUpload, dalDeleteReactUpload, dalFinishReactUpload,
] as const;
export type DalChatChannel = (typeof DAL_CHAT_CHANNELS)[number];
export const DAL_WINDOW_CHANNELS = [chatConversations, chatMessages, chatLoadDraft, chatSaveDraft, chatKeptTitles, chatKeepTitles, chatSearch] as const;
export type DalWindowChannel = (typeof DAL_WINDOW_CHANNELS)[number];
