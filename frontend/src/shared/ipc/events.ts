import { z } from 'zod';
import { EVENTS } from './channel-names';
import { ChatReactCount, ChatStatus } from './channels/chat';
import { MAX_REACT_ROWS } from '../limits';
import { SettingsView } from './channels/settings';
import { ClientMsgId } from './primitives';

export interface EventDef<Name extends string, Payload extends z.ZodType> {
  readonly name: Name;
  readonly payload: Payload;
}

export function defineEvent<const Name extends string, Payload extends z.ZodType>(
  def: EventDef<Name, Payload>,
): EventDef<Name, Payload> {
  return Object.freeze(def);
}

export type AnyEvent = EventDef<string, z.ZodType>;
export type PayloadOf<E extends AnyEvent> = z.output<E['payload']>;

export const settingsChanged = defineEvent({
  name: EVENTS.settingsChanged,
  payload: SettingsView,
});

export const chatStatusChanged = defineEvent({
  name: EVENTS.chatStatusChanged,
  payload: ChatStatus,
});

/** A nudge: the renderer re-reads the conversation list (and the open conversation) itself. */
export const chatChanged = defineEvent({
  name: EVENTS.chatChanged,
  payload: z.object({ convId: z.number().int().positive() }).strict(),
});

/** Chunks, not bytes; at most 10 a second per upload, and always the last one. */
export const chatUploadProgress = defineEvent({
  name: EVENTS.chatUploadProgress,
  payload: z.object({ clientMsgId: ClientMsgId, done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict(),
});

/**
 * What a message's reacts show now (multi-react): every member's taps with mine on their way already added. Sent on
 * each change, so a tap shows at once and another member's react arrives without a re-read.
 */
export const ChatMessageReacts = z
  .object({
    convId: z.number().int().positive(),
    seq: z.number().int().positive(),
    reacts: z.object({ rows: z.array(ChatReactCount).max(MAX_REACT_ROWS), pending: z.boolean(), failed: z.boolean() }).strict(),
  })
  .strict();
export type ChatMessageReacts = z.infer<typeof ChatMessageReacts>;

export const chatReactsChanged = defineEvent({
  name: EVENTS.chatReactsChanged,
  payload: ChatMessageReacts,
});

/** Sent with webContents.postMessage so it can carry the port; null tells the preload to drop the one it has. */
export const chatPort = defineEvent({
  name: EVENTS.chatPort,
  payload: z.object({ portId: z.uuid() }).strict().nullable(),
});

/** Window DB capability, bound to main's active identity/device session; null drops it. */
export const dalPort = defineEvent({
  name: EVENTS.dalPort,
  payload: z.object({ portId: z.uuid(), session: z.string().min(1).max(194) }).strict().nullable(),
});

export const ALL_EVENTS = [settingsChanged, chatStatusChanged, chatChanged, chatUploadProgress, chatReactsChanged, chatPort, dalPort] as const;
