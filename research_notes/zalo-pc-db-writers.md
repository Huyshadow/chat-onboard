# Zalo PC: who writes each table

Companion to `zalo-pc-db-guide.md` (section 10). Static reading of the split webpack modules from Zalo for macOS 26.11.10. Module ids are webpack ids; file names in the split use `_2b` for `+` and `_2f` for `/`. Each row is tagged **[observed]** (the write call and its caller were read) or **[unresolved]**. No DB file was opened and no key values were read.

---

## Who writes Core (non-message/conversation), Media and Res tables — Zalo PC, static read

Method: started from the regex lead list in `writers.json`, pretty-printed each candidate module, and traced writes up to the calling module and method by searching method names across `all/`.
Tags: **[observed]** = the write call and the named caller were both read in the pretty-printed source. **[unresolved]** = the write was read, but I did not confirm a caller or trigger.
Notation: `XS0u` = the `ZStorage` facade class (`$t`). `37f1` = the media manager (`addMediaToConvOnly`, `doAddMediaToConversation`, ...). `3OF5` = a large bundled module; the line numbers given are in `pretty/3OF5.js`.

### Key structural findings
- **file / image / link: which DB.** A remote-config flag picks the DB: module `1erv` returns `change_media_db.should_use_new_media_db_flow`.
  - Flag on: rows go to **Media**.Image/File/Link, through the repos in `rBRb` (`super("Media","Image"|"File"|"Link")`) and the helper `ma9L` (which sets `mediaId = cliMsgId_fromUid_convId`).
  - Flag off: rows go to **Core**.Image/File/Link, through `XS0u` (`addOrUpdateImagesToConversation`, `addLinksToConversation`, `addFilesToConversation`, `updateFile`, `deleteMediaItem*`).
  - Both branches are in `37f1._getMediaDB(type, isNew)`, `MU8f._(e,t,n)` (`n` truthy → Media) and `37f1.addMediaToConvOnly` / `doAddMediaToConversation` / `deleteImageByMsgId` / `emptyMediaStores`.
  - The sync-v2 sub-worker (`Cv+n.insertMedia`) calls `MU8f.b(msgs, TRANSFER_MOBILE…, 1)`, so it always uses the **Media** flow.
- **utils_media** is written only alongside a new-flow Media write. The writer is `WmAY.createOrUpdateFromMedias`, which builds per-conversation sender and file-type facets, writing through the `rXSj` repository `("Media","UtilsMedia")`. Rows are deleted by `deleteUtilsMediasByConvId`.
- **Generic repository base** `hWjG` (`this._dbCollection = db[dbName][table]`) hides writes from a plain `.Core.X.` regex. Its subclasses are `rBRb` and `rXSj`; I found no others for Core tables.
- The main incoming-message path is `XS0u._addMessages` (queued by `_wakeAddMessagesQueue`). It fans out to:
  - `f08i.receiveMediaFromMessage` → `37f1.addMediaToConvOnly` (media rows)
  - `addNotifications` (mentions of me)
  - `IJ+6.writeThoughCacheByMessage` (Res/Ref)
  - `updateMsgId` (star_message move)

### Table

