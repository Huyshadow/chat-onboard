export const CHANNELS = {
  appGetInfo: 'app:getInfo',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  chatStatus: 'chat:status',
  chatLogin: 'chat:login',
  chatLogout: 'chat:logout',
  chatTryAgain: 'chat:tryAgain',
  chatSearchUsers: 'chat:searchUsers',
  chatCreateConversation: 'chat:createConversation',
  chatConversationTitles: 'chat:conversationTitles',
  chatPresence: 'chat:presence',
  chatConversations: 'chat:conversations',
  chatMessages: 'chat:messages',
  chatLoadDraft: 'chat:loadDraft',
  chatSaveDraft: 'chat:saveDraft',
  chatSearch: 'chat:search',
  chatKeptTitles: 'chat:keptTitles',
  chatKeepTitles: 'chat:keepTitles',
  chatSend: 'chat:send',
  chatMarkRead: 'chat:markRead',
  chatReceipts: 'chat:receipts',
  chatHistory: 'chat:history',
  chatReact: 'chat:react',
  chatClearReacts: 'chat:clearReacts',
  chatMarkReactionPlayed: 'chat:markReactionPlayed',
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
  settingsChanged: 'settings:changed',
  chatStatusChanged: 'chat:statusChanged',
  chatChanged: 'chat:changed',
  chatUploadProgress: 'chat:uploadProgress',
  chatMessageReacts: 'chat:messageReacts',
  chatPort: 'chat:port',
  dalPort: 'dal:port',
} as const;

export type EventName = (typeof EVENTS)[keyof typeof EVENTS];
