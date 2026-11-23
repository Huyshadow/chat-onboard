# Telegram Desktop v7.4.4: message ordering, update sync, read receipts

Source: `/Users/lap15231/Desktop/Onboarding_Project/tdesktop-v7.4.4/Telegram/SourceFiles` (paths below are relative to it).
Binary: `/Applications/Telegram.app`, strings dump `strings.txt` in this folder.
Date: 2026-11-19. Read-only investigation.

## Plain-words summary

The **server** decides the order. It gives every message a per-chat, increasing message id, and once a chat is loaded from the server it is shown in id order. On screen, though, the live chat just **adds things to the bottom in the order they arrive**. Your pending message goes to the bottom right away. Incoming messages that arrive while it is still in flight go **below** it. When the server id comes back, the message keeps its place on screen and only its id and icon change. It moves to its "true" position only when that part of the history is loaded again from the server.

The client does not keep a per-chat sequence. Sync uses one global counter, `pts`, for private chats and basic groups, plus `qts` and `seq`, and a separate `pts` for each channel or supergroup. Each update says "my pts is N and I cover `pts_count` events". If the numbers don't line up, the client waits 1 second for the missing pieces, then calls `updates.getDifference` (or `updates.getChannelDifference`) and the server replays what was missed.

Receipts have only two states after sending. One check means the server has the message. Two checks mean the other side's `read_outbox_max_id` is at or above this message's id. There is no "delivered to device" tick. The exact read time (`outboxReadDate`) is fetched only when you open the "seen" menu.

**Reliability / time / concurrency (for the Zalo comparison):**
- **Who assigns order:** the server, through the message id (and pts for the event stream). The client's local id (`StartClientMsgId` + counter, a negative range) is only a temporary key. The client never sorts by it against server ids.
- **Display clock:** a pending message is stamped with `base::unixtime::now()`. That is the device clock **corrected to server time** with an offset learned from MTProto traffic. The client **keeps this date even after the send succeeds** (`// ignore real date`). Incoming messages show the server's `date`.
- **Clock skew:** mostly cancelled out by the server-time offset (`correctUnixtimeWithBadLocal` / `correctUnixtimeByFastRequest`). Leftover skew only affects (a) the time label on your own message until the next reload, and (b) where an *unsent* message is slotted when history is rebuilt or merged (by date). It never changes the server order.
- **Two devices of the same user sending at once:** nothing is reconciled on the client. Each device sends its own `random_id`. The server orders by id. Device A sees B's message as a normal `updateNewMessage` with `out` set, added to the bottom in arrival order. So the two devices can show a different order until a reload. Sends from **one** device are serialized with MTProto `invokeAfterMsg` (`afterRequest(history->sendRequestId)`), so one device's messages reach the server in the order they were typed.

---

## 1. Ordering inside a chat

### 1.1 Id spaces
- `data/data_msg_id.h:84-86`: `StartClientMsgId = 0x01 - (1<<58)`, a 2^31-wide **negative** range for local (pending) ids. `IsServerMsgId(id)` = `0 < id < ServerMaxMsgId (1<<56)` (`:136`).
- `data/data_session.cpp:3472-3476` `Session::nextLocalMessageId()` just increments `_localMessageIdCounter` (`data/data_session.h:1268`).
- `apiwrap.cpp:4166-4187` (and `:4612-4619`, `:4844-4849`, `:5147-5148`): every send makes `randomId = base::RandomValue<uint64>()` and a local id, then calls `registerMessageRandomId(randomId, localId)`.
- `history/history_item.cpp:1030-1031`: an item with a client id registers itself as a "client-side message" of the History.

