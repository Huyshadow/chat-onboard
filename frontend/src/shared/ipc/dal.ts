import type { ConversationRecord as DomainConversationRecord, ConvMeta as DomainConvMeta, MessageFrame as DomainMessageFrame, MemberRecord as DomainMemberRecord, MessageReacts as DomainMessageReacts, ReactRecord as DomainReactRecord, StoredAttachment as DomainStoredAttachment, StoredMessage as DomainStoredMessage, PersistedOutboxAttachment, PersistedOutboxEntry } from '../domain/chat-domain';
import { z } from 'zod';
import { chatConversations, chatMessages, chatKeepTitles, chatKeptTitles, chatLoadDraft, chatSaveDraft, chatSearch } from './channels/chat';
import { defineChannel } from './contract';
import { ClientMsgId, ConvId, Sha256Hex } from './primitives';
import { CHAT_PAGE, MAX_CHAT_BODY, MAX_DAL_CONVS, MAX_DAL_OUTBOX, MAX_DAL_MEMBERS, MAX_DAL_REACTS, MAX_REACT_ROWS, RECENT_REQUESTS } from '../limits';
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
  .strict() satisfies z.ZodType<PersistedOutboxAttachment>;
export type OutboxAttachment = PersistedOutboxAttachment;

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
export type OutboxEntry = PersistedOutboxEntry;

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

const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const FrameId = z.string().min(1).max(64);
const MessageAt = z.object({ convId: ConvId, seq: z.number().int().positive() }).strict();

export const MessageFrame = z.object({ frameId: FrameId.nullable(), frameRev: Revision }).strict() satisfies z.ZodType<MessageFrame>;
export type MessageFrame = DomainMessageFrame;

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

export const ReactRecord = z
  .object({
    reactId: FrameId,
    reactKey: z.string().max(64),
    renderer: z.string().max(32),
    staticPath: z.string().max(1024),
    animationPath: z.string().max(1024).nullable(),
    sha256: Sha256Hex,
  })
  .strict() satisfies z.ZodType<ReactRecord>;
export type ReactRecord = DomainReactRecord;

const UserId = z.string().min(1).max(64);
const ReactKey = z.string().min(1).max(64);
const TapCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const MessageReacts = z
  .object({
    rows: z.array(z.object({ userId: UserId, reactKey: ReactKey, count: TapCount, rev: Revision }).strict()).max(MAX_REACT_ROWS),
    reactionRev: Revision,
    baseRev: Revision,
  })
  .strict() satisfies z.ZodType<DomainMessageReacts>;

const ReactChangeWire = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('set'), seq: z.number().int().positive(), userId: UserId, reactKey: ReactKey, count: TapCount, rev: Revision }).strict(),
  z.object({ kind: z.literal('clear'), seq: z.number().int().positive(), userId: UserId, rev: Revision }).strict(),
]);
const ReactSnapshotWire = z
  .object({ seq: z.number().int().positive(), rev: Revision, rows: z.array(z.object({ userId: UserId, reactKey: ReactKey, count: TapCount }).strict()).max(MAX_REACT_ROWS) })
  .strict();
export const MemberRecord = z.object({ userId: UserId, name: z.string().max(255) }).strict() satisfies z.ZodType<DomainMemberRecord>;

const dalChannel = <const Name extends `dal:${string}`, Req extends z.ZodType, Res extends z.ZodType>(name: Name, request: Req, response: Res) =>
  defineChannel({ name, request, response, errors: ['E_DB_UNAVAILABLE'], timeoutMs: 5_000, log: [] });

export const dalFrame = dalChannel('dal:frame', MessageAt, MessageFrame.nullable());
export const dalSetFrame = dalChannel('dal:setFrame', MessageAt.extend({ frameId: FrameId.nullable(), frameRev: Revision }).strict(), z.object({ applied: z.boolean() }).strict());
export const dalEventCursor = dalChannel('dal:eventCursor', z.object({ convId: ConvId }).strict(), z.object({ cursor: Revision }).strict());
export const dalAdvanceEventCursor = dalChannel('dal:advanceEventCursor', z.object({ convId: ConvId, eventSeq: Revision }).strict(), z.object({ cursor: Revision }).strict());
const FrameWrite = z.object({ seq: z.number().int().positive(), frameId: FrameId.nullable(), frameRev: Revision }).strict();
export const dalApplyFrames = dalChannel('dal:applyFrames',
  z.object({ convId: ConvId, frames: z.array(FrameWrite).max(1000), eventSeq: Revision }).strict(), z.object({ cursor: Revision }).strict());
export const dalMessageReacts = dalChannel('dal:messageReacts', MessageAt, MessageReacts.nullable());
export const dalApplyReactChanges = dalChannel('dal:applyReactChanges',
  z.object({ convId: ConvId, changes: z.array(ReactChangeWire).max(1000), eventSeq: Revision }).strict(), z.object({ cursor: Revision }).strict());
export const dalApplyReactSnapshots = dalChannel('dal:applyReactSnapshots',
  z.object({ convId: ConvId, snapshots: z.array(ReactSnapshotWire).max(CHAT_PAGE) }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalUpsertMembers = dalChannel('dal:upsertMembers',
  z.object({ convId: ConvId, rows: z.array(MemberRecord).max(MAX_DAL_MEMBERS) }).strict(), z.object({ saved: z.literal(true) }).strict());
export const dalMembers = dalChannel('dal:members', z.object({ convId: ConvId }).strict(), z.array(MemberRecord).max(MAX_DAL_MEMBERS));
export const dalUpsertConversations = dalChannel('dal:upsertConversations', z.array(ConversationRecord).max(MAX_DAL_CONVS), z.object({ saved: z.literal(true) }).strict());
export const dalConversations = dalChannel('dal:conversations', z.undefined(), z.array(ConversationRecord).max(MAX_DAL_CONVS));
export const dalUpsertReacts = dalChannel('dal:upsertReacts', z.array(ReactRecord).max(MAX_DAL_REACTS), z.object({ saved: z.literal(true) }).strict());
export const dalReacts = dalChannel('dal:reacts', z.undefined(), z.array(ReactRecord).max(MAX_DAL_REACTS));

export const DAL_CHAT_CHANNELS = [
  dalLoad, dalAppendPage, dalSaveState,
  dalFrame, dalSetFrame, dalEventCursor, dalAdvanceEventCursor, dalApplyFrames,
  dalMessageReacts, dalApplyReactChanges, dalApplyReactSnapshots, dalUpsertMembers, dalMembers, dalUpsertConversations, dalConversations, dalUpsertReacts, dalReacts,
] as const;
export type DalChatChannel = (typeof DAL_CHAT_CHANNELS)[number];
export const DAL_WINDOW_CHANNELS = [chatConversations, chatMessages, chatLoadDraft, chatSaveDraft, chatKeptTitles, chatKeepTitles, chatSearch] as const;
export type DalWindowChannel = (typeof DAL_WINDOW_CHANNELS)[number];
