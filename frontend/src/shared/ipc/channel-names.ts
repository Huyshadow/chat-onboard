export const CHANNELS = {
  appGetInfo: 'app:getInfo',
  appTakeDeepLink: 'app:takeDeepLink',
  workspaceChoose: 'workspace:choose',
  workspaceList: 'workspace:list',
  workspaceOpen: 'workspace:open',
  workspaceForget: 'workspace:forget',
  filesList: 'files:list',
  filesRead: 'files:read',
  filesWrite: 'files:write',
  indexStart: 'index:start',
  indexCancel: 'index:cancel',
  indexStatus: 'index:status',
  searchQuery: 'search:query',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  chatStatus: 'chat:status',
  chatConfigure: 'chat:configure',
  chatConversations: 'chat:conversations',
  chatMessages: 'chat:messages',
  chatLoadDraft: 'chat:loadDraft',
  chatSaveDraft: 'chat:saveDraft',
  chatSearch: 'chat:search',
  chatSend: 'chat:send',
  chatMarkRead: 'chat:markRead',
  chatAttach: 'chat:attach',
  chatSaveAttachment: 'chat:saveAttachment',
  chatDiscard: 'chat:discard',
  chatRetry: 'chat:retry',
  chatOpenPort: 'chat:openPort',
  chatResetData: 'chat:resetData',
  perfRendererReady: 'perf:rendererReady',
} as const;

export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS];

export const EVENTS = {
  indexProgress: 'index:progress',
  settingsChanged: 'settings:changed',
  appDeepLink: 'app:deepLink',
  appMenuCommand: 'app:menuCommand',
  chatStatusChanged: 'chat:statusChanged',
  chatChanged: 'chat:changed',
  chatUploadProgress: 'chat:uploadProgress',
  chatPort: 'chat:port',
  dalPort: 'dal:port',
} as const;

export type EventName = (typeof EVENTS)[keyof typeof EVENTS];
