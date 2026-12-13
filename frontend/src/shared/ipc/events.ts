import { z } from 'zod';
import { EVENTS } from './channel-names';
import { ChatStatus, ReactEventWire } from './channels/chat';
import { SettingsView } from './channels/settings';
import { ClientMsgId } from './primitives';
import { PowerSignalsWire } from '../power-signals';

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

/** What the chat process tells the Page's reaction lane: a REACT batch's ACK, a saved reaction set, caught up, my message ACKed. */
export const chatReactEvent = defineEvent({
  name: EVENTS.chatReactEvent,
  payload: ReactEventWire,
});

export const chatReactLibraryChanged = defineEvent({
  name: EVENTS.chatReactLibraryChanged,
  payload: z.object({}).strict(),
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

/** The reaction power ladder's machine signals (REACTION_POWER_LADDER=1): on every change, and to each window when it loads. */
export const powerSignals = defineEvent({
  name: EVENTS.powerSignals,
  payload: PowerSignalsWire,
});

export const ALL_EVENTS = [settingsChanged, chatStatusChanged, chatChanged, chatUploadProgress, chatReactEvent, chatReactLibraryChanged, chatPort, dalPort, powerSignals] as const;
