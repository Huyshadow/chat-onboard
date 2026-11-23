# Telegram Desktop 7.4.4 — how a message is SENT

Source: `tdesktop-v7.4.4/Telegram/SourceFiles` (paths below are relative to it).
Binary: `/Applications/Telegram.app` (7.4.4), strings in `strings.txt` next to this file.
Date: 2026-11-19. Read-only investigation.

## Plain-words summary

Telegram Desktop never writes an outgoing message to disk. When you press Send it takes a local
id from an in-memory counter and a 64-bit `random_id`. It creates the message object in memory,
which puts the bubble (with a clock icon) into the chat. In the same call stack it queues the
`messages.sendMessage` request. Nothing is persisted except the composer draft, and that is
rewritten as **empty** right after you hit Send.

The server reply (`updateMessageID` / `updateShortSentMessage`) carries the `random_id`. The
client uses it to find the local item and swap the local id for the real server id (`setRealId`).

Each chat's sends are chained at the MTProto layer with `invokeAfterMsg`, so the server
processes them in send order. Network problems are retried silently and indefinitely by MTProto
(reconnect and resend, 5xx and FLOOD_WAIT backoff). Only an RPC error from the server turns a
message into "failed".

There is no "retry" button for a failed message. A failed text message is either turned back
into a draft (the bubble is destroyed) or left with the same clock icon, and the only action is
delete. If the app crashes or quits, everything still pending or failed is lost locally. It
reappears only if the server already got it (through `getDifference` on the next start).

---

## 1. Id scheme

| id | what | where |
|---|---|---|
| **Local (client) MsgId** | `int64` from an in-memory counter that starts at `StartClientMsgId = 1 - 2^58`. The range is 2^31 ids. `IsClientMsgId()` is a range check. It is **not persisted**: the counter restarts on every launch. | `data/data_msg_id.h:84-86,108-110`; counter `data/data_session.h:1268`; `Session::nextLocalMessageId()` `data/data_session.cpp:3472-3476` |
| **FullMsgId** | `(PeerId, MsgId)`. Local items use `{peer, localId}`. | built at `apiwrap.cpp:4840-4844` |
| **random_id** | `base::RandomValue<uint64>()`, one per message. It is the server-side dedup and correlation key. | text `apiwrap.cpp:4845`; media `apiwrap.cpp:5355` (`sendMedia`), `api/api_sending.cpp:298,464,879` |
| **Server MsgId** | Comes from the server in `updateMessageID{id, random_id}` or `updateShortSentMessage{id}`. | `api/api_updates.cpp:1601-1626,1687-1756` |

The UI pre-allocates the local id before calling the API, so the "flying text" send animation
can target it: `HistoryWidget::sendTextWithTags` calls `nextLocalMessageId()` at
`history/history_widget.cpp:6097`, then `sendingAnimation().appendSending` at `:6115`, then
`api().sendMessage(msg, nextLocalMessageId)` at `:6122`.

**Registration (memory only).**
- `registerMessageRandomId(randomId, newId)` adds to the `_messageByRandomId` map
  (`data/data_session.cpp:3581-3592`).
- `registerMessageSentData(randomId, peer, text)` adds to `_sentMessagesData`
  (`:3594-3607`). It is used to rebuild the message from the short reply.
- Both are called at `apiwrap.cpp:4849-4853`.

**Reconciliation.**
1. `Histories::sendPreparedMessage` calls `api->applyUpdates(result, randomId)` when the request
   completes (`data/data_histories.cpp:1213`).
2. `updateShortSentMessage` (`api/api_updates.cpp:1601-1626`) looks up `messageSentData` and
   synthesizes `feedUpdate(MTP_updateMessageID(id, randomId))` (`:1622`), then calls
   `applySentMessage`.
3. `updateMessageID` (`api/api_updates.cpp:1687-1756`) does
   `messageIdByRandomId(randomId)` and then `local->setRealId(newId)` (`:1735`).
   - If the server message already arrived through another path and has no view, it moves
     storage and destroys the local item (`:1724-1728`).
   - If the server message has a view, it destroys the duplicate instead (`:1731`).
   - It then calls `checkTopicCreated` and `checkReplyTargetSent` (`:1748-1749`) and
     unregisters the random id (`:1751,1755`).
4. `HistoryItem::setRealId` (`history/history_item.cpp:3380-3420`) clears `BeingSent | Local`
   (`:3385`) and unregisters the item as client-side (`:3393`). It calls `notifyItemIdChange`,
   which re-keys the message map (`Session::changeMessageId`, `data/data_session.cpp:2128-2150`;
   `notifyItemIdChange` `:2189-2208`), then repaints. The view object is kept; only its data id is
   refreshed.

## 2. Order: draw vs network vs disk