### 1.2 Main chat view (History blocks): append in arrival order
- `history/history.cpp:921-928` `addNewLocalMessage` → `addNewItem(item, true)` (`:860`) → `addNewToBack` (`:1100`) → `addItemToBlock` (`:1861`), which does `block->messages.push_back(...)`. **No sorting.** Whatever arrives is put at the bottom.
- An incoming message: `api/api_updates.cpp:1323-1340` `applyUpdateNoPtsCheck(updateNewMessage)` → `Session::addNewMessage` (`data/data_session.cpp:3617`) → `History::addNewMessage` (`history/history.cpp:669`) → the same `addNewItem` / `addNewToBack`. So an incoming message that arrives while your send is in flight is placed **below** your pending bubble.
- If the bottom of the history isn't loaded (`!loadedAtBottom()`), the item only becomes the chat-list `lastMessage` and isn't put into the blocks (`history.cpp:885-891`).

### 1.3 Server id arrives: the id is swapped in place, the view is not moved
- Short path (text sent to a private chat): `api_updates.cpp:1601-1630` `updateShortSentMessage` → builds `updateMessageID(id, randomId)` (`:1622`, comment `// ignore real date`) → `item->applySentMessage(text, d, wasAlready)` (`history_item.cpp:2958`). That updates content and TTL. It **does not touch `_date`**.
- Full path: `feedUpdate(updateMessageID)` `api_updates.cpp:1687-1755`. It looks up the local item through `messageIdByRandomId`. If another item already holds the server id and the local item has no view, the local item is destroyed (`:1720-1727`). Otherwise `local->setRealId(newId)` (`:1736`).
- `history_item.cpp:3380-3409` `setRealId`: swaps the id, clears `BeingSent|Local`, unregisters it as client-side, and calls `notifyItemIdChange` plus a repaint. **No block reordering.**
- The `updateNewMessage` that follows for our own message → `Session::updateExistingMessage` (`data_session.cpp:3070-3085`). It finds the item by the new id and calls `applySentMessage(MTPDmessage)` (`history_item.cpp:2849+`). That function also does **not** assign `_date`. It returns true while the item has a view, so the message is "already in blocks" and isn't re-added (`api_updates.cpp:1328-1331`).
- Sends from one device are serialized: `data/data_histories.cpp:1203-1225` `sendPreparedMessage` chains each send with `.afterRequest(history->sendRequestId)`. That becomes MTProto `invokeAfterMsg` (`mtproto/session_private.cpp:126`). A reply to a message that is still sending is held in `_delayedByReplyTarget` until the target has a server id (`data_histories.cpp:1188-1201`, `checkReplyTargetSent` `:1268`).

### 1.4 When the "true" (server) order reappears
- `history.cpp:645-668` `createItems(slice)` uses `detachExistingItem = true`, and `createItem` (`:612-627`) detaches an existing view with `removeMainView(Detached)`. A server slice from `getHistory` (sorted by id) therefore re-places the item **at its server-id position**. The jump happens on reload, scroll-away-and-back, or restart, not live.
- `history.cpp:1903-1925` `addOlderSlice` drops a stale "newest" slice so the block order stays sorted by id ("WHY:" comment at `:1910`).
- Pending messages (client ids) are not in server slices. `checkLocalMessages` (`history.cpp:4258-4282`) puts them back with `insertMessageToBlocks` (`:4230-4256`), **by date**, after the last item whose `date <= itemDate`. So the corrected local clock decides where an unsent or failed message sits after a rebuild.
- List-widget views (topics, replies, saved sublists): the server slice is sorted by id, then `RepliesList::appendClientSideMessages` (`data/data_replies_list.cpp:231-283`) merges pending items **by date**, placed after server ids with the same date. `MessagePosition::operator<` is `(date, fullId)` (`data/data_messages.h:18-33`).
- Chat list order: `DialogPosFromDate(date) = (date<<32) | ++shift` (`dialogs/dialogs_entry.cpp:37-42`). Chats are ordered by last-message date, with a tie-break counter.

## 2. Update stream: pts / qts / seq, gaps, difference

### 2.1 State
- `Api::Updates` keeps `_ptsWaiter` (common pts), `_updatesDate`, `_updatesQts`, `_updatesSeq` (`api_updates.cpp:240-246`, `setState` `:363-394`).
- Each channel has its own pts (`ChannelData::ptsUpdateAndApply`, used at `api_updates.cpp:1676-1682`).

