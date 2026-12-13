// What the desktop UI calls on the chat process and on the settings, and nothing else. Each operation the UI uses is listed here with the
// domain types it speaks; the desktop adapter implements this over the preload bridge, so presentation never names an IPC channel or schema.
import type { AnyChannel, RequestIn, ResultOf } from '@shared/ipc/contract';
import type { chatChanged, chatReactLibraryChanged, chatStatusChanged, chatUploadProgress, PayloadOf, settingsChanged } from '@shared/ipc/events';
import type { chatAttach, chatConversations, chatDiscard, chatLogin, chatLogout, chatReactDelete, chatReactDismiss, chatReactPartText, chatReactUpload, chatReactUploads, chatResetData, chatWantReactPart, chatPrefetchReactParts, chatRetry, chatSaveAttachment, chatSearch, chatSend, chatStatus, chatTryAgain } from '@shared/ipc/channels/chat';
import type { settingsGet, settingsUpdate } from '@shared/ipc/channels/settings';

export type { ChatAttachment, ChatMessage, ChatSearchHit, ChatStatus, Conversation, ConversationTitle } from '@shared/ipc/channels/chat';
export type { IpcResult as OperationResult } from '@shared/ipc/errors';

/** Stops a subscription. */
export type Unsubscribe = () => void;

type Reply<C extends AnyChannel> = Promise<ResultOf<C>>;

/** What the engine answers to a message handed to it. */
export type DesktopSendResult = ResultOf<typeof chatSend>;

/** The codes a failed "reset chat data" can answer with (the UI has a message for each). */
export type ResetChatDataError = (typeof chatResetData)['errors'][number];

/** The settings the window shows and changes. */
export type SettingsView = PayloadOf<typeof settingsChanged>;
export type SettingsPatch = RequestIn<typeof settingsUpdate>;

/** The chat process, as the desktop UI uses it. */
export interface DesktopChatPort {
  /** The status the chat process keeps; every read also feeds the Page's sender and reaction lane. */
  status(): Reply<typeof chatStatus>;
  onStatus(listener: (status: PayloadOf<typeof chatStatusChanged>) => void): Unsubscribe;
  login(req: RequestIn<typeof chatLogin>): Reply<typeof chatLogin>;
  logout(): Reply<typeof chatLogout>;
  tryAgain(): Reply<typeof chatTryAgain>;
  resetData(): Reply<typeof chatResetData>;
  conversations(): Reply<typeof chatConversations>;
  /** A chat's rows changed. */
  onChanged(listener: (event: PayloadOf<typeof chatChanged>) => void): Unsubscribe;
  search(req: RequestIn<typeof chatSearch>): Reply<typeof chatSearch>;
  attach(req: RequestIn<typeof chatAttach>): Reply<typeof chatAttach>;
  onUploadProgress(listener: (event: PayloadOf<typeof chatUploadProgress>) => void): Unsubscribe;
  retry(clientMsgId: string): Reply<typeof chatRetry>;
  discard(clientMsgId: string): Reply<typeof chatDiscard>;
  saveAttachment(mediaId: string): Reply<typeof chatSaveAttachment>;
  /** The custom reacts: the account's catalogue and uploads in progress. */
  reactUploads(): Reply<typeof chatReactUploads>;
  reactUpload(req: RequestIn<typeof chatReactUpload>): Reply<typeof chatReactUpload>;
  reactDismiss(req: RequestIn<typeof chatReactDismiss>): Reply<typeof chatReactDismiss>;
  reactDelete(req: RequestIn<typeof chatReactDelete>): Reply<typeof chatReactDelete>;
  /** The Lottie JSON of a downloaded react part (its `r/<sha256>` path); the page hands it to the animation worker as data. */
  reactPartText(req: RequestIn<typeof chatReactPartText>): Reply<typeof chatReactPartText>;
  /** The page wants one part of a react (a pill's still, a clip): the chat process downloads it first in line. Fire and forget. */
  wantReactPart(req: RequestIn<typeof chatWantReactPart>): Reply<typeof chatWantReactPart>;
  /** The page opened the picker's full panel: the chat process queues these reacts' parts at low priority. Fire and forget. */
  prefetchReactParts(req: RequestIn<typeof chatPrefetchReactParts>): Reply<typeof chatPrefetchReactParts>;
  onReactLibraryChanged(listener: (event: PayloadOf<typeof chatReactLibraryChanged>) => void): Unsubscribe;
}

/** The settings store, as the desktop UI uses it. */
export interface DesktopSettingsPort {
  get(): Reply<typeof settingsGet>;
  update(patch: SettingsPatch): Reply<typeof settingsUpdate>;
  onChanged(listener: (view: SettingsView) => void): Unsubscribe;
}