For text, `ApiWrap::sendMessage` (`apiwrap.cpp:4777-5085`) runs this loop for each ≤4096-char
part (`:4836`):

1. `newId` and `randomId` are created (`:4840-4845`).
2. `registerMessageRandomId` and `registerMessageSentData` run (memory, `:4849-4853`).
3. **Draw.** `history->addNewLocalMessage(...)` runs (`:4955`). The flags come from
   `NewMessageFlags`, which is `BeingSent | Outgoing` (`history/history_item_helpers.cpp:595-597`),
   plus `Local` (`history/history.cpp:96-100`).
   - `addNewItem` → `addNewToBack` → `newItemAdded(Outgoing)` (`history/history.cpp:860-903,1100-1212`).
   - The constructor calls `registerClientSideMessage` (`history/history_item.cpp:1030-1032`,
     `history/history.cpp:1795-1801`).
   - The bubble shows on the next paint, with the clock icon (see §4).
4. **Network.** `histories.sendPreparedMessage(...)` runs (`apiwrap.cpp:5037` webpage/media
   variant, `:5059` plain text). It enqueues `messages.sendMessage` / `messages.sendMedia` on the
   MTProto thread.
5. Back in the widget: `clearFieldText()` (`history/history_widget.cpp:6125`) and
   `saveDraftWithTextNow()` (`:6129` → `:4190-4198` → `writeDrafts` `:2649-2667`). This rewrites
   the **local draft file** (`lskDraft`, `storage/storage_account.cpp:79,1340`) as empty.
   - The cloud draft is cleared too: `f_clear_draft` on the request plus
     `history->clearCloudDraft` (`apiwrap.cpp:4908-4915`).

**Disk.** The outgoing message is **never persisted** before or after the ack:
- tdesktop has no local message database. The `lsk*` keys (`storage/storage_account.cpp:78-111`)
  cover drafts, settings, stickers and similar, not messages.
- No file under `storage/` references `isSending` / `BeingSent`.
- The only disk write on send is `saveRecentSentHashtags` (`apiwrap.cpp:4814`) and the
  emptied draft.

**Media.**
1. `ApiWrap::sendFiles` (`apiwrap.cpp:4368-4438`) creates `FileLoadTask`s, which prepare the file
   on a worker thread.
2. `Api::SendConfirmedFile` (`api/api_sending.cpp:1343`) adds the local item:
   `addNewLocalMessage` (`:1259`) draws an upload-progress bubble.
3. It then calls `uploader().upload(newId, file)` (`:1327` / `:1369`), which uploads in parts.
4. When the upload finishes: `sendUploadedPhoto` / `sendUploadedDocument` (`apiwrap.cpp:4463-4495`)
   → `sendMedia` (new `randomId` + register, `:5339-5359`) → `sendMediaWithRandomId`
   (`:5361-5459`) → `Histories::sendPreparedMessage`.

So for media the bubble is drawn **before** the upload, and the `random_id` is created only
**after** the upload.

## 3. Queueing and ordering per chat

`Histories::sendPreparedMessage` (`data/data_histories.cpp:1149-1227`):

- **Ordering.** Every send in a chat is chained to the previous one:
  `history->sendRequestId = api->request(...)....afterRequest(history->sendRequestId).send()`
  (`:1208-1224`; field `history/history.h:519`).
  - `afterRequest` sets `request->after` (`mtproto/mtp_instance.cpp:1041-1056`).
  - The session wraps the body in `invokeAfterMsg(prev_msg_id, ...)`
    (`mtproto/session_private.cpp:126`).
  - The **server** therefore executes chat sends in order. They are **pipelined, not
    stop-and-wait**: many requests can be in flight at once.
  - If a previous request was dropped, the server returns `MSG_WAIT_FAILED` / `MSG_WAIT_TIMEOUT`.
    The client then re-sends it without the dependency or re-links it
    (`mtp_instance.cpp:1544-1580`). When a dependency is unregistered, the dependents are
    re-sent (`:1083-1110`).
- **`Histories::sendRequest` with `RequestType::Send`** (`:1066-1110`) does **not** postpone sends.
  Only `RequestType::History` requests are postponed or cancelled while sends are in flight
  (`:1077-1081,1094-1108`, `postponeHistoryRequest` `:810`). In effect, sends block history
  loading, not the other way round.
- **Reply to a message that is still sending.** If the reply target is a client id that
  `isSending()`, the send is parked in `_delayedByReplyTarget` (`:1180-1197`).
  - `checkReplyTargetSent` (`:1258-1293`) resumes it with the real id once the target gets one.
  - If the target fails (`realId = 0`), it destroys the dependent items.
- **Sending into a forum topic still being created.** The send is parked in `_creatingTopics`
  (`:1155-1174`) and flushed by `checkTopicCreated` (`:1229-1256`).