### 2.2 pts gap detection (`data/data_pts_waiter.cpp`)
- `updated(...)` (`:81-120`): while a difference is being requested, the update is accepted and skipped. `pts <= _good && count > 0` means a duplicate and is dropped.
- `check()` (`:170-190`): `_last = max(_last, pts)` and `_count += count`.
  - `_last == _count` → no gap, and `_good = _last`.
  - `_last < _count` → wait 1 ms.
  - Otherwise there is a gap → `setWaitingForSkipped(channel, kWaitForSkippedTimeout = 1000 ms)` (`data_pts_waiter.h`). The out-of-order update is queued in `_updateQueue` / `_updatesQueue`, keyed by pts.
- Once the gap fills, `applySkippedUpdates` (`:48-72`) replays the queue in pts order through `applyUpdateNoPtsCheck` / `applyUpdatesNoPtsCheck`.
- If the 1 s timer fires first: `ptsWaiterStartTimerFor` → `getDifferenceByPts` (`api_updates.cpp:576-579`, `:638-663`) → `getDifference()` (common) or `getChannelDifference(channel, PtsGapOrShortPoll)`.

### 2.3 seq gaps (the `updates` / `updatesCombined` containers)
- `api_updates.cpp:1524-1560`: if `seq <= _updatesSeq`, the container is dropped. If `seq > _updatesSeq + 1`, it is stored in `_bySeqUpdates` and a 1 s `_bySeqTimer` is started, which calls `getDifference()` (`:242`). `setState` (`:372-392`) drains `_bySeqUpdates` in order.

### 2.4 getDifference (common box)
- `getDifference()` `api_updates.cpp:695-723`: sets `_ptsWaiter.setRequesting(true)` and clears the seq buffer, then sends `updates.getDifference(pts, date, qts)`.
- While it's in flight, live pushes are ignored except group-call updates (`mtpUpdateReceived` `:900-910`).
- `differenceDone` (`:492-528`):
  - `differenceEmpty` → update date/seq.
  - `differenceSlice` → apply it, set the intermediate state, and **loop** `getDifference()`.
  - `difference` → apply it, then `stateDone`.
  - `differenceTooLong` → only logged ("not supported by Telegram Desktop").
- `feedDifference` (`:616-628`): `updateMessageID`s are applied **first** (`feedMessageIds`), then `new_messages`, then the other updates with message ids skipped. This lets pending local messages get their server ids before the same messages arrive as "new".
- Triggers:
  - a new MTProto session (`mtpNewSessionCreated` `:892-897`)
  - `updatesTooLong` (`:1635`)
  - an unknown peer in an update (`:1650-1657`)
  - pts/seq gap timers
  - retry after a failure (`getDifferenceAfterFail` `:665`)
  - no updates for 60 s → ping only (`kNoUpdatesTimeout` `:91`, `checkLastUpdate` `:294`)

### 2.5 Channel difference
- `getChannelDifference` (`:725-764`): `updates.getChannelDifference(channel, pts, limit=100)`, with `force` set when there is a gap. It also runs as **short polling** for the open channel: `addActiveChat` (`:766-790`) arms a 1 s wait (`kWaitForChannelGetDifference` `:88`), then uses the server's `timeout` (`:442-446`).
- `channelDifferenceDone` (`:396-451`):
  - `channelDifferenceTooLong` → `setNotLoadedAtBottom()` + `requestChannelRangeDifference` (re-checks the loaded id range `:797-890`) + apply the dialog.
  - Not `final` → loop.
- Common updates for a channel are skipped while that channel's difference is in flight (`:1676-1680`).
- `updateChannelTooLong` triggers a channel difference when the server's pts is ahead (`:2563-2570`).

## 3. Delivery and read receipts