| Table (DB) | Writer module · class/method | Op | Trigger | Tag |
|---|---|---|---|---|
| friend (Core) | `JWY6` (profile/friend cache singleton) `_doSave` → base `+wp8._saveDataToDB` / `_removeDataItemByIdToDB` | insertMulti(replace) / deleteMulti | Friend list from server (`UiPd._responseServerHandler` case `API_GET_FRIENDS_LIST` → `setFriendListFromServer`); profile refresh (`UiPd._doGetFullProfileByIds`, `_applyRefreshedMiniProfiles`, `_searchPhone` → `updateFriendInfo`) | [observed] |
| friend (Core) | `XS0u.addFriends` / `setFriends` / `setFriend` / `updateFriend` / `updateMultiFriend` | insertMulti, insert, update, updateMulti | `dThN.fetchFriendsByIds(V2)`, `fetchRecommendedFriends`, `_processFriendCtrlEvents`, `_processProfileCtrl` (server control events); `fetchBlockedFriendList` / `cLOQ._handleSucess` (block list); `Zb+t._getblock` / `onChangeMode` (user blocks); `changeFriendsToStranger` / `changeStrangersToFriends` | [observed] |
| friends_info (Core) | `JWY6._doSave` (non-friend profiles: `add: Core.FriendsInfo.name`) | insertMulti / deleteMulti | Same profile flows as above, for users who are not friends (`setFriendListFromServer` moves unfriended users here) | [observed] |
| group (Core) | `8apa` (group cache singleton) `setGroupListFromServer`, `updateGroupInfo`, `removeGroupByIds`, `verifyGroupList`, `doSaveDBGroupList` → `_saveDataToDB` / `_removeDataItemByIdToDB` | insertMulti / deleteMulti | `Gm1y._responseServerHandler` `API_GET_GROUP_LIST`; `Gm1y._doCreateGroup`, `_doChangeGroupName`, `_doRemoveMembersGroup`, `_doGetInfoGroup`, `_handleSilentFetch`; leave/kick event `_handleEventAGroup`; `handleDataGroupsVersion` (flow v2) | [observed] |
| group (Core) | `XS0u.addGroups` / `deleteGroup` | insertMulti / delete (also deletes group_info) | `dThN.fetchGroupsByIdsV2`; `dThN.leaveGroup` / `disperseGroup`; `jtc6._verifyGroupsLocal`; `lCn6.handleInvalidGroup`. `XS0u.setGroup` / `updateGroup`: no caller found | [observed] |
| group_info (Core) | `8apa` (as above, `Core.GroupInfo`) | insertMulti / deleteMulti | Group create, rename, member removal, fetched group info | [observed] |
| group_info (Core) | `gm+A` (write queue) `_writeChangedDataToDB` / `_updateGroupInfo`, reached via `XS0u.addGroupsInfo` / `updateGroupInfo(s)` | insertMulti / update | `dThN.fetchGroupsByIdsV2` (`addGroupsInfo`); `dThN.getGroupInfos` (`updateGroupInfos`); `dThN._processGroupCtrlEvents_old` (`update(['setting'])`) | [observed] |
| group_topics (Core) | `XS0u.setGroupTopic` / `updateGroupTopic` / `removeConversationTopics` | insert / update / delete | `ymDr.setTopicsToDB` / `updateAttributeToDB`; `3OF5.setTopicsToDB` / `clearTopics` | [observed] (upstream event behind `ymDr` not traced) |
| topic_v2 (Core, DSL `Topic`) | `XS0u.setGroupTopicV2` / `removeGroupTopic` | insert(replace) / delete | Group board / pinned and reminder data: `3GtA.getGroupBoardList`; `ChRW.saveReminder` / `removeReminder`; `dThN._processGroupCtrlEvents_old` / `_processOneOneCtrlEvents` (server control events); `oMu0.tryGetData`; `+ISi._fetchDetail` | [observed] |
| board_suggest (Core) | `XS0u.setGroupBoardSuggestion` / `removeGroupBoardSuggestion` | insert / deleteMulti | `dThN._processGroupCtrlEvents_old` (server); user dismisses in `3GtA.deleteSuggestion` | [observed] |
| poll (Core) | `XS0u.addPollInfo` | insert(replace) | Poll view `5mnI.componentWillMount` / `processDetail` / `_confirmVote` (user votes); `dThN.fetchPollIfNotExist`; `FK2X._selfCreateGroupPoll` (user creates a poll) | [observed] |
| todo (Core) | `XS0u.setTodo` / `deleteTodo` / `clearAllTodo` | insert / insertMulti / deleteMulti / clear | `BZLJ.getAllTodos` (server fetch; clear then refill), `__updateTodoDB`, `__deleteTodoDB`; `FK2X.addTodoMsg` / `processPersonalBoardEvents`; `dThN.deleteTodo`; `0qCE.deleteTodo`; `bsOa.onRemove` | [observed] |
| ttlmsg (Core, DSL `TTLMessage`) | `dThN` local singleton `h._checkAll` | deleteMulti | `dThN.checkDeleteTimeToLiveMsg` at startup `poll`, then on a `setInterval` gated to about 40 min (`24e5` ms); purges expired self-destruct entries | [observed] |
| ttlmsg (Core) | `dThN` `h._putDataToDb` (via `receiveMessage` / `_trackMsg`) | insertMulti | **No caller found in these bundles** apart from `_testPut`. (`Cv+n.insertTTL` writes through `this.ttl.putMsgs`, which looks like a different store, probably MsgInfo.TTLItem; not verified.) | [unresolved] |
| star_message (Core) | `XS0u.addStarMessages` / `unstaredMessages` / `updateMsgId` | insertMulti / delete (+ Message.updateMulti) | User star/unstar: `+ISi.starAction` / `_onStarClick` / `_starAction`, `XOIG.actionHandler`, `Zb+t._unstared`; unstar on recall `Em8I._recallMessage` and on undo `ztFT._undo`; backup import `AY7h._importDBFromFile`; msgId swap in `_addMessages` | [observed] |
| star_message (Core) | `mE25.deleteConversation` / `deleteMessage` / `deleteMessages` / `handleDeleteEveryone` / `undoMessage`; `3OF5` resource cleaner (`Sb`) `cleanResourcesOfMessages` | delete / deleteMulti | User deletes a conversation or message; recall (`handleDeleteEveryone`); undo; `AfterDeleteMessage` / `AfterDeleteBatchMessages` events | [observed] |
| notifications (Core) | `XS0u.addNotifications` (from `_addMessages`); `bdot.addMessagesLocalFormat` | insertMulti(replace) | Incoming message that `isMessageMentionMe` and has `src !== CLOUD` | [observed] |
| notifications (Core) | `mE25.handleDeleteEveryone` / `undoMessage`; `3OF5 Sb.cleanResourcesOfMessages` | delete / deleteMulti | Recall, undo, message delete. `XS0u.removeNotification` / `clearAllNotifications`: no caller found | [observed] |
| unread_conv (Core) | `hkvp` repo (DI `db-conversation-unread`) `addOrUpdate` / `remove`, used by the unread manager in `3OF5` (`updateInDB` / `deleteInDB`) | insert / delete | `onReadConversation`, `updateUnread`, `forkUpdateCacheAndDB`, `doDeleteUnread`, `resetToUnreadReddotOAIfNeeded_`, `onLoadUnreadFromDBV2`. `addOrUpdateMulti` has no caller | [observed] |
| preview_message (Core, DSL `PreviewMsg`) | `GSHL` repo (DI `db-conversation-preview`) `addOrUpdate` / `remove`, used by `preview-manager` in `3OF5` (`updateInDB` / `deleteInDB` / `rejectLatestPreview`) | insert / delete | `setPreview`, `addPreviewToManager`, `onUpdateE2EEMessage`, `deleteMessageInManager`, `onDeleteConversation`, `onLeaveConversation`, `compareCacheWithDBAndUpdate` | [observed] |
| quick_message (Core) | `i406` quick-reply manager `setToDB` / `deleteInDB` (via `setQuickReplyData(um)` / `deleteQuickReplyData`) | insertMulti(replace) / deleteMulti | `fetchQuickReply` → `fetchQuickReplyList` (server); `correctDB`; user create/update/delete through `I8w6` | [observed] |
| label (Core) | `XS0u.updateChatLabels` / `removeChatLabels` / `clearAllLabels`, via `l+Gc.update` / `drag` / `remove` | insertMulti / deleteMulti / clear | `VTLO._save` / `_sortLabel` (label edit and reorder); `wFwl.confirmDeleteLabel` | [observed] |
| sticker (Core) | `XS0u.addStickers` | insertMulti | `vSga._saveStickerData` / `_updateSticker` (`_onUpdateResourceDone`, `_saveDbAndCheckUpdate`, `_updateStickersToDB`: sticker metadata download and update) | [observed] |
| avatar (Core) | `XS0u.cacheAvatarBg` | insert(replace) {userId,url,blob} | Avatar image blob cache, `VLvn` `vd.cache` (from avatar image load / `destroy`) | [observed] |
| avatar (Core) | `XS0u.delCachedAvatar` | delete | No caller found | [unresolved] |
| ava_history (Core) | `XS0u.addAvaHistory` | insert(replace) | `zCgr.getFinalAvaData` (user sets a new avatar) | [observed] |
| ava_history (Core) | `3OF5` storage class `addNewAvatarToHistory` / `deleteAvatarHistory` | insert / delete | No caller of `addNewAvatarToHistory` found. The visible delete path (`iVA8` → repository) goes to a server fetcher; I did not confirm that it reaches this DB method | [unresolved] |
| download_retry (Core) | `XS0u.addDownloadRetry` / `removeDownloadRetry` | insertMulti / delete | No caller found in these bundles | [unresolved] |
| uploaded_file_thumb (Core, DSL `UploadFileThumb`) | `XS0u.addUploadedFileThumb` / `removeUploadedFileThumb` | insert / delete | `yReG._handleUploadThumb` (after a file thumbnail upload); `yReG.checkThumbAlive` (expired thumbnail) | [observed] |
| global_noiseid (Core) | `XS0u.addGlobalNoiseId`, via `wcaV._addToDb` | insertMulti | `wcaV.update(map, Server)`: userId↔globalId pairs learned from `getGlobalIdFromServer` | [observed] |
| cloud_segment (Core) | `XS0u.updateCloudSegment` / `deleteCloudSegment` / `updateHasMoreSegment`, via `t3h5` | insert / delete / updateMulti | `enz2.handleMessageToLocalDB` and `3OF5 update` → `updateSegmentDB` (cloud history page stored); `npvr.deleteConversationHandler`; `dThN._processCtrlMessages` → `processCtrlEvents`; `removeCloudSegmentByConvId` from the `3OF5` cleaner, `mE25.genKey`, `hLuk` | [observed] |
| zcloud (Core, DSL `ZCloud`) | `zkmc` (`setCloudItem(s)`, `updateCloudItems`, `directRemoveCloudItems`, `dbRemove`, `removeAll`, `count`), queued by `+4BK` (`set`, `setMulti`, `updateMulti`, `delItem(s)`, `removeAll`) | insert / insertMulti / updateMulti / deleteMulti / delete / clear | "My Cloud" sync: `+4BK` event `execute` (actions add/temp/del); `/EZi.onAdd` / `onDel` / `onDelThread` (page verify against server); `MNOV.checkInvalidKeys`; `cleanUp` → `removeAll` | [observed] |
| zcloud_upload (Core) | `P6F4` (batch `add` → `insertMulti`, `remove`, `recordUploadSuccessfully`, `clearAll`, `removeByConvIds`, `clearOldAndPendingRecords`) | insertMulti / delete / update / clear | Cloud auto-upload queue: `hIA4` pushes in-view messages and `yZws.push` → `P6F4.add`; `BSPH.run` → `recordUploadSuccessfully` after upload; removal when the item is not allowed or the upload fails; `+4BK` / `/EZi.onDelThread` → `removeByConvIds`; `wLx1.resetUpload` / `ek0i` → `clearAll` | [observed] |
| zinstant_db (Core, DSL `ZInstant`) | `LoBR` static `saveFile` / `deleteFile` | insert / delete | **No caller found in these bundles.** `LoBR` is imported only for side effects by `+pQO` and `wvx3` | [unresolved] |
| refresh_token (Core) | `EJL3` `c` (save) / `a` (clear) | insert(replace) / delete | Save: `3OF5.trySaveTokenToDB` (login flow); `dThN` renew-session success. Delete: `dThN` when the server says the refresh token expired | [observed] |
| temp_blob (Core) | `afi+.insertTempBlob` / `removeTempBlob` | insert / delete | Photo send fails: `Em8I._showLocalMessage` / `_handleMessageFailure` → `processPhotoSendFailed`. User resends: `Em8I._resendMessage` | [observed] |
| catalog_db (Core) | `k/Tv` `saveToDb` / `removeItem` (`setCatalogListFromServer`, `addOrUpdateCatalogItem`, `removeCatalogItem`) | insertMulti(replace) / deleteMulti | `_doGetCatalogListFromServer`; user `_doCreateCatalog` / `_doUpdateCatalog` / `_doRemoveCatalog`; server `_handleCatalogEvent` | [observed] |
| product_db (Core) | `k/Tv` `saveDbProduct` / `removeItem` (`setListProduct`, `addOrUpdateProduct`, `removeProduct`) | insertMulti / deleteMulti | `_doGetProductListFromServer`; `_removeProduct`; `deleteProducts` | [observed] |
| mention (Core) | none | — | **No writer found in these bundles.** The mention list built in `_addMessages` is only put on `ZStorageAddMessagesEvent.setMentions` | [unresolved] |
| image / file / link (**Core**, old flow) | `XS0u.addOrUpdateImagesToConversation` / `addLinksToConversation` / `addFilesToConversation` (via `addMediaToConversationOnly`, `doAddMediaToConversation`, `addMediaToConversation`); `updateFile` / `updateImage` / `updateMediaLink` / `updateMedia` / `updateMessagePhoto`; `deleteMediaItem(V2)` / `deleteImageByMsgId`; `MU8f.g` (old transfer); `37f1._emptyOldMediaStore` | insertMulti / update / delete / deleteMulti | Only when the flag is **off**: incoming / sent media messages (`_addMessages` → `f08i` → `37f1.addMediaToConvOnly` → `XS0u`); file download finishing (`/GXy._onDownloadFileDone` / `_onFilePathUpdated` → `updateFile` / `updateMedia`); old backup import (`37f1._addMediasAtExportImportFlowOldFlow`, `_addMediasFromMessagesWhenBackupOldFlow`); media-view deletes (`VLvn._deleteLinks`, `wlMe._deleteMultiMedia`) | [observed] |
| image / file / link (Core) | `mE25.deleteMessage` (old flow only), `handleDeleteEveryone`, `undoMessage`; `3OF5 Sb.deleteMessageInMediaStore` (old-flow branch) | delete / deleteMulti | Message delete, recall or undo. For `handleDeleteEveryone` / `undoMessage` I saw the Core tables used with no flag check in the lines I read | [observed] |
| image / file / link (**Media**, new flow) | `37f1` (`addMedias`, `addMediaToConvOnly`, `_updateMedia`, `deleteMediasById`, `_emptyNewMediaStore`) through `rBRb` repos; `MU8f.f` → `ma9L.o` (insertMulti optimized) | insertMulti / update / delete | When the flag is **on**: same message-receive and send path via `f08i`; `deleteMediasById` from `mE25.deleteMessage` / `handleDeleteEveryone` / `undoMessage` and `3OF5 Sb.deleteMessageInMediaStore`; old-to-new migration (`rBRb._createStep` → `addMediasFromOldDB` / `deleteMediasFromOldDB`); **always** in the sync-v2 sub-worker (`Cv+n.insertToDb` → `insertMedia`, mobile→PC transfer) | [observed] |
| utils_media (Media) | `WmAY.createOrUpdateFromMedias` / `deleteUtilsMediasByConvId` through the `rXSj` repo | insert-or-update (`createOrUpdate` / `update`) / deleteMulti | After each successful new-flow Media insert (`MU8f.f`, `37f1.addMedias` / `addMediaToConvOnly` / migration); delete on conversation delete (`3OF5` ~70310) | [observed] (the `createOrUpdate` body was not read in full) |
| res, ref (Res) | `IJ+6` FileRes cache (`writeThoughRes` / `writeThoughRef` → worker DB task `WriteRes` / `WriteRef`; `deleteRes` / `deleteRef`; `deleteRefByConvId` (`FindAndDeleteRef`); `updateActionTimeByMessage` (`UpdateRes`); `dispose`) | insert(replace) / insert / delete / update / clear | `writeThoughCacheByMessage` is called from `XS0u._addMessages`, `mE25.replaceE2eeMessage`, `AY7h._importDBFromFile`, `akSd`, and `IJ+6.enableZRes` (`msgType` in `resSupport`); `cleanRefResDBByConvId`, `_processRef(s)` / `_processRes` (cleanup) | [observed] |
| res, ref (Res) | `ouBT.b` → `gogR.SqliteDatabaseImpl` (`TablePath.Res` / `Ref`) `insertMulti` | insertMulti | Sync-v2 sub-worker `Cv+n.insertFilesToResDB` for `MSG_FILE` messages transferred from mobile. `ouBT.a`: no caller found | [observed] |
| meta (Res) | `mE25.deleteMsgInMetaDB` (from `deleteMessageResourceIfExists`); `3OF5 Sb.cleanResourcesOfMessages` | delete / deleteMulti | Message delete (for msgTypes in `Q.c`). **No insert / writer of `Res.Meta` found in these bundles** | deletes [observed]; inserts [unresolved] |
| SyncDownload (Res) | `POdc` DB class (`addSyncDownloadAction`, `update`, `deleteRange`, `deleteActionsByKeys`, `deletePendingActionsBySources`), wrapped by a repository (`receiveDownloadActions`, `onSubmitAction`) | insertMulti / update / deleteMulti | Cross-device "media downloaded" sync: `onInteractMedia` (user opens or downloads media, from `jkDV.handle`); `onReceiveMediaMessage`; `onReceiveActionsFromServer`; `startFetchAll`; `onDownloaded` / `onDownloadError` → update; `startTimer` → `doClean`; `onDeleteActions` / `onDeletePendingActions` | [observed] |