- **Display order** of local items is the order they were added (`addNewToBack`). `setRealId`
  does not move the bubble.

## 4. States, failure and retry

There are two flags on `HistoryItem`: `BeingSent` (bit 26) and `SendingFailed` (bit 27)
(`data/data_types.h:299,302`). They are read by `isSending()` and `hasFailed()`
(`history/history_item.h:340-345`).

| State | Condition | UI |
|---|---|---|
| sending | `BeingSent` | clock icon (`historySendingIcon`, `history/view/history_view_bottom_info.cpp:283-286`; chat list `dialogs/ui/dialogs_layout.cpp:842-856`) |
| failed | `SendingFailed` | **same clock icon**: `bottom_info.cpp:720-722` maps `isSending() || hasFailed()` to `Flag::Sending`, and dialogs do the same. Only the screen-reader text differs ("failed", `history/history_inner_widget_accessibility.cpp:276-279`). |
| sent | id is now a server id | one check (`historySentIcon`) |
| read | outbox read | two checks (`historyReceivedIcon`, `bottom_info.cpp:287-293`) |

There is no separate "delivered" state.

**Transport-level resend (invisible to the user).** It lives entirely in MTProto.
- `SessionPrivate::resendAll()` (`mtproto/session_private.cpp:2349-2366`) moves every
  `haveSent` request back to `toSend` after a reconnect or bad-session event (`:1381,1716`).
- `checkSentRequests` asks for `msgs_state_req` about requests older than 10 s
  (`:59,267-300`). There is also an `MsgResendReq` path (`:641,1768`).
- `onErrorDefault` (`mtproto/mtp_instance.cpp:1466-1640`) re-queues a request with backoff for
  `code < 0 || code >= 500` (1 s doubling to 60 s and beyond), for `FLOOD_WAIT_n` /
  `FLOOD_PREMIUM_WAIT_n`, and for `SLOWMODE_WAIT_n` with n < 3. It also re-routes `*_MIGRATE_n`.
- No send timeout reaches the item. Offline, a message stays "sending" forever while the
  process lives.
- Re-sending the same serialized request keeps the same `random_id`, so the server can dedup.
  The client has no `RANDOM_ID_DUPLICATE` handling: the string is absent from both the source
  and the binary.

**User-visible failure.** Only a final RPC error reaches the `fail` callback
(`apiwrap.cpp:4978-5029`):
- `MESSAGE_EMPTY` destroys the bubble (`:4981-4982`).
- Any other error calls `sendMessageFail` (`apiwrap.cpp:556-670`). It shows a box or toast for
  `PEER_FLOOD`, `USER_BANNED_IN_CHANNEL`, `SLOWMODE_WAIT_`, `CHAT_FORWARDS_RESTRICTED`, paid-stars
  errors and others. Then it runs `unregisterMessageRandomId` + **`item->sendFailed()`**
  (`:659-663`; `history/history_item.cpp:4621-4629`, which sets `SendingFailed` and clears
  `BeingSent`). Finally `checkReplyTargetSent(itemId, 0)` kills replies waiting on it (`:670`).
- For text sends that are not scheduled, if both the local and cloud drafts are empty, the
  failed text is **turned back into a draft**: `createCloudDraft` + `applyCloudDraft`, then
  `failed->destroy()` (`apiwrap.cpp:4986-5021`). So the user usually sees the bubble disappear
  and the text return to the input box.
- Media uses the same `sendMessageFail` (`apiwrap.cpp:5455-5458`) but gets no draft restore.

**Resend action.** There is **none** for regular chats. No resend or retry exists in the context
menu. Failed and sending items are excluded from Edit (`history/view/history_view_context_menu.cpp:300-308`).
The only option is to delete the bubble, and the user re-sends manually from the restored draft.

**Upload failure.** `Uploader::failed` (`storage/file_upload.cpp:588-645`) only sets the document
`status = FileUploadFailed` and sends a progress of -1 (`:258-275`). It does **not** call
`sendFailed()`, so the bubble keeps the clock and the cancel/open link is hidden
(`history/view/media/history_view_document.cpp:808,1355`).

## 5. Restart and crash

What does **not** survive:
- Every pending (`BeingSent`) or failed item. They are in-memory `HistoryItem`s keyed by a
  local id counter that resets on launch.
- The `_messageByRandomId` and `_sentMessagesData` maps (cleared at `data/data_session.cpp:580-581`).
- Queued MTProto requests.

There is no outbox replay on startup.

What **does** survive:
- **Drafts.** The local draft is stored per peer (`lskDraft`, `Account::writeDrafts`
  `storage/storage_account.cpp:1340`, `readDraftsWithCursors` `:1589`). The cloud draft lives on
  the server.
