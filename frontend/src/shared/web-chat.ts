import { z } from 'zod/mini';
import { REACT_PART_NAMES } from './domain/chat-domain';
import { REACT_PART_VIEW_PATH } from './react-part-path';
import type { ChatViewAction, ChatViewMessage, ChatViewSnapshot } from './domain/chat-view';
import { MAX_CHAT_BODY, MAX_DAL_REACTS, MAX_REACT_ROWS, MAX_SNAPSHOT_MESSAGES } from './limits';

const Id = z.number().check(z.int(), z.minimum(1));
const WebAttachment = z.object({
  mediaId: z.nullable(z.uuid()), name: z.string().check(z.maxLength(255)),
  size: z.number().check(z.int(), z.positive()), kind: z.enum(['image', 'video', 'file']),
});
export const WebMessage = z.object({
  key: z.string(), convId: Id, seq: z.nullable(Id), sender: z.string(),
  body: z.string().check(z.maxLength(MAX_CHAT_BODY)), ts: z.number(),
  state: z.enum(['sent', 'uploading', 'pending', 'failed']), attachment: z.nullable(WebAttachment),
  // The reactions the database has for this message (one full set at `reactionRev`); the page adds its +1 overlay.
  reacts: z.optional(z.object({
    rows: z.array(z.object({
      userId: z.string().check(z.maxLength(64)), reactKey: z.string().check(z.minLength(1), z.maxLength(64)), count: z.number().check(z.int(), z.minimum(1)),
    })).check(z.maxLength(MAX_REACT_ROWS)),
    pending: z.boolean(), failed: z.boolean(),
  })),
  reactionRev: z.optional(z.number().check(z.int(), z.minimum(1))),
  // Without it the page cannot match the bubble it drew on Send to the Worker's row for it (zod drops unknown keys).
  requestKey: z.optional(z.string().check(z.maxLength(64))),
});
export type WebMessage = ChatViewMessage;
export const WebReacts = z.array(z.object({
  id: z.string().check(z.maxLength(64)), key: z.string().check(z.maxLength(64)), name: z.string().check(z.maxLength(64)),
  ownerId: z.nullable(z.string().check(z.maxLength(64))), rev: z.number().check(z.int(), z.minimum(0)), deleted: z.boolean(),
  stillMediaId: z.nullable(z.string().check(z.maxLength(64))),
  parts: z.optional(z.partialRecord(z.enum(REACT_PART_NAMES), z.string().check(z.regex(REACT_PART_VIEW_PATH)))),
})).check(z.maxLength(MAX_DAL_REACTS));
const messageConforms: z.ZodMiniType<ChatViewMessage> = WebMessage;
export const WebReceipts = z.object({
  members: z.array(z.object({
    userId: z.string().check(z.minLength(1), z.maxLength(128)),
    deliveredId: z.number().check(z.int(), z.minimum(0)),
    readId: z.number().check(z.int(), z.minimum(0)),
    readAt: z.nullable(z.number().check(z.int(), z.minimum(0))),
  })).check(z.maxLength(1000)),
});
export const WebReactLast = z.object({ at: z.number().check(z.int(), z.minimum(0)), by: z.string().check(z.minLength(1), z.maxLength(64)), emoji: z.string().check(z.minLength(1), z.maxLength(64)) });
export const WebChatSnapshot = z.object({
  state: z.enum(['off', 'offline', 'connecting', 'syncing', 'online']),
  user: z.nullable(z.string()), displayName: z.optional(z.nullable(z.string())), server: z.nullable(z.string()), node: z.nullable(z.string()),
  device: z.optional(z.nullable(z.string())),
  notice: z.optional(z.nullable(z.string())),
  conversations: z.array(Id).check(z.maxLength(200)),
  messages: z.array(WebMessage).check(z.maxLength(MAX_SNAPSHOT_MESSAGES)),
  reacts: z.optional(WebReacts),
  receipts: z.optional(z.nullable(WebReceipts)),
  unread: z.optional(z.record(z.string(), z.number().check(z.int(), z.minimum(1)))),
  reactLast: z.optional(z.record(z.string(), WebReactLast)),
});
export type WebChatSnapshot = ChatViewSnapshot;
const snapshotConforms: z.ZodMiniType<ChatViewSnapshot> = WebChatSnapshot;
void messageConforms;
void snapshotConforms;
export type WebAction = ChatViewAction;
export const SIGNED_OUT: WebChatSnapshot = { state: 'off', user: null, server: null, node: null, conversations: [], messages: [] };
