import type { appGetInfo, appTakeDeepLink } from './ipc/channels/app';
import type { chatLoadDraft, chatSaveDraft, chatSearch, chatImportLegacyDrafts, chatFinishLegacyDraftImport, chatLegacyDraftState, chatLegacyDraftStatus, chatAttach, chatConfigure, chatDiscard, chatRetry, chatConversations, chatMarkRead, chatMessages, chatResetData, chatSaveAttachment, chatSend, chatStatus } from './ipc/channels/chat';
import type { filesList, filesRead, filesWrite } from './ipc/channels/files';
import type { indexCancel, indexStart, indexStatus } from './ipc/channels/indexer';
import type { perfRendererReady } from './ipc/channels/perf';
import type { searchQuery } from './ipc/channels/search';
import type { settingsGet, settingsUpdate } from './ipc/channels/settings';
import type { workspaceChoose, workspaceForget, workspaceList, workspaceOpen } from './ipc/channels/workspace';
import type { RequestIn, ResultOf } from './ipc/contract';
import type { appMenuCommand, chatChanged, chatStatusChanged, chatUploadProgress, indexProgress, PayloadOf, settingsChanged } from './ipc/events';

export type Unsubscribe = () => void;

export interface DesktopApi {
  readonly app: {
    getInfo(): Promise<ResultOf<typeof appGetInfo>>;
    takeDeepLink(): Promise<ResultOf<typeof appTakeDeepLink>>;
    onDeepLink(listener: () => void): Unsubscribe;
    onMenuCommand(listener: (event: PayloadOf<typeof appMenuCommand>) => void): Unsubscribe;
  };
  readonly workspace: {
    choose(): Promise<ResultOf<typeof workspaceChoose>>;
    list(): Promise<ResultOf<typeof workspaceList>>;
    open(id: string): Promise<ResultOf<typeof workspaceOpen>>;
    forget(id: string): Promise<ResultOf<typeof workspaceForget>>;
  };
  readonly files: {
    list(workspaceId: string): Promise<ResultOf<typeof filesList>>;
    read(workspaceId: string, relPath: string): Promise<ResultOf<typeof filesRead>>;
    write(req: RequestIn<typeof filesWrite>): Promise<ResultOf<typeof filesWrite>>;
  };
  readonly index: {
    start(workspaceId: string): Promise<ResultOf<typeof indexStart>>;
    cancel(jobId: string): Promise<ResultOf<typeof indexCancel>>;
    status(workspaceId: string): Promise<ResultOf<typeof indexStatus>>;
    onProgress(listener: (event: PayloadOf<typeof indexProgress>) => void): Unsubscribe;
  };
  readonly perf: {
    rendererReady(marks: RequestIn<typeof perfRendererReady>): Promise<ResultOf<typeof perfRendererReady>>;
  };
  readonly search: {
    query(req: RequestIn<typeof searchQuery>): Promise<ResultOf<typeof searchQuery>>;
  };
  readonly settings: {
    get(): Promise<ResultOf<typeof settingsGet>>;
    update(patch: RequestIn<typeof settingsUpdate>): Promise<ResultOf<typeof settingsUpdate>>;
    onChanged(listener: (view: PayloadOf<typeof settingsChanged>) => void): Unsubscribe;
  };
  readonly chat: {
    status(): Promise<ResultOf<typeof chatStatus>>;
    configure(req: RequestIn<typeof chatConfigure>): Promise<ResultOf<typeof chatConfigure>>;
    conversations(): Promise<ResultOf<typeof chatConversations>>;
    messages(req: RequestIn<typeof chatMessages>): Promise<ResultOf<typeof chatMessages>>;
    loadDraft(req: RequestIn<typeof chatLoadDraft>): Promise<ResultOf<typeof chatLoadDraft>>;
    saveDraft(req: RequestIn<typeof chatSaveDraft>): Promise<ResultOf<typeof chatSaveDraft>>;
    search(req: RequestIn<typeof chatSearch>): Promise<ResultOf<typeof chatSearch>>;
    importLegacyDrafts(req: RequestIn<typeof chatImportLegacyDrafts>): Promise<ResultOf<typeof chatImportLegacyDrafts>>;
    finishLegacyDraftImport(): Promise<ResultOf<typeof chatFinishLegacyDraftImport>>;
    legacyDraftState(): Promise<ResultOf<typeof chatLegacyDraftState>>;
    legacyDraftStatus(): Promise<ResultOf<typeof chatLegacyDraftStatus>>;
    send(req: RequestIn<typeof chatSend>): Promise<ResultOf<typeof chatSend>>;
    markRead(convId: number): Promise<ResultOf<typeof chatMarkRead>>;
    attach(req: RequestIn<typeof chatAttach>): Promise<ResultOf<typeof chatAttach>>;
    saveAttachment(mediaId: string): Promise<ResultOf<typeof chatSaveAttachment>>;
    discard(clientMsgId: string): Promise<ResultOf<typeof chatDiscard>>;
    retry(clientMsgId: string): Promise<ResultOf<typeof chatRetry>>;
    resetData(): Promise<ResultOf<typeof chatResetData>>;
    onUploadProgress(listener: (event: PayloadOf<typeof chatUploadProgress>) => void): Unsubscribe;
    onStatus(listener: (status: PayloadOf<typeof chatStatusChanged>) => void): Unsubscribe;
    onChanged(listener: (event: PayloadOf<typeof chatChanged>) => void): Unsubscribe;
  };
}