- But at send time the draft is already rewritten as empty (`history_widget.cpp:6125-6129`).
  So after a crash mid-send the text is in neither the draft nor the chat, unless the server
  received it.
- If the server got the request before the crash, the message appears after restart as a normal
  server message (`updateNewMessage` through `getDifference` / history load).
- Quit is blocked only for **uploads** in progress (`core/application.cpp:1181-1201`,
  confirmation box). It is not blocked for pending text sends.

---

## Binary evidence (`strings.txt` grep, 7.4.4 macOS)

The binary is stripped. A C++ function name survives only when it is part of a type name in RTTI,
typically a lambda stored in a `std::function`, such as `ZN7ApiWrap11sendMessage...$_0`.
Plain helper functions without such lambdas are absent even though the code is present. Qt
`u"..."_q` literals are stored as **UTF-16** and are invisible to `strings`, so I checked those
directly in the Mach-O binary with a UTF-16 byte pattern.

| Identifier | In strings.txt? | Notes |
|---|---|---|
| `Data::Histories::sendPreparedMessage` (`19sendPreparedMessage`) | **yes (60)** | lambda types; signature includes `variant<MTPmessages_sendMessage, MTPmessages_sendMedia, MTPmessages_sendInlineBotResult...>` |
| `Data::Histories::sendRequest` (`9Histories11sendRequest`) | **yes (4)** | `RequestType` param visible |
| `Data::Histories::sendCreateTopicRequest` | **yes (8)** | |
| `Data::Histories::PrepareMessage<MTPmessages_sendMedia/sendMessage>` | **yes (98)** | |
| `ApiWrap::sendMessage(Api::MessageToSend&&, std::optional<MsgId>)` | **yes (8)** | `$_0` done / `$_1` fail lambdas (matches the `done`/`fail` at apiwrap.cpp:4966/4978) |
| `ApiWrap::sendMediaWithRandomId` | **yes (8)** | `$_0` done / `$_1` fail |
| `HistoryWidget::sendTextWithTags`, `HistoryView::ChatWidget::sendTextWithTags` | **yes (8)** | |
| `Storage::Uploader` | yes (92) | |
| `Ui::MessageSendingAnimationController` | yes (124) | the send "fly" animation |
| `MTP::details::SessionPrivate` | yes (46) | |
| `MTPDupdateMessageID`, `"_type == mtpc_updateMessageID"`, `MTPDupdateShortSentMessage`, `MTPDupdateNewMessage` | **yes** | TL type names and assertion text |
| `invokeAfterMsg` / `invokeAfterMsgs` | **yes (4)** | TL pretty-printer names |
| `MTPDmsg_resend_req`, `MTPDmsgs_state_req` | yes | transport resend and state query |
| `^FLOOD_WAIT_(\d+)$`, `^SLOWMODE_WAIT_(\d+)$` | **yes** | regexes from `onErrorDefault` |
| `ERROR_MESSAGE_EMPTY` | yes | |
| `sendMessageFail`, `addNewLocalMessage`, `registerMessageRandomId`, `registerMessageSentData`, `nextLocalMessageId`, `setRealId`, `sendFailed`, `checkReplyTargetSent`, `notifyItemIdChange`, `changeMessageId`, `messageIdByRandomId`, `checkTopicCreated`, `resendAll`, `checkSentRequests`, `onErrorDefault`, `writeDrafts`, `saveDraftWithTextNow`, `registerClientSideMessage`, `SendConfirmedFile`, `sendUploadedPhoto/Document`, `cancelLocalItem`, `applyUpdates`, `uploadsInProgress` | **no (0)** | Expected for a stripped binary: these have no captured lambda in a `std::function`, so no RTTI name. Absence does not mean the code is missing. |
| UTF-16 in binary: `MSG_WAIT_FAILED`, `PEER_FLOOD`, `TOPIC_CLOSED`, `MESSAGE_EMPTY` | **yes (2 each)** | confirms the error-handling branches are compiled in |
| UTF-16 in binary: `RANDOM_ID_DUPLICATE` | **no** | consistent with the source: the client never handles it |

## Caveats

- This source tree has non-upstream-looking additions (`wallet/` transfer drafts in the
  `updateMessageID` handler at `api/api_updates.cpp:1696-1720`, `Tgw::MoveStorage`, and a
  `Test::RecordRpcRetry` hook at `mtproto/mtp_instance.cpp:1608`). The core send path matches
  upstream tdesktop. The binary strings check confirms the main send functions are in the
  installed build. I did not verify line-for-line that the binary matches this tree.
- Scheduled, quick-reply-shortcut and welcome-template messages use separate managers
  (`data/components/scheduled_messages.cpp`, `data/business/data_shortcut_messages.cpp`) and
  were not covered here.
