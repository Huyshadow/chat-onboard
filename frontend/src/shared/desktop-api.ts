import type { appGetInfo } from './ipc/channels/app';
import type { chatKeepTitles, chatKeptTitles, chatLoadDraft, chatSaveDraft, chatSearch, chatAttach, chatLogin, chatLogout, chatTryAgain, chatSearchUsers, chatCreateConversation, chatConversationTitles, chatPresence, chatReactPartText, chatDiscard, chatRetry, chatConversations, chatMarkRead, chatReceipts, chatHistory, chatReactBatch, chatReactView, chatReactPull, chatMarkReactionPlayed, chatReactUpload, chatReactUploads, chatReactDismiss, chatReactDelete, chatWantReactPart, chatPrefetchReactParts, chatMessages, chatResetData, chatSaveAttachment, chatSend, chatStatus } from './ipc/channels/chat';
import type { perfRendererReady } from './ipc/channels/perf';
import type { powerCurrent } from './ipc/channels/power';
import type { settingsGet, settingsUpdate } from './ipc/channels/settings';
import type { RequestIn, ResultOf } from './ipc/contract';
import type { chatChanged, chatReactEvent, chatReactLibraryChanged, chatStatusChanged, chatUploadProgress, PayloadOf, powerSignals, settingsChanged } from './ipc/events';

import type { ReactionConfig } from './reaction-config';

export type Unsubscribe = () => void;

export interface DesktopApi {
  /** REACTION_* startup config from the main process (renderer benchmark); absent in fakes, the page then uses the default. */
  readonly reactionConfig?: ReactionConfig;
  /** The reaction power ladder's machine signals (REACTION_POWER_LADDER=1); absent in fakes. */
  readonly power?: {
    /** The signals now (null when the ladder is off): asked once before the page draws. */
    current(): Promise<ResultOf<typeof powerCurrent>>;
    onSignals(listener: (signals: PayloadOf<typeof powerSignals>) => void): Unsubscribe;
  };
  readonly app: {
    getInfo(): Promise<ResultOf<typeof appGetInfo>>;
  };
  readonly perf: {
    rendererReady(marks: RequestIn<typeof perfRendererReady>): Promise<ResultOf<typeof perfRendererReady>>;
  };
  readonly settings: {
    get(): Promise<ResultOf<typeof settingsGet>>;
    update(patch: RequestIn<typeof settingsUpdate>): Promise<ResultOf<typeof settingsUpdate>>;
    onChanged(listener: (view: PayloadOf<typeof settingsChanged>) => void): Unsubscribe;
  };
  readonly chat: {
    status(): Promise<ResultOf<typeof chatStatus>>;
    login(req: RequestIn<typeof chatLogin>): Promise<ResultOf<typeof chatLogin>>;
    logout(): Promise<ResultOf<typeof chatLogout>>;
    tryAgain(): Promise<ResultOf<typeof chatTryAgain>>;
    searchUsers(req: RequestIn<typeof chatSearchUsers>): Promise<ResultOf<typeof chatSearchUsers>>;
    createConversation(req: RequestIn<typeof chatCreateConversation>): Promise<ResultOf<typeof chatCreateConversation>>;
    conversationTitles(): Promise<ResultOf<typeof chatConversationTitles>>;
    presence(req: RequestIn<typeof chatPresence>): Promise<ResultOf<typeof chatPresence>>;
    /** A saved react part's Lottie JSON (`r/<sha256>`), read by main from its own folder. */
    reactPartText(req: RequestIn<typeof chatReactPartText>): Promise<ResultOf<typeof chatReactPartText>>;
    conversations(): Promise<ResultOf<typeof chatConversations>>;
    messages(req: RequestIn<typeof chatMessages>): Promise<ResultOf<typeof chatMessages>>;
    loadDraft(req: RequestIn<typeof chatLoadDraft>): Promise<ResultOf<typeof chatLoadDraft>>;
    saveDraft(req: RequestIn<typeof chatSaveDraft>): Promise<ResultOf<typeof chatSaveDraft>>;
    /** The offline chat list: the last titles the account service gave, from the local database. */
    keptTitles(): Promise<ResultOf<typeof chatKeptTitles>>;
    keepTitles(req: RequestIn<typeof chatKeepTitles>): Promise<ResultOf<typeof chatKeepTitles>>;
    search(req: RequestIn<typeof chatSearch>): Promise<ResultOf<typeof chatSearch>>;
    send(req: RequestIn<typeof chatSend>): Promise<ResultOf<typeof chatSend>>;
    markRead(convId: number): Promise<ResultOf<typeof chatMarkRead>>;
    receipts(convId: number): Promise<ResultOf<typeof chatReceipts>>;
    /** History paging (G7): the chat process loads a page from the server into the local database. */
    history(req: RequestIn<typeof chatHistory>): Promise<ResultOf<typeof chatHistory>>;
    /** One REACT batch of the Page's sender lane (protocol v10); its answer comes back as a `reactEvent`. */
    reactBatch(req: RequestIn<typeof chatReactBatch>): Promise<ResultOf<typeof chatReactBatch>>;
    reactView(req: RequestIn<typeof chatReactView>): Promise<ResultOf<typeof chatReactView>>;
    reactPull(): Promise<ResultOf<typeof chatReactPull>>;
    /** My message's pill was seen and its unplayed tap played (spec 5.6). */
    markReactionPlayed(req: RequestIn<typeof chatMarkReactionPlayed>): Promise<ResultOf<typeof chatMarkReactionPlayed>>;
    reactUpload(req: RequestIn<typeof chatReactUpload>): Promise<ResultOf<typeof chatReactUpload>>;
    reactUploads(): Promise<ResultOf<typeof chatReactUploads>>;
    reactDismiss(req: RequestIn<typeof chatReactDismiss>): Promise<ResultOf<typeof chatReactDismiss>>;
    reactDelete(req: RequestIn<typeof chatReactDelete>): Promise<ResultOf<typeof chatReactDelete>>;
    /** The page wants one part of a react: the chat process downloads it first in line (fire and forget). */
    wantReactPart(req: RequestIn<typeof chatWantReactPart>): Promise<ResultOf<typeof chatWantReactPart>>;
    /** The page opened the picker's full panel: the chat process queues these reacts' parts at low priority (fire and forget). */
    prefetchReactParts(req: RequestIn<typeof chatPrefetchReactParts>): Promise<ResultOf<typeof chatPrefetchReactParts>>;
    onReactLibraryChanged(listener: (event: PayloadOf<typeof chatReactLibraryChanged>) => void): Unsubscribe;
    attach(req: RequestIn<typeof chatAttach>): Promise<ResultOf<typeof chatAttach>>;
    saveAttachment(mediaId: string): Promise<ResultOf<typeof chatSaveAttachment>>;
    discard(clientMsgId: string): Promise<ResultOf<typeof chatDiscard>>;
    retry(clientMsgId: string): Promise<ResultOf<typeof chatRetry>>;
    resetData(): Promise<ResultOf<typeof chatResetData>>;
    onUploadProgress(listener: (event: PayloadOf<typeof chatUploadProgress>) => void): Unsubscribe;
    onStatus(listener: (status: PayloadOf<typeof chatStatusChanged>) => void): Unsubscribe;
    onChanged(listener: (event: PayloadOf<typeof chatChanged>) => void): Unsubscribe;
    onReactEvent(listener: (event: PayloadOf<typeof chatReactEvent>) => void): Unsubscribe;
  };
}