- **Pending:** `BeingSent` flag → clock icon. Failure: `sendFailed()` sets `SendingFailed` (`history_item.cpp:4621-4629`). In the bottom info, `isSending() || hasFailed()` → `Flag::Sending` (`history/view/history_view_bottom_info.cpp:720-721`), so a failed message also shows the sending-state icon there. The dialogs row does the same (`dialogs/ui/dialogs_layout.cpp:841-856`).
- **Single vs double check:** `bottom_info.cpp:282-293`: Sending → clock; `unread` → `historySentIcon` (one check); otherwise `historyReceivedIcon` (two checks). `unread` comes from `elementShownUnread` → `item->unread(history)` (`history/history_inner_widget.cpp:292-294`). That calls `History::isServerSideUnread` (`history.cpp:3510-3516`): an outgoing item is unread while `id >= _outboxReadBefore`. A server id alone gives one check. There is no separate "delivered" state.
- **Where `_outboxReadBefore` comes from:**
  - `updateReadHistoryOutbox` / `updateReadChannelOutbox` (pts-checked at `api_updates.cpp:1873-1876`, applied at `:1389-1399` and `:1890-1900`) → `History::outboxRead(max_id)` (`history.cpp:2312-2323`) → `setOutboxReadTill` with **max-accumulate only** (`:3833-3839`).
  - The dialog's `read_outbox_max_id` when dialogs load.
- **Exceptions:** messages to yourself are always read. Outgoing posts in broadcast channels and to bots are never "unread", so they always show two checks (`history_item.cpp:4641-4667`).
- **Exact read time:** fetched lazily, only when you open the context menu. `messages.getOutboxReadDate(user, msg_id)` (`api/api_who_reacted.cpp:288-313`). It needs `WhoReadExists`: the message is read, the peer is not a bot/self/service account, the peer hasn't set `readDatesPrivate`, and the message is within `pm_read_date_expire_period` (`:728-760`). The errors `YOUR_PRIVACY_RESTRICTED`, `USER_PRIVACY_RESTRICTED` and `MESSAGE_TOO_OLD` map to the hidden / too-old states. Groups use `messages.getMessageReadParticipants`.
- **Inbox read (our side):** `Histories::readInboxTill` (`data/data_histories.cpp:260-352`) updates the local unread count **immediately**, then sends `messages.readHistory` / `channels.readHistory` (`:748-794`). The request goes out right away if the chat is fully read, otherwise it is batched for `kReadRequestTimeout = 3 s` (`:42`). The incoming `updateReadHistoryInbox` → `applyInboxReadUpdate` (`history.cpp:2266-2284`) accepts only `upTo >= current`, and uses `still_unread_count` only when the channel pts matches.
- **`messages.reportMessagesDelivery`** (`data_histories.cpp:669-719`, batched at 50) is sent only for messages that carry `report_delivery_until_date` (`history_item.cpp:682-685`, `:2842-2845`). It is a server-requested delivery report for special messages, **not** the double check.

## 4. Caveat: this tree is not plain upstream

The source has extra modules: `tgw/` (`Tgw::MoveStorage` used in `api_updates.cpp:1726`) and `session().wallet().transferMessages()` ("Gram transfer draft" pairing in `updateMessageID` `:1695-1719`, and `drafts.adopt` in `data_session.cpp:3641-3651`). There are also `streamedDrafts()->adoptIncoming`. The installed binary contains the same `Tgw::` symbols and a build path `/Users/preston/Telegram/tdesktop/Telegram/SourceFiles/tgw/tgw_storage_disk.cpp`, so source and binary match. These paths only matter for wallet/streamed-draft messages. Ordinary text and media follow the upstream logic above.

---

## Binary evidence (strings.txt, `grep -c -F`)

Note: Telegram's `u"..."_q` literals are stored as UTF-16, so ASCII `strings` misses them. Inlined or private member functions don't show up as symbols either. A "0" below therefore doesn't mean the code is missing. Where a plain name was absent, a mangled lambda or log string was used as proof.

