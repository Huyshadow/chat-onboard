import { appGetInfo } from './app';
import { chatKeepTitles, chatKeptTitles, chatLoadDraft, chatSaveDraft, chatSearch, chatAttach, chatLogin, chatLogout, chatTryAgain, chatSearchUsers, chatCreateConversation, chatConversationTitles, chatPresence, chatReactPartText, chatDiscard, chatRetry, chatConversations, chatMarkRead, chatReceipts, chatHistory, chatReactBatch, chatReactView, chatReactPull, chatMarkReactionPlayed, chatReactUpload, chatReactUploads, chatReactDismiss, chatReactDelete, chatWantReactPart, chatPrefetchReactParts, chatMessages, chatOpenPort, chatResetData, chatSaveAttachment, chatSend, chatStatus } from './chat';
import { perfRendererReady } from './perf';
import { powerCurrent } from './power';
import { settingsGet, settingsUpdate } from './settings';

export const IPC_CHANNELS = [
  appGetInfo,
  settingsGet,
  settingsUpdate,
  chatStatus,
  chatLogin,
  chatLogout,
  chatTryAgain,
  chatSearchUsers,
  chatCreateConversation,
  chatConversationTitles,
  chatPresence,
  chatReactPartText,
  chatAttach,
  chatSaveAttachment,
  chatOpenPort,
  chatResetData,
  perfRendererReady,
  powerCurrent,
] as const;

/** Served over the chat and DAL ports; a window never reaches them over IPC. */
export const PORT_ONLY_CHANNELS = [chatLoadDraft, chatSaveDraft, chatKeptTitles, chatKeepTitles, chatSearch, chatConversations, chatMessages, chatSend, chatMarkRead, chatReceipts, chatHistory, chatReactBatch, chatReactView, chatReactPull, chatMarkReactionPlayed, chatReactUpload, chatReactUploads, chatReactDismiss, chatReactDelete, chatWantReactPart, chatPrefetchReactParts, chatDiscard, chatRetry] as const;

export const ALL_CHANNELS = [...IPC_CHANNELS, ...PORT_ONLY_CHANNELS] as const;