### Caveats
- `dThN`, `3OF5` and `VLvn` are very large merged modules, so enclosing names like `fetchGroupsByIdsV2<new` are the method inside an object literal or class. They are not module names.
- I did not determine which renderer or worker bundle each module runs in. The one exception is `Cv+n`, which I confirmed is in `sync-v2-sub-worker`.
- Caller lists come from method-name searches and may include unrelated methods with the same name. I filtered the obvious ones, for example `GKge.render`'s `this.setGroup`, which is a component method and not `ZStorage`.

---

## Who writes MsgInfo / Reaction / E2EE / Trust / Profile / Preferences tables (static read)

How to read this:
- Module ids are webpack ids in `$S/all/` unless noted.
- `dlsms` means the unsplit bundle `asar/app/pc-dist/lazy/default-login-startup-main-startup.*.js`, which contains module `Z5tB` (TrustStorage repository). Pretty-printed copy: `$S/pretty/dlsms.js`.
- `login-startup` means the unsplit `asar/app/pc-dist/lazy/login-startup.*.js`. Pretty-printed copy: `$S/pretty/loginstartup.js`.
- `fAKS` is a generic helper. Its `addOrUpdate(table, rows)` calls `table.insertMulti`, and its `remove(table, ids)` calls `table.deleteMulti`. That is why the regex missed ConvMsgStatus and UnreadInfo: the handle is passed in as an argument.
- No key values or key derivations are reproduced here.