| Function / class / string | Found? | Evidence |
|---|---|---|
| `Api::Updates` | yes (2) | `Api::Updates prevents quit, sending offline status...` |
| `Updates::getDifference` | yes | `ZN3Api7Updates13getDifferenceEvE3$_0/_1`, `{ updates_getDifference`, log strings `getDifference { good - updatesTooLong received }`, `{ after new_session_created }`, `{ force - after get difference failed }`, `{ good - after a slice of difference was received }` |
| `Updates::getChannelDifference` | yes (8 mangled) | `ZN3Api7Updates20getChannelDifferenceEN3gsl8not_nullIP11ChannelDataEENS0_24ChannelDifferenceRequestE...`, `MTPupdates_channelDifference`, `{ updates_getChannelDifference` |
| `channelRangeDifferenceSend` / `requestChannelRangeDifference` | yes / via log | 8 hits; `getChannelDifference { good - after channelDifferenceTooLong was received, validating history part }` |
| `addActiveChat` (channel short-poll) | yes (8) | |
| `applyUpdateNoPtsCheck` | yes (2) | `Unexpected: Type in applyUpdateNoPtsCheck()` |
| `feedUpdateVector`, `differenceDone`, `stateDone`, `getDifferenceByPts` | no plain symbol | inlined; behaviour shown by the log strings above |
| `PtsWaiter` | no | not exported; class compiled in (`kWaitForSkippedTimeout` is constexpr) |
| `differenceTooLong` unsupported | yes (2) | `updates.differenceTooLong is not supported by Telegram Desktop!` |
| channel skip during difference | yes (2) | `Skipping new channel message because getting the difference.` |
| existing-in-blocks skip | yes (2) | `Skipping message, because it is already in blocks!` |
| `RPC Error in getChannelDifference` / `getDifference` | yes | |
| `updateShortSentMessage` / `updateMessageID` | yes (4 / 6) | TL names; `Bad msgId got from server` (2) |
| `updateReadHistoryOutbox` / `updateReadChannelOutbox` / `updateReadHistoryInbox` | yes (6 each) | |
| `updatesTooLong`, `updateChannelTooLong`, `channelDifferenceTooLong` | yes (4 / 6 / 6) | |
| `outboxRead` / `outboxReadDate` | yes (14) | `{ outboxReadDate`, `18MTPDoutboxReadDate`, `MTPoutboxReadDate` |
| `messages.getOutboxReadDate` | yes | `getOutboxReadDate` (2); lambda `ZZN3Api12_GLOBAL__N_110WhoReadIds...MTPoutboxReadDate` |
| `WhoReadIds` | yes (20) | |
| `pm_read_date_expire_period` | yes (2) | |
| `messages.reportMessagesDelivery` / `reportPendingDeliveries` | yes (2 / 4) | `messages_reportMessagesDelivery`; `report_delivery_until_date` (2) |
| `Histories::sendPreparedMessage` | yes (60 mangled) | `9Histories19sendPreparedMessage` |
| `Histories::sendRequest` / `sendReadRequest` | yes (4 / 16) | |
| `invokeAfterMsg` (serialized sends) | yes (4) | |
| `Unknown deleted message re-added` (History::addNewMessage) | yes (2) | |
| `History::` | yes (2) | |
| `HistoryItem::setRealId`, `History::addNewToBack`, `insertMessageToBlocks`, `checkLocalMessages`, `outboxRead(MsgId)`, `Session::nextLocalMessageId`, `HistoryItem::sendFailed` | no plain symbol | inlined/private; not searchable by name |
| `BottomInfo` | yes (10 `10BottomInfo`) | `BottomInfoDataFromMessage` not found (inlined) |
| icons `history_sent` / `history_received` / `dialogs_sent` | no | stored as compiled icon resources, not strings |
| `YOUR_PRIVACY_RESTRICTED`, `MESSAGE_TOO_OLD` | no | UTF-16 `u""_q` literals |
| server-time clock correction | yes | `Message Info: unixtime updated, now %1, resending in container...`, `...server_salt updated...`, `unixtime updated from mtpc_msgs_state_info` (`correctUnixtimeWithBadLocal` itself not found as symbol) |
| `Tgw::` (non-upstream module) | yes | `Unexpected: State in Tgw::StateName.`, build path `.../tgw/tgw_storage_disk.cpp`; `MoveStorage` not found as symbol |
