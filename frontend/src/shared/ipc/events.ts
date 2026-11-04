import { z } from 'zod';
import { EVENTS } from './channel-names';
import { MenuCommand } from './channels/app';
import { ChatStatus } from './channels/chat';
import { IndexStatus } from './channels/indexer';
import { SettingsView } from './channels/settings';
import { WorkspaceId } from './channels/workspace';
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

export const indexProgress = defineEvent({
  name: EVENTS.indexProgress,
  payload: z.object({ workspaceId: WorkspaceId, status: IndexStatus }).strict(),
});

export const settingsChanged = defineEvent({
  name: EVENTS.settingsChanged,
  payload: SettingsView,
});

/** A nudge only: the link itself is fetched with app:takeDeepLink so exactly one window consumes it. */
export const appDeepLink = defineEvent({
  name: EVENTS.appDeepLink,
  payload: z.object({}).strict(),
});

export const appMenuCommand = defineEvent({
  name: EVENTS.appMenuCommand,
  payload: z.object({ command: MenuCommand }).strict(),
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

export const sqlitePorts = defineEvent({
  name: EVENTS.sqlitePorts,
  payload: z.object({ portId: z.uuid() }).strict().nullable(),
});

export const sqliteProxyPort = defineEvent({
  name: EVENTS.sqliteProxyPort,
  payload: z.object({ portId: z.uuid() }).strict().nullable(),
});

export const ALL_EVENTS = [indexProgress, settingsChanged, appDeepLink, appMenuCommand, chatStatusChanged, chatChanged, chatUploadProgress, chatPort, dalPort, sqlitePorts, sqliteProxyPort] as const;