### MsgInfo DB (schema module IpiK)

| Table (DSL) | Writer module | Class / method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| ConvMsgStatus | RZHG (singleton "[MessageStatus]") via fAKS helper | `_saveToDB` <- `_mergeWithLocal` <- `update()` / `processSeenFromServer()` / `_updateConvStatusFromPoll` | insertMulti (upsert of `{userId: convId, data: {uid: {seen, deliver, lastCheck}}}`) | Server seen/delivered events. dThN `_processChatMessages` (poll/socket batch) takes `statusMap.delivered` and calls `RZHG.update`, and takes `statusMap.seen` and calls `processSeenFromServer`. Before offline sync is done, delivered acks are held in `_pendingAckFromQueue` and flushed in `onDoneOffline`. | [observed] |
| ConvMsgStatus | RZHG | `getStatusForConversation` -> `_getMsgStatusFromServer` (getStatusMsg / getStatusMsgGroup over socket or HTTP) -> `_mergeWithLocal` | insertMulti | A UI read of message status (`getMessageStatus` / `getMetaInfo`, used by rJdt seen-by and the wrvg "Seen / Received" tabs) when the local cache is missing or stale | [observed] |
| **seenUids / deliveredUids** | (n/a) | These fields appear only in the column definitions of the **MsgInfo.MsgInfo** table. At runtime, seen/delivered state per conversation is folded into **ConvMsgStatus.data** (rows above). The per-message seen state is also pushed to the in-memory message store via `T.a.update(msgId, MSG_SEEN)` / `me.a.update` (not a MsgInfo table). | (n/a) | (n/a) | [observed] |
| MsgInfo (table) | no writer found in these bundles | Only appears in schema definitions (IpiK, 3OF5, main.js, preload-shared-worker.js). Nothing uses a `MsgInfo.MsgInfo` handle anywhere in all/, mods/ or asar/. | (n/a) | (n/a) | [unresolved] |
| Quotes | no writer found in these bundles | schema only | (n/a) | (n/a) | [unresolved] |
| ThreadMsg | no writer found in these bundles | schema only | (n/a) | (n/a) | [unresolved] |
| ThreadHis | no writer found in these bundles | schema only | (n/a) | (n/a) | [unresolved] |
| UnreadInfo (`unreadInfo`) | fAKS `setUnreadPoint` <- 1Abx `_saveUnreadPoint` | Unread-point manager (`_holdConverUnread`) | insertMulti | A 10-minute flush timer, only if `update()` changed something. `update()` is called by dThN (server `clearUnreads` / last-seen, using `lastMsgId`) and by Em8I (after the user's own E2EE message is sent, clearing unread). On `beforeunload` the data goes to localStorage instead (XS0u), not to the DB. | [observed] |
| MsgUrgency | fAKS `addOrUpdateImportant` / `remove` / `removeUrgencyMsgByToUid` <- h5Sw `_doDbTask` | Important/urgent-message manager | insertMulti / deleteMulti / getAllKey+deleteMulti | `receiveImportantMessage` (an incoming urgent message), `onRemoveImportantMessage`, `onRemoveConversation`. A retry timer re-runs failed tasks. | [observed] |
| TTLItem | Ceyj (DI singleton TTL repo) `_safePut` / `putMsgs`, `deletes` | (n/a) | insert{replace} / deleteMulti | Cv+n `insertToDb` -> `insertTTL` (sync worker writing messages with ttl>0). s2Ee `_scheduleNextPruneByMsgs` (disappearing-message scheduler) and its `_handleDelete` on message modify/delete. | [observed] |

### Reaction DB (pRxM)

| Table | Writer | Method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| reaction | d/7P <- ofhN (reaction manager) | `updateMsgReaction` / `deleteReactions` from `_saveCacheToDbAndRemove`, `_saveCacheToDbAndMarkAsNotUpdate` | insertMulti{replace} / deleteMulti | The in-memory reaction cache is flushed on a schedule (`_scheduleSaveCacheToDb`), on queue overflow, and on `forceClearCacheAndSaveToDb` | [observed] |
| reaction | 3OF5 | `cleanResourcesOfMessages` -> `deleteReactions` | deleteMulti | Messages deleted or cleaned up | [observed] |
| reaction (`deleteReaction`) | d/7P | `deleteReaction` | delete | no caller found | [unresolved] |
| unread_react | d/7P <- ofhN | `updateUnreadReact` (`callNotify`) / `deleteUnreadReact` (`clearUnreadReact`) | insert{replace} / delete | An incoming reaction notification on the user's message, or the user clearing reaction-unread for a message | [observed] |
| live_emoji | d/7P (`getLiveEmoji` seeds defaults) / ofhN `checkIcon` -> `updateLiveEmoji` | (n/a) | insertMulti / insert{replace} | First read with an empty table (defaults), or a new reaction icon type seen | [observed] |
| effect_res | d/7P `updateEffect` <- zq+o `genReactEffectResource` | (n/a) | insert{replace} | A reaction-effect resource has been generated or downloaded | [observed] |

### E2EE tables in Core DB (Signal-style store)

Writer methods live in XS0u. The callers are the E2EE store/session classes in GpwQ.

| Table | XS0u method(s) | GpwQ caller(s) | Op | Trigger | Tag |
|---|---|---|---|---|---|
| e2ee_session (Core.E2eeSession) | addSessionE2ee, removeSessionE2ee, removeMultiSessionE2ee, clearSessionE2eeStore | storeSessionToDB / storeBatchingSessionToDB / storeSessionAndBackupToDB (from `storeSession`); removeSessionFromDB; group sender-key store `storeSenderKeyToDB` / `storeMultiSenderKeyToDB` / `deleteSenderKeyFromDB` / `deleteMultiSenderKeyFromDB`; clearE2eeDB | insert / insertMulti / delete / deleteMulti / clear | A pairwise session or sender key is created or updated while building, encrypting or decrypting sessions. clearE2eeDB runs on `clearData` (E2EE reset) | [observed] |
| e2ee_deciphered (Core.E2eeDeciphered) | addSessionE2eeWithBackup / WithMultiBackup (runTransactionV2 [E2eeSession, E2eeDeciphered]) | storeSessionAndBackupToDB / storeBatchingSessionToDB | insert / insertMulti (in a transaction with the session) | Decrypting a message stores the session and the backup record atomically | [observed] |
| e2ee_deciphered | GpwQ direct `Core.E2eeDeciphered.deleteMulti` / `findAndDelete` | `checkCleanDeciphered` (from getCollection / checkCleanOutdated) | deleteMulti / findAndDelete | Periodic cleanup of outdated backups | [observed] |
| e2ee_prekey (Core.E2eePrekey) | addKeyE2ee, removeKeyE2ee, removeOPKeysByRegId, clearKeyE2eeStore | Prekey store `storeKey`, `removeKey`, `deleteKeysFromDb`, `checkCleanOldKeys`, `getKeyFromOldDbAndMigrate`, clearE2eeDB | insertMulti / delete / deleteMulti / clear | One-time prekeys are generated or uploaded, a prekey is consumed, old keys are cleaned up, legacy keys are migrated | [observed] |
| e2ee_signed_prekey | addSignedPreKeyE2ee (removeSignedPreKeyE2ee has no caller) | `storeKey`, `getKeyFromOldDbAndMigrate` | insert | Signed prekey rotated or migrated | [observed] |
| e2ee_identity | addIdentityKeyE2ee (removeIdentityKeyE2ee has no caller) | `storeKey`, `getKeyFromOldDbAndMigrate` | insert | Local identity key record is created or migrated (stored; value not inspected) | [observed] |
| e2ee_group (Core.E2eeGroup) | updateGroupSessionE2ee, removeGroupSessionE2ee | Group session `syncDataToStorage`, `syncPairwisesDataToStorage`, `syncToDb`, `reset` | insert / delete | Group E2EE session state changes, or a group session is reset | [observed] |
| e2ee_meta (Core.E2eeMeta, legacy) | XS0u addMetaE2ee / removeMetaE2ee / clearMetaE2eeStore exist | **no callers found**. GpwQ only reads it (`getAll`) in `migrateE2eeMetadataV2` to copy into E2ee.E2eeMeta | (n/a) | Legacy, read only for the migration | [observed: no live writer] |
| e2ee_hash (Core.E2eeHash) | nMSs repo class (`super("Core","E2eeHash",...)`, string-keyed base repo) `add` / `addMulti` / `deleteAfterUse` / `deleteInvalidHash` | Em8I chat-box-controller `saveE2eeHash(clientId)` | insert{skipExisted} / delete / deleteMatch | The user's E2EE message gets its sent status. Hashes older than TIMEOUT_RESEND_V3 are pruned | [observed] |

### E2ee DB (FQ71: e2ee_metadata, e2ee_registration, device_list)

| Table | Writer | Method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| e2ee_metadata (E2ee.E2eeMeta) | GpwQ `MetadataRepository` (DI) `upsert` / `delete` / `deleteAll` | MetadataStorageService `updateMeta` (from setError, resetError, autoUpgradeE2ee, buildSession(AllDevices), initSessionWith, handleEnableE2ee, handleDeleteKey, processInitSessionPayload, markStaleDevice, onReceiveAckInitFailed, handleAckMessage, setEnableE2ee, disableE2eeMessaging, loadSession); `mergeMetaListFromServer` (initializeAsync / retryInitialize / getListAndMergeStale); `deleteMeta`; `clearAllMeta` (clearE2eeDB); `MetadataMigrationer.migrateE2eeMetadataV2` (first init below the milestone version) | insert / insertMulti / delete / clear | Per-peer E2EE state changes: enable/disable, session init, ack, errors, stale device. Also the server enabled-list merge at startup | [observed] |
| e2ee_registration | GpwQ `RegistrationRepository` `upsert` / `delete` | RegistrationStorageService `updateLocalRegistrationId` (from `storeIkAndId`), `addOldRegistrationId`, `removeOldRegistrationIds`, `clearLocalRegistrationId` (clearE2eeDB); `RegistrationMigrationer.migrateRegistrationV2` | insert / insertMulti / delete | Local E2EE registration created (identity and registration id stored), old reg ids rotated, E2EE reset, one-time migration | [observed] |
| device_list | Z5tB (dlsms) `DeviceList.upsert` -> `E2ee.DeviceList.insert({uid, devices})` | 3OF5 trusted-device service: `init`, `processDeviceListFromServer` (from `getTrustedDeviceList` and the device-list push), `migrateDeviceListAfterLink` | insert | The server sends a new or verified device list, or the first init after linking | [observed] |

### Trust DB (ex88)

| Table | Writer | Method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| trust_identity | Z5tB (dlsms) `addNewIdentityAndUpdateLinkHistory` (runTransactionV2 [TrustIdentity, LinkHistory]) | dlsms TrustStorage `saveNewDeviceLink` <- login-startup `completeDeviceLink` | insert (in a transaction) | QR device-linking completes and the device list is verified ("saving to DB") | [observed] |
| trust_identity | Z5tB `TrustedIdentity.update` / `deleteByUid` | 3OF5 `init`, `processDeviceListFromServer`, `migrateDeviceListAfterLink` (verified ts), `revoke` (status, from `onUntrustedDeviceList` / kickout); login-startup `createLinkingState` (deletes on relink key mismatch) | update / delete | Device list re-verified, trust revoked, invalid relink state | [observed] |
| link_history | Z5tB `addNewIdentityAndUpdateLinkHistory` (insert); `LinkHistory.deleteByMasterId` / `deleteMultiByUid` | login-startup `completeDeviceLink`; `createLinkingState` (decipher failure or key mismatch); `deleteLinkHistoryByUid` / `ByMasterId` (QR flow cleanup) | insert / delete / findAndDelete | Linking succeeded, failed or was cleaned up | [observed] |
| enclave_root | no writer found in these bundles | schema only (no `Trust.EnclaveRoot` handle anywhere) | (n/a) | (n/a) | [unresolved] |
| enclave_keyring | no writer found in these bundles | schema only | (n/a) | (n/a) | [unresolved] |
| (mods/trust) | The trust-worker bundle does WASM crypto (verifyDeviceList, linking proofs). Its only `insert` is a Sentry offline-event queue (MZrX). It makes no DB writes | (n/a) | (n/a) | (n/a) | [observed] |

### Profile DB (EOdZ)

| Table | Writer | Method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| alias | W7LR static `R.saveAll` (via `R.migrate`) | `migrateAliasToProfileDB` / `saveAliasToProfileDB` | insertMulti{replace} | One-time migration of the localStorage alias cache into ProfileDB. **No call site found** for either wrapper method in any bundle | [unresolved trigger] |

### Preferences DB (7hp0)

| Table | Writer | Method | Op | Trigger | Tag |
|---|---|---|---|---|---|
| ai_translation_settings | 3OF5 table adapter (DI port "ai-translation.storage.settings-table-port") `put` / `delete` / `clear` | settings store `write` -> `writeRows`, `clear` (sync key "ai-translation-settings-sync") | insertMulti{replace} / deleteMulti / clear | AI-translation per-conversation settings change or settings sync | [observed; upstream UI caller not traced] |
| ai_translation_consent | 3OF5 adapter (port "ai-translation.storage.consent-table-port") `put` / `delete` | `saveConsent` / `removeConsent` | insert{replace} / delete | The user grants or revokes AI-translation consent | [observed] |
| reminder_extra | TKik ("[ReminderExtra]") | migrate-from-localStorage (insertMulti), patch fn `k` (exported `e`) insert{replace}, prune fn `B` (exported `f`) deleteMulti | insertMulti / insert / deleteMulti | ylZ2 patches when a reminder carries client-only extras (onlyMe / repeatRule / lastRemindAt / deletedAt / creatorId). A 60-second prune timer in 3OF5. One-time migration of old keys | [observed] |

---

## Infra DB writers — Storage, SecureLocalstorage, Qos, ZLog, Search, ftsm, Meta/partition_key, DBState/data_transform, Migrate

Static code reading only. No ZaloData files opened. No key values shown. Module ids refer to `$S/all/<id>.js`; bundle names refer to `$S/asar/app/...`.

### Storage DB (schema 4IGy, shared/non-session)

| Table | Writer (module / class.method) | Op | Trigger | Tag |
|---|---|---|---|---|
| cocos-res | `OjsN`, anonymous singleton `l.writeToStore` (called from `A.fetchData` when the cache misses) | `Storage.CocosRes.insert({path,data},{replace})`; `delete` of the oldest entry once more than 20 are cached | A Cocos2d animation or effect resource is fetched over HTTP the first time (`loadResources` → `fetchData`). Used for full-screen message effects via `fetchEffectInfoFromEffectId` (zip URL), not reactions | [observed] |
| info-cache | `ej3F` class `o`, a DB-backed localStorage shim (export `b`). `__doFlush` → `Storage.runTransactionV2([store], insertMulti / deleteMulti)` | insertMulti/deleteMulti, debounced 5 s | Any `setItem*` call on export `b`. Real callers: **DiYL** (anonymous user-info singleton) `_setDnameAndAvatar` ← `setInfoToCache` from **JWY6** (friend/profile manager, on profile, zaloName or avatar change and `setMiniInfo`); **13iL** `RetryHandler._flushToDB` (key `zretry_v1`, 2 s debounce); **up7g** text-editor file store (`/text-editor/...` paths: set/delete); **Isgm** popupManage redux middleware (`setSecureItemForCurrentUser` on `_fetchSucceed`/`_serverNotified`). The shim also writes on **read**: `getItem*` copies any legacy `window.localStorage` value into the DB, and so does `_loadDataToMem` in the render bundle | [observed] |
| friend-blocked | Same `ej3F` shim (export `a`). Called by `DiYL._saveUidsFrBlocked` (key `z_uids_bl`) from `updateFrBlockedServer` / `addUidFriendsBlocked` / `removeUidFriendBlocked` | insertMulti/deleteMulti (5 s debounce) | **No caller found** for those three DiYL methods in `all/`, `pc-dist`, `main-dist` (definitions only). The only live write paths are the shim's legacy-localStorage copy in `loadFrBlockedStorage` → `getItemForCurrentUser`, and bulk cleanup (below). `_removeFrBlockedDB` throws "'z_bl' … no longer in-use" | [observed] (writer dead) / trigger [unresolved] |
| retry-cache | `ej3F` shim export `c` | — | **No writer found.** None of ej3F's importers (13iL, DiYL, Isgm, up7g) uses export `c`. Only bulk cleanup touches it | [observed] |
| db-stchecksum | `CAYU` anonymous singleton ("ChecksumCached"). `addToCache` → `_update` → `_flushDb` → `_flushData` → `Storage.runTransactionV2([StChecksum], insertMulti + deleteMulti)` | insertMulti/deleteMulti, flush debounced 20 min (`d=12e5`) | After a file upload succeeds (`Aoo2` file-based message stage 1, `POak` sendFile path), the checksum → uploaded URL mapping is cached for dedupe. Gated by the `md5CacheExpiration` config | [observed] |
| (all four Storage tables + AsyncStore) | `SWKE` `cleanupAsyncLocalStorageMatchConditions` (deleteMulti) and `clearAsyncLocalStorage` (clear) | deleteMulti / clear | Logout data-cleanup in `X4fA` (scopes: shared keys / current user / ALL), plus a deprecated-key cleanup in `igA5` | [observed] |

### SecureLocalstorage DB (schema rdC+)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| async-store | `igA5` (authenticating localStorage singleton): `setItemPlainAsync` / `setItemAsync` / `setItemForCurrentUserAsync` / `setSecureItemForCurrentUserAsync` and the matching `remove*Async` | insert(replace) / delete / deleteMulti | Feature code that persists async KV. Call sites: `3OF5` (23: OA config, last-online ts, transfer-msg banner/state, AI-sticker repo, sync SLS keys), `7Omg`, `b80M` (counter), `GpwQ` (`E2EE_DB_VERSION`), `herD` (user-activity shards), `IJ+6` (meta config), `ILT/` (backup data), `jkI4`, `rBRb` (migration state, job summaries), `s7Ap`, `Zb+t` (announcement/reminder), `3NFW`, `Kfp5` (moves legacy localStorage keys into AsyncStore, then removes them from localStorage) | [observed] |
| async-store | `gKKG` class `o` (sync-v2 request context): `syncContext` / `syncScope` insert(replace); `clearScope` / static `clearContext` delete | insert/delete | Sync v2 controller: on init and per processed block. `3OF5` calls `cleanupSyncV2Storage` → `clearContext` | [observed] |
| async-store | `0/DH` ErrorAnomaly (wss socket logger): `addError` → `this.DB.insert({key:"sock_anomaly"})` | insert | Every socket error code is recorded (last 100 kept); `onStart` adds code 0 | [observed] |
| async-store | `TKik` ReminderExtra migration | deleteMulti | One-shot migration of the old `rmd_x_*` keys into `Preferences.ReminderExtra`, followed by deletion of the old keys | [observed] |

### Qos DB (schema d04y, shared)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| qoslogv2 | `v3Dh` QoS singleton `D`: `_log` → `this.db.add(Qos.Qoslogv2, cmds)` | insert | `logTimer` interval (`qosSetting.logInterval`) and `flush()`. It also calls `_send()` once `numberLogSubmit` is reached | [observed] |
| qoslogv2 | `v3Dh._send` | updateMulti (stamp `requestId`), then deleteByKeys after upload | `submitWatchTimer` (`minTimeSubmit`, first run after a random 5–35 min delay) | [observed] |
| qoslogv2 | `v3Dh` config init | deleteByKeys on rows with `ts` older than `dataExpiredTime` | When the QoS config is applied at startup or login | [observed] |
| actionlog | — | — | **No writer found.** The schema exists, but nothing references `Qos.Actionlog` (`logAction` callers such as `26hc`/`seXn` do not write it) | [observed] |

### ZLog DB (schema pP8i: metas, modules, pages)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| metas / modules / pages | — | — | **No DAL writer found** in `all/`, `pc-dist`, or `main-dist`. These names appear only in the schema and the DB registry (`ycTR`, `+ExH`). `main.js` has a zlog class with `metas{current,ss,startups}`, but it writes to **files** (`writeDataAt(metaName)` under `ZLOG_DIR`), not to this DB | [observed] no writer |

### Search DB (schema b3Jv)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| idx_queue | `19h1` class `A` (search index queue): `push` → `Search.IdxQueue.insertMulti`; `processQueue` → `deleteMulti` after handing rows to `executeMessageDbData` | insertMulti/deleteMulti | `pc-dist/shared-worker` msg-sync importer (`indexSearch` with `meta.queueIndexSearch` during **restoreMessages / restoreConversations / backup import**). In the renderer (`R5gT`), `resumeIdx` is stubbed: "resumeIdx canceled -> stop use idx queue!" | [observed] |
| stcont / stidx / stkw | `R5gT` class `H`: `doRemoveIDBByDrop` → `Search.deleteThisDatabase()` | drop DB | Only when a legacy IndexedDB `sidx_<uid>` exists (one time; the flag is stored as `sidx_rm`). No insert writer found. `XS0u` only counts StCont | [observed] |

### ftsm_<uid>.db (FTS5 message search, outside the DAL)

| Object | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| `searchIndex` FTS5 virtual table (msgId, content, msgKey, msgType, ts, fromUid) | `main-dist/preload-shared-worker.js` singleton `O`, exposed as `window.$zsqlite` via contextBridge: `openDb` (creates `ftsm_<uid>.db`, SQLCipher `PRAGMA key` from `createKey(...)`, WAL), `writev2` / `handleWriteV2` / `handleWriteMultiple` / `write` (INSERT), `deleteRow` / `deleteRows` (DELETE), `_removeDuplicate` | insert/delete | Called from `pc-dist/shared-worker` "dbtask manager" (`c8uc`): act `PRE_DATA` → `writev2` (bulk mode when `recover`); `DELETE_DATA` → `deleteRows(V1/V2)`. Acts are posted by the renderer search manager `R5gT` (`executeMessageDbData` on new or loaded messages) | [observed] |

### Meta DB (owner of partition_key; schema `+iAT`, session-scoped, SQLite partition naming `[byUser, "Meta"]`, IDB `mt<user>`)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| partition_key | `hRcX` DAL query engine (`computePartitionKey` and the update-query hook) via `internalData.getValue().Meta.PartitionKey` | insert / insert(replace) / insertMulti | Internal to the DAL. Fires on any insert, insertMulti, or update to a table that `doesUsePartitionTable` (it records the primary-key → partition mapping) | [observed] |

### DBState DB (owner of data_transform; schema `K5Y3`, non-session, SQLite partition naming `["Encrypt","DBState"]`, IDB `zdbstate`)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| data_transform | `8gV8` class `v` (transform state, via `I.create`): `flush()` → `DBState.DataTransform.insert(state,{replace})` | insert(replace) | Called from `commitChange` / `markStateAsRunning` / `markStateAsFinished` / `upVersionTo`. Used by the `9jfX` field-encryption transformer (sensitive-field encrypt/decrypt on read/write) and the `3OF5` dbDataTransform "migrater" (batch re-encryption, gapTime 200 ms, batch 100) | [observed] |

### Migrate DBs (main-dist/preload-sqlite.js only; the SQLite browser window)

| DB / table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| Migrate/Changes → `history` | `No` (DB-action history manager, logger `sqlDataMigration/history`): `li(session, bi, yi, …)` insert; `fi(…)` delete after the ack | insert/delete | During the IDB→SQLite migration, each DB write is logged as a history row and deleted when the flush-changes phase acknowledges it | [observed] |
| Migrate/Subjects → `Common`, `kv`, `<userId>` | `Ki` (KV: setItem/ForCurrentUser, removeItem), `Yi` (subject storage: put/putMulti/delete/clear), `Gi` (status); wired in `Ji` | insert/delete/clear | Migration subject manager phases `copy-data` (`Ro`), `flush-changes` (`Po`), and PROMOTE persist per-table checkpoint, status, and progress. Shared subjects: `["Qos","Storage","SecureLocalstorage"]` | [observed] |
| database-config.json | — | — | **Not found** in `main-dist`, `pc-dist`, or `pc-dist/lazy` | [unresolved] |

### Plain → SQLCipher conversion (`sqlcipher_export`)

| Writer | Op | Trigger | Tag |
|---|---|---|---|
| `preload-sqlite.js` / `utility-process-sqlite.js`: `gn` ("db-encryption" controller) → `fn.run` → `createCipherDB` (ATTACH … `sqlcipher_export`, copies `user_version`) → `switchToCipherDB` (rename original to `_depreated`, rename `_cipher` to the original name) | Rewrites the whole DB file | Started by the remote encryption config. The `nn` state class builds the queue only from `DBRoot/<userId>/**.db` (`buildUserState`). **`buildSharedState()` is empty**, so shared DBs are never queued. This is consistent with Storage, Qos, and SecureLocalstorage (and Trust) being plain on disk | [observed] (code); that it explains the disk state is an inference |

---


## Core message and conversation continuation (2026-11-12)

| Table | Writer | Op | Trigger | Tag |
|---|---|---|---|---|
| message | `Em8I._handleMessageFailure → XS0u.addFailedMessage → addLocalMessage` | insert; optional old-id delete in its transaction | Ordinary send failure: fresh local id, `MSG_FAIL`, resend metadata. The preceding temp delete in the failure callback is separate. Cancellation, invalid-group and recognized error-info branches differ | [observed] |
| message | `Em8I._generateErrorMessageInfo → XS0u.addErrorMessage → addLocalMessage`; `_createEventMessage → addLocalMessage` | insert | Recognized 1:1 server errors: local `MSG_SENT` copy marked `isErrorInfo`, plus explanatory event/info path | [observed] |
| conversation | `3OF5` conversation manager `onReceiveNewMessages / mergeConv / updateInDB → TeMN.addOrUpdate` | `Core.Conversation.insert` | Local temp/failed/error insertion; received batch; direct E2EE success update. Filtered persistent columns and conditional merge rules are in [the continuation evidence](zalo-send-conversation-evidence.md). Persistence is separate from message writes | [observed] |
| message | `CdmT.gl / El / Rl → wl IMPORT_MESSAGE → Cv+n.T.insertMessage → gogR` | `insertMulti` grouped by `toUid`, `replace:false`, `optimized:true` | Phone range/preview-recent import; distinct from `XS0u._addMessages`; partial failed IDs alone do not set `batchLost` | [observed] |
| message (`status`) | `dThN._processUpdatedStatusMessages`; `RZHG.updateSeenStatusForConversation → XS0u.updateMessage` | update selected `status` attribute in conversation partition | Inbound delivered/seen status pushes 502/522 and seen watermark processing; outgoing HTTP receipt alone does not cause this write | [observed] |

See [receipt/import evidence](zalo-sync-receipts-evidence.md) for caller anchors, source identities and non-atomic secondary-write/error behavior.
