# Zalo PC buys instant chat with eventual consistency

Zalo PC (macOS Electron v26.11.10) sends every message and every reaction as an **AES-wrapped HTTP POST**, and receives everything (including the echo of its own sends) as **binary WebSocket pushes**. 1:1 and group share one pipeline in which a boolean `isGroup` (or a `g` prefix on the conversation id) picks the endpoint, the wire id field (`toid` vs `grid`) and the backend domain. Across all four flows the client makes the same bet **[observed in code, motive inferred]**: draw the UI first, write to local SQLite without waiting, never share a transaction across tables or files, and let the server echo, the phone, or the next sync repair whatever drifts. That bet is visible in the sharp edges. A message the server accepted can be missing locally. A receive batch that fails three writes is discarded *after* a delivered receipt went out, and the server cursor still moves past it. Reactions are additive deltas with no rollback that reach SQLite only on a five-minute timer. Read receipts are per-member watermarks that switch off above 20 group members. Groups differ from 1:1 mainly through cost controls: Signal sender keys instead of per-device fan-out, a pull path (533→570, 611) for heavy traffic, the 20-member seen cap, optional skipping of local media writes, and synthetic local rows for membership events. The likely product drivers **[inferred]** are a volume of about **2.1 billion messages a day** across roughly 79 million monthly users, an official model in which the server is a relay whose copies expire while the phone holds the archive, and regulatory pressure that makes server-held content a liability. A faithful chat-onboard demo should reproduce the optimistic temp row, the echo-before-response cancel, delete-plus-insert on success, `uidFrom_cliMsgId` dedupe with smaller-msgId-wins, the low-watermark cursor, per-member receipt watermarks, and additive reaction deltas. The demo should label the loss windows instead of hiding them.

**How to read this report.** Everything below comes from a static read of the shipped bundle. Nothing was run, and no traffic went to Zalo. **[observed]** means read in code. **[inferred]** means reasoned from code shape, names or business context. **[unresolved]** means not settled from client code. Every "likely product reason" is **[inferred]**: Zalo has published nothing that explains any client choice ([business notes §6][biz]). Code is cited by webpack module id (for example `Em8I._sendMessage`), as split from `app.asar` in the session scratchpad. Each citation also links to the research note that holds the line-level trace. Shipped config defaults (module `NDmK`) can be overridden by the server at runtime, so they are not proof of live behaviour.

## Sending: an optimistic bubble races two channels to the server

### The temp row and the POST start in the same tick

In `Em8I._sendMessage`, stage 3 builds the row with a client id and a local msgId. The send is queued as a microtask (`ne.then(C)`). In the same tick, `_showLocalMessage` builds a UI row (`status MSG_LOCAL`, `src LOCAL`), stores it in the in-memory map `cacheMessageLocalSend`, dispatches `SEND_MSG` to the chat view and sidebar, and calls `ZStorage.addLocalMessage` **without awaiting it** **[observed]** ([send D1][send]; [DB guide §7][guide]). The `STAGE_4_*` numbers (3001 send, 3002 save temp) are log ids only and do not set the order **[observed]** (`L9za`). On success, `bdot.updateMessageSendSuccess` reads the in-flight message from that memory map, never from SQLite. It deletes the local-id row and inserts a copy under the server msgId with `status MSG_SENT`. `Em8I._sentMessage` runs a second, separate `deleteMessageById(localId)` next to it **[observed]** ([send D1, D3][send]).

The upside is a bubble and an HTTP request that never wait on an IPC hop to the SQLite utility process, which runs WAL with `busy_timeout=5000` and could stall a send for seconds when a partition is busy **[inferred]**. The cost is three gaps **[inferred]**. First, the server can accept a message whose temp row was never saved. Second, the success `DELETE` can land before the temp `INSERT` and leave a ghost `MSG_LOCAL` row. No sweeper for such rows was found **[unresolved]**. Third, a renderer reload loses the in-flight map, which is the only source of truth for pending sends. The simpler alternative is to await the insert (a few ms) or to run success as one `UPDATE … WHERE msgId = localId`. Either removes the ghost row and the ordering race. The likely product reason is perceived speed: a chat app at 80 million users is judged on bubble latency, and a rare lost temp row is patched by the echo or by phone sync **[inferred]**.

### HTTP POST out, WebSocket echo back, and the echo can win

Every send leaves through `fBUP` as a form-encoded POST whose body is `params=encodeAES(JSON.stringify(...))`, with a 10 s timeout. It passes through a shared queue (`3AlX`) that runs at most **12 concurrent sends**, keeps normal and low-priority lanes, waits for the network when offline, and can cancel by id **[observed]** ([send D2][send]). The WebSocket command table contains no message-send command **[observed]** ([guide §7][guide]). When the server's push of my own message (`uidFrom == "0"`) arrives first, `XS0u._addMessages` cancels the pending HTTP request by `cliMsgId` with code `MsgArrivedBeforeAPIResponse`. It also rebases the echo timestamp to local send time when the two are within 120 s. The failure callback then returns early on `e.cancelled`, so no `MSG_FAIL` row appears **[observed]** ([send D2][send]).

Two channels per message give each send its own status, its own retry and per-endpoint QoS, and let chat, group and file run on separately scaled domains **[inferred]**. The price is a race the client must resolve twice: cancel-by-clientId on the request side, and `uidFrom_cliMsgId` dedupe on the receive side. A request already on the wire is only rejected locally, because the server has accepted it. The 10 s timeout plus queue retries can also resend a message the server already holds, and only a server dedupe on `clientId` (likely but **[unresolved]**) prevents a real duplicate. The simpler design is one bidirectional socket frame whose ack carries the server msgId. That gives one ordering channel and no race, at the cost of hand-built ack, timeout and retry logic. The likely product reason is reuse of a mature HTTP API shared with web and older clients, which matches VNG's 2013 split of socket servers from upload and relay services **[inferred]** ([Inside Zalo, 2013](https://www.slideshare.net/slideshow/inside-zalo-developing-a-mobile-messenger-for-the-audience-of-millions-vn-mobile-day-2013/21489528)).

### Failure never updates in place, and the same error looks different in 1:1 and group

Failure mirrors success: delete the temp row (not awaited), then insert a **new** `MSG_FAIL` row with a fresh local id and resend data, in a separate transaction **[observed]** ([send D3][send]; [send evidence][fail]). The branches split by conversation kind. In a group, `error_code 161` calls `_handleInvalidGroup`, dispatches `GROUP_LEAVE`, and returns **before** any failed row is written, so the text silently disappears. In 1:1, codes 119–130, 205 and 206 (recipient not accepting messages, strangers blocked, inappropriate content, files to strangers or Pages) produce a row stored as **`MSG_SENT` with `isErrorInfo: true`** plus a local info message **[observed]** (`Em8I._handleMessageFailure`, `_errorMessageInfo`). Both kinds share `804` (lock chat), a single `112` retry after 30 s, and a checksum-cache resend for files that runs before any failed row **[observed]** (`dThN.sendMsgObject`).

Delete-plus-insert keeps the primary key equal to the server id and reuses the one insert path that receive and sync also use **[inferred]**. Its costs **[inferred]**: success is three uncoordinated writes, and a crash between them loses the message locally until the echo arrives. `status = MSG_SENT` no longer means "the server stored it", so every reader must also check `isErrorInfo`. A group send rejected for a 1:1-style reason falls into generic `MSG_FAIL`, so the same server reason renders differently by kind. The simpler alternative uses the client id as the primary key with a nullable unique `serverMsgId`, so success and failure become one `UPDATE` and error info becomes its own status value. The likely product reason is that stranger and privacy rules exist only for 1:1 messaging of non-friends, while losing group membership is a "you left" UX, not a resend prompt **[inferred]**.

### Storage under the send: one file per conversation, no shared transaction

The message goes into `Core/Message/<convId>.db` (groups as `g<id>.db`). The conversation row in `Core/Index.db` is updated by a separate, non-awaited `convInfoDataManager.onReceiveNewMessages → mergeConv → Core.Conversation.insert` whose errors are swallowed. `numMsg` is a running merge counter, not a SQL count. The renderer never opens a DB: every query is a MessagePort message to one SQLCipher utility process, which closes idle connections above 45 open **[observed]** ([send D4][send]; [guide §1–6][guide]). There are no foreign keys **[observed]** ([send D4][send]). Per-conversation files isolate corruption to one chat, make chat deletion a file delete, and keep a busy group from locking 1:1 writers. In exchange, the sidebar preview can point at a message that does not exist, and cross-chat queries need extra indexes **[inferred]**.

### Group vs 1:1 send, step by step

| Step | 1:1 | Group | Tag |
|---|---|---|---|
| Detect kind | `!isGroup` | `isGroup \|\| convId.startsWith("g")` | observed |
| Text endpoint / domain / QoS cmd | `/api/message/sms`, CHAT, 11151 | `/api/group/sendmsg`, GROUP, 11163 | observed |
| Wire id | `toid` (E2EE `toId`) | `grid` (prefix stripped) + `visibility` | observed |
| Per-type endpoints | `/api/message/{quote,link,sticker,photo,voicemp3,forward,…}` | `/api/group/{quote,sendlink,sticker,sendpt,sendmp3,forward,…}` | observed |
| Mentions | none (links send `""`) | `/api/group/mention` (11198); photos carry `mentionInfo` | observed |
| 1:1-only param | `isBroadcast` | n/a | observed |
| E2EE encryption | pairwise Signal per recipient device **plus each of the sender's own sub-devices**, posted as `listParams`; rejects when the recipient has no device | one sender-key cipher (`MSG_TYPE_GROUP`), one upload; `getCompatibleMembers` gate on create | observed |
| Optimistic row, queue, timeout | identical (12-wide queue, 10 s) | identical | observed |
| Failure specials | 119–130/205/206 → `MSG_SENT + isErrorInfo` | 161 → leave group, no failed row; `NOTICE`/`@poll` composer commands | observed |
| Own other devices learn of send | server echo (plain); own-device ciphertexts (E2EE) | server echo (plain); sender-key cipher any device can read | observed / unresolved for group key distribution to own devices |

The structural difference is E2EE. Sender keys make a group send O(1) encryptions and one upload regardless of member count, where pairwise fan-out would need members × devices ciphertexts. The costs are a redistribution step on every membership or device change, weaker post-compromise security inside the group, and a compatibility gate that can block E2EE group creation when a member's client is old **[inferred]** ([send D5][send]). Before the temp row exists, `Em8I` runs up to nine text stages and seven file stages (validate length, sync mention aliases, split long text, convert photos to JXL, upload), each logged as `[convId][msgId][type][step][retry]` **[observed]** (`L9za`). Uploads therefore sit outside the optimistic window, and split long text becomes several independent sends that can partly fail **[inferred]** ([send D7][send]).

## Receiving: one global queue, smaller msgId wins, and a cursor that moves past failures

### Separate 1:1 and group commands, one processor

Each frame carries a 4-byte header (uint8 version, little-endian uint16 cmd, uint8 subCmd) and a JSON body. The body's `encrypt` field selects plain JSON (0), base64 plus inflate (1), AES-GCM plus inflate (2), or AES-GCM only (3) **[observed]** (`0/DH._getHeader`, [receive D1][recv]). The commands come in pairs: push message 501/521, status 502/522, clear-unreads 504/524, E2EE 551/552, with 533 HAS_MSG, 534 PUSH_MISS_MSG and 570 GET_MSG. Routing, however, follows the payload arrays rather than the cmd: `fdn9.preProcessChatMsgs` flattens `msgs` (key `uidFrom`), `groupMsgs` (key `"g"+idTo`) and `pageMsgs` into one list, so one frame can carry both kinds **[observed]**. A 533 hint is batched after 10 ms into 570 requests of at most 20 ids. A missing id is re-requested every 3 s up to three times, then left in `_pendingGetMsg` with no timer **[observed]** ([receive D1][recv]).

Per-kind commands let the server keep separate queues and eviction for 1:1 and group while the client keeps a single code path. The client trusts the array over the cmd, which leaves two sources of truth for "is group" **[inferred]**. The 533→570 pull lets the server avoid pushing full bodies during group bursts. It costs a round trip and can fail silently after three retries **[inferred]**. Which server events produce 533 instead of 501/521 is **[unresolved]**.

### E2EE receive: 1:1 first, groups wait for the offline drain

Until offline catch-up finishes, only 551 (1:1 E2EE) is decrypted immediately. 552 (group) and every other E2EE event wait in `pendingOnlineE2eeEvents` **[observed]** (`fdn9.processOnlineE2ee`). For 1:1, when `backup_deciphered` is on (shipped default `true`), the ratchet state and an encrypted copy of the plaintext are written in **one transaction** (`runTransactionV2([E2eeSession, E2eeDeciphered])`). The copy is removed once the message row is stored, so a redelivered ciphertext that fails with "old counter" can still be recovered from the backup. Group sender-key state goes through a plain `addSessionE2ee` with **no deciphered backup** **[observed]** (`GpwQ.storeSessionAndBackupToDB`, [receive D2][recv]). 1:1 can go first because each pairwise session bootstraps itself. Groups wait so that sender-key distribution messages from the offline queue are applied before live ciphertexts **[inferred]**. Whether group E2EE is enabled for normal users is **[unresolved]** (there is an `e2ee.group.deactivated` flag). Public sources conflict on rollout: the 2022 whitepaper covers groups ([Zalo E2EE whitepaper](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf)), while the current terms FAQ says deployment is still awaiting regulatory permission ([Zalo Help FAQ](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/tai-khoan/cac-van-de-thuong-duoc-quan-tam-ve-dieu-khoan-su-dung/)).

### Dedupe on `uidFrom_cliMsgId`, smaller server msgId wins, one FIFO for all chats

`dThN._processChatMessages` first applies in-batch deletes and recalls, skips hidden messages, and **drops group messages whose group is not in the local cache**. It then groups messages per conversation and calls `XS0u.addMessages` once per conversation **[observed]**. Those calls feed **one FIFO queue for all conversations** (`messageQueueBusy`). The queue dedupes against an in-memory buffer keyed `uidFrom + "_" + cliMsgId`. When the same logical message arrives under two server msgIds, the **smaller msgId becomes canonical**: either the stored row is rewritten via `updateMsgId`, which also rewrites media rows and invalidates UI caches, or the incoming row is inserted with its id forced down **[observed]** ([receive D4][recv]). Plain messages keep frame order. Only E2EE lists are re-sorted by msgId **[observed]**.

The client-chosen idempotency key works across all four delivery channels (socket, poll, miss queue, get-msg), and smaller-wins is deterministic on every device without coordination **[inferred]**. The costs **[inferred]**: the buffer lives in memory, so after a restart only `replace:true` on the primary key guards against duplicates, and a duplicate that arrives under a *different* msgId could become a second row. Whether `checkDuplicate` also queries the DB is **[unresolved]**. The global FIFO serializes SQLite writes and preserves order within a conversation, but one slow group burst head-of-line blocks every 1:1 chat. A queue per conversation would match the per-conversation files. Dropping messages for unknown groups avoids orphan rows but can lose the first messages after you are added, if the group-list sync lags; the recovery path is **[unresolved]**.

### The write retries three times, then gives up and saves the cursor anyway

Each batch is written with `Core.Message.insertMulti(msgs, {partition: convId, replace: true})`, retried up to `retry_set_message` times (shipped default 3) at 1 s intervals. The resume cursor (`saveActionId`) is committed through a per-frame counter that waits for **all** conversation batches in the frame, and only when its id is the **lowest outstanding** one. After the final failed retry the code logs `discard list msg`, **saves the cursor anyway**, and drops the batch **[observed]** (`XS0u.setMessage`, `1iR4.saveData`, [receive D5][recv]). `_addMessages` frees the global queue once the conversation and unread managers return. It does not wait for the message write **[observed]**.

This is a Kafka-style "commit the lowest outstanding offset" applied to out-of-order completion across conversation files, and its "Bug happend save max done id" fallback hints at drift in production **[inferred]**. Saving the cursor after a discard buys liveness: a poison batch cannot jam the inbox forever. Combined with the delivered receipt (next section), the result is **silent loss**. The sender sees "delivered", the server will not redeliver, and no `missing_message_range` row is written for the hole, so gap sync never learns about it **[inferred, no discard→range link found]**. `replace:true` makes redelivery idempotent, but an older server copy can overwrite fresher local state on that row **[inferred]**. The likely product reason is that a stuck desktop inbox is judged worse than an occasional hole the phone can backfill **[inferred]**.

### Side writes fan out with no shared transaction

Next to the message insert, `_addMessages` starts independent writes **[observed]** ([receive D6][recv]):

- media rows, which are **skipped for groups when `media_settings.media_cloud` is on**;
- `Core.notifications` for messages that mention me;
- the Res cache;
- `Core.conversation` with its running `numMsg`;
- `preview_message`;
- `Core.unread_conv`, written by the unread manager in `3OF5`;
- `MsgInfo.unreadInfo`, flushed every 10 minutes.

The unread row is watermark-idempotent: a batch counts only if its newest id exceeds `lastProcessMsgId`. A message of my own sent from another device **resets all counts to 0**, and an @mention increments `mentionUnreadCount` **[observed]**. Unread counts and previews therefore survive replays without double counting, but a message that arrives older than the watermark is never counted. Derived state can include a message whose row was discarded **[inferred]**. Deriving unread at read time (`COUNT(*) WHERE msgId > readPoint`) is the consistent alternative, at the cost of scanning hundreds of conversation files at startup.

### History holes are filled from the phone, not the server

`Sync.missing_message_range` rows `{convId, fromTs, toTs, reason, status}` are recorded for first login, E2EE device change, queue overflow (when `queueStatus.evict == 1`), DB corruption and first sync. Message tasks pull from the **phone** and import through a sub-worker with `insertMulti(replace: false)`, so live rows always win. Imported rows get `src SYNC_MOBILE_DB` and are never acked **[observed]** ([receive D8][recv]; [receipts evidence][rcpt]). There is no 1:1/group branch in the range model **[observed]**. This matches Zalo's official storage model: the server keeps a message until the recipient downloads it, after which "các dữ liệu tin nhắn trên máy chủ sau đó sẽ hết hạn lưu trữ" (server copies expire) ([Zalo Help: zCloud](https://help.zalo.me/huong-dan/chuyen-muc/dich-vu-nang-cao/giai-dap-ve-zcloud/thiet-lap-va-chuyen-du-lieu-zalo-cu-len-zcloud/)).

### Group vs 1:1 receive, step by step

| Step | 1:1 | Group | Tag |
|---|---|---|---|
| Push cmd | 501 (plain), 551 (E2EE) | 521 (plain), 552 (E2EE) | observed |
| Routing key | `msgs[]`, conv = `uidFrom` (or `idTo` when `uidFrom=="0"`) | `groupMsgs[]`, conv = `"g"+idTo` | observed |
| E2EE timing | decrypted at once, even before offline is done | buffered until offline drain completes | observed |
| E2EE crash safety | session + deciphered backup in one transaction | sender-key state, no backup | observed |
| Unknown conversation | inserted | **dropped** if group not in local cache | observed |
| Dedupe / write / cursor | identical (`uidFrom_cliMsgId`, smaller wins, `replace:true`, low-watermark cursor, discard after 3) | identical | observed |
| Media | local media rows | skipped when `media_cloud` is on | observed (flag value unresolved) |
| Unread extras | `smsUnreadCount`, `strangerUnreadCount` | plus `mentionUnreadCount`, `Core.notifications` | observed |
| Membership changes | n/a | ctrl events → **local synthetic rows** (`MSG_GROUP_NOTI`, `msgId = increaseIndex(lastSmsLocalId)`, `src LOCAL`), serialized per conversation | observed |
| Gap sync | same range model | same, `g` prefix in convId | observed |

Synthetic membership rows spare the server a "chat message" fan-out per membership change, but they have no global id. They can sort after messages that were sent earlier but arrived later, and they may near-duplicate a server-side notice imported from the phone **[inferred; duplicate risk unresolved]** ([receive D9][recv]).

## Receipts: per-member watermarks instead of receipt lists, capped at 20 members

### This PC acks "delivered" before the message is durably stored

Once a conversation batch is grouped, `_processChatMessages` calls `sendDelivered` **right after scheduling** `storage.addMessages`, in the same loop iteration, without chaining to it **[observed]** ([receive D3][recv]). Candidates must arrive via `SOCKET` or polling, so miss-queue and phone-imported messages are never acked. Receipts go over HTTP to one of eight endpoints: `/api/{message,group}/{delivered,seen}` in v1 and v2 variants. Delivered retries twice and seen not at all. Group payloads carry `grid`, and the non-queued v2 path truncates to the **last 50** items. Seen fires from `clearUnreadConversation`. E2EE acks use socket cmds 553/554 **[observed]** ([receipts evidence §2][rcpt]). The PC stores **nothing** about receipts it sent **[observed]** ([DB writers][writers]). So "delivered" means "the client got it", not "the client kept it". Chaining the receipt to `addMessages().then()` is the safe alternative, at the price of tick latency under write contention **[inferred]**. The business notes assume receipts travel over the socket ([business §6][biz]). The code shows HTTP for plain receipts, so this report follows the code.

### Inbound receipts become monotonic watermarks in two stores

502/522 pushes update `MsgInfo.ConvMsgStatus`, a JSON row per conversation shaped `{memberUid: {seen, deliver, lastCheck}}` that holds **max msgId per member** and only moves forward. They also update `Core.message.status` on self-sent rows through `updateMessage` under `Promise.allSettled`. The two stores share no transaction **[observed]** (`RZHG._mergeWithCache`, `dThN._processUpdatedStatusMessages`, [receive D7][recv]). In 1:1, `deliver` is always keyed by the peer. In a group there is one entry per member, and "seen by" is computed at render time as `msgId <= seen[uid]`. `getMessageStatus` **returns early, computing no seen list, when `totalMember > max_member_group_show_seen` (default 20) or the group is a community** **[observed]**. Acks that arrive before the offline drain completes are held in `_pendingAckFromQueue` **[observed]**.

Watermarks cost O(members) storage per conversation instead of O(messages × members), ignore duplicate and out-of-order pushes, and turn "seen by" into a comparison. They assume reading message N implies reading everything before it, which holds for linear chat **[inferred]**. The 20-member cap bounds fan-in and fetch cost. It is also a product-visible difference: larger groups have no read receipts **[inferred]**. Groups default to 200 members and communities go up to 1,000, so many groups sit above the cap ([Viettel Store](https://viettelstore.vn/tin-tuc/nhom-zalo-toi-da-bao-nhieu-nguoi-cach-xac-tai-khoan-de-tao-nhom-zalo); [CellphoneS](https://cellphones.com.vn/sforum/nang-cap-nhom-zalo-len-cong-dong); retail blogs, not official).

| Receipt step | 1:1 | Group | Tag |
|---|---|---|---|
| Delivered out | `/api/message/delivered(v2)`, retry 2 | `/api/group/delivered(v2)` + `grid`, retry 2, no size gate | observed |
| Seen out | `/api/message/seen(v2)` + `senderId`, retry 0 | `/api/group/seen(v2)` + `grid`, retry 0 | observed |
| Inbound push | 502 | 522 | observed |
| Watermark key | peer uid (deliver), seenUid (seen) | each member uid | observed |
| "Seen by" UI | always | only if ≤ 20 members and not a community | observed (remote value unresolved) |

## Reactions: additive deltas, no rollback, flushed every five minutes

### Sending a reaction is optimistic and fire-and-forget

A click goes through `jW2l.send` (V2 UI) or `r7Y6._onClickReactIcon` (legacy). It builds an object with `ofhN.generateReactMsg` in which the local user is always uid `"0"` and the target is identified by its **`cliMsgId`**. It merges that object into the in-memory cache and UI, then calls `WK05.sendReaction` **[observed]** ([reactions §1][react]). The POST goes to `/api/message/reaction` (12410, `toid`) or `/api/group/reaction` (12411, `grid` + `imei`) on a dedicated REACTION domain, AES-wrapped, with `gMsgID` **blanked when the target still has a local id** so the server resolves it by `cMsgID` **[observed]** (`fBUP.sendReactionMessage`). Reactions to the same target are batched for 300 ms. **An eleventh reaction in a full batch of 10 is dropped** with only a log line. Each item gets at most one retry, `-69` drops it, and **nothing ever reverts the optimistic cache**. The response body is discarded, so your own reactions keep `lastReceiveReactId "0"` **[observed]** (`WK05.errorHandler`). Removal is the same call with `rType -1`, which deletes **all** of that user's icons on the message **[observed]**. Nothing is written to SQLite at click time, and no writer for `Core.message.hasReact` exists anywhere **[observed]**. One oddity: the reaction path checks `lockSendMsg` only for 1:1 (`!isGroup && verifySetting(lockSendMsg)`), which complicates the reading of `lockSendMsg` as a group "admins only" lock **[observed; meaning unresolved]**.

### Receiving: ctrl socket, cliMsgId echo suppression, and a parking lot for early reactions

Incoming reactions arrive on the **ctrl socket**, not the chat socket: 612 push, 610 pull, 611 pull for big groups, 613 clear. Each frame carries separate `reacts` (1:1) and `reactGroups` arrays. `dThN._preprocessCtrMsgs` merges them, adding the `g` prefix to group entries **[observed]** ([reactions §2][react]). `WK05.processReactionMessages` runs these steps:

1. Dedupe with `4SuC`, keyed `cliMsgId_idTo_uidFrom` (1,000 entries, 5-minute TTL, persisted to localStorage).
2. Drop your own echoes through `waitForMsgId`, which has **no expiry**.
3. Validate the icon (`rIcon` up to 30 characters, numeric `rType`) and fold several events for the same message in the batch.
4. Resolve the target: `gMsgID`, then a 900-entry `mapCliID` LRU, then a DB lookup by `cliMsgId`, then park in `waitForMessage`, which retries three times 10 s apart.

All of these steps are **[observed]**. A reaction whose message never shows up stays parked and never reaches the cache, while its ctrl cursor has already advanced **[inferred]**. Two ordering domains (chat and ctrl) are why a reaction can arrive before its message **[inferred]**. No E2EE reaction command exists, and the payload holds only message ids, an icon and a type, so reaction metadata is **not end-to-end encrypted** even in E2EE chats **[observed absence; consequence inferred]**.

### The cache is the real store, and its flush has a loss window

`ofhN` keeps a `messageQueue` of rows marked clean or dirty. The row shape is `{rMsgId, rClientMsgId, idTo, reactions: {uid: {rType: count | "9k+"}}, currentIcon, lastSender, lastUpdate, lastReceiveReactId, lastReactIcon, ts}`. Counts are **added, not replaced**, so repeated taps increment them **[observed]** ([reactions §3][react]). The queue snapshots to localStorage about 60 s after a change and on `beforeunload`. It reaches `Reaction.reaction` (per-user `Reaction.db`) only through a **5-minute timer that is armed only when a new row enters the queue**, an overflow above 300 rows, or logout **[observed]**. Three code bugs are visible **[observed]**. The flush pushes rows with reactions **twice** into one `insertMulti`, and rows without reactions are both upserted and deleted. The localStorage guard stores `undefined`, so every call adds another listener and another 60 s timer. The `react_seen` error handler's `-69` branch shifts the reaction *send* queue. A hard crash loses up to about 60 s of reaction changes, and incoming deltas are not redelivered because the ctrl cursor already moved **[inferred]**.

Additive deltas are cheap and need no server round trip, but they are **not idempotent**. Any duplicate that slips past the 5-minute dedupe TTL, or any missed event, skews counts permanently, and nothing reconciles them **[inferred]**. The simpler and safer alternative stores reactions as set-valued state (`(msg, user) → icon`, last-write-wins by server timestamp), so a replay is harmless. The likely product reason is write and push economy in reaction bursts on large groups and modest PCs **[inferred]** ([business §6][biz]).

### Unread reactions are a single high-water mark per conversation

`Reaction.unread_react` holds **one row per conversation**: the newest reaction by someone else on *your* message. It is written by `callNotify` and deleted by `clearUnreadReact` when you read the conversation. Reading also advances `Core.unread_conv.lastSeenReactId`, which only grows, without recomputing the message badge. It queues a batched `react_seen` POST (12448/12449) that never mixes 1:1 and group in one request **[observed]** ([reactions §4][react]). Delivered receipts for reactions are buffered in memory and flushed **every 30 minutes** to `react_delivered` **[observed]**. On startup and reconnect, `4f+N.syncReactStatus` asks the server for last-seen ids over WS cmd 614 or `GET /api/react/gLastSn` **[observed]**. Reactions are absent from gap sync and history load. Older messages get reactions only from the local cache or DB, and no endpoint fetches reaction contents, so **a fresh device shows no reactions on older messages** **[observed absence; consequence inferred]** ([reactions §5][react]).

| Reaction step | 1:1 | Group | Tag |
|---|---|---|---|
| Send endpoint | `/api/message/reaction` (12410), `toid` | `/api/group/reaction` (12411), `grid` + `imei` | observed |
| `lockSendMsg` check | yes | no | observed |
| Receive | ctrl 612/610, `reacts[]` | ctrl 612/610/**611 big-group pull**, `reactGroups[]` with `g` prefix | observed (611 trigger unresolved) |
| Aggregation | client-side `{uid:{rType:count}}` | same; blob grows one key per reactor | observed |
| "Who reacted" | local map | local map, up to 3 names + "You" + distinct count; no server fetch | observed |
| Delivered / seen | one `react_delivered` POST for all 1:1 every 30 min; `react_seen` 12448 | one POST per group; `react_seen` 12449 | observed |
| Offline catch-up | ctrl offline queue only | same | observed |

## Four business forces explain nearly every shortcut

Every mapping in this section is **[inferred]**. Zalo has published no rationale for its client design, so these pair sourced facts with the code above ([business §6][biz]).

**Volume on a cost-constrained company.** Zalo reported 79.2 million MAU and about 2.1 billion messages a day in Q3 2025 ([Tuoi Tre News](https://news.tuoitre.vn/vietnams-80-million-user-messaging-giant-zalo-puts-spotlight-on-parent-vngs-business-103251229150347905.htm)). That is about 24,000 messages per second on average. VNG posted net losses of VND2.3 trillion in 2023 and VND1.18 trillion in 2024 (same source). Stateless, load-balanced HTTP sends, client-side reaction aggregation, receipt watermarks and the 20-member seen cap all spend client complexity to save server cost.

**A phone-primary, relay-then-expire storage model.** Official help says the server holds a message until the recipient downloads it and that server copies then expire. zCloud, set up only on the phone, is the paid archive ([Zalo Help](https://help.zalo.me/huong-dan/chuyen-muc/dich-vu-nang-cao/giai-dap-ve-zcloud/thiet-lap-va-chuyen-du-lieu-zalo-cu-len-zcloud/)). Free cloud storage was halved to 500 MB in August 2024 ([VnExpress International](https://e.vnexpress.net/news/business/companies/zalo-slashes-cloud-storage-without-notice-4783935.html)). If the server is not the archive, then phone-sourced gap sync, `replace:false` imports, and a cursor that sacrifices a failed batch for liveness are coherent choices. The PC is a cache of a truth that lives on the phone. Peers made the same call: WhatsApp's companion devices receive a phone-encrypted history bundle and the server keeps no messages after delivery ([Meta Engineering](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)), while Telegram can show full history on a new PC only because it stores cloud chats server-side ([Telegram FAQ](https://telegram.org/faq)).

**Regulation that makes server-held content a liability and gates E2EE.** Decree 53/2022 can require covered data to be stored in Vietnam for 24 months after a request ([US ITA](https://www.trade.gov/market-intelligence/vietnam-cybersecurity-data-localization-requirements)). The 2025–26 terms push drew a competition-authority inquiry under Decree 13 ([VnEconomy](https://vneconomy.vn/uy-ban-canh-tranh-quoc-gia-yeu-cau-vng-giai-trinh-vu-zalo-thu-thap-du-lieu-nguoi-dung.htm)). E2EE rollout awaits permission ([Zalo Help FAQ](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/tai-khoan/cac-van-de-thuong-duoc-quan-tam-ve-dieu-khoan-su-dung/)). As a result, the client carries parallel E2EE and plain paths: separate endpoints, separate commands, and separate crash-safety rules. That duplication is one more reason it avoids cross-table transactions spanning both.

**Variable networks and modest PCs, with one PC session at a time.** PC login is by QR from the phone, and a second web/PC login displaces the first ([Viettel Store](https://viettelstore.vn/tin-tuc/dang-nhap-zalo-tren-2-may-tinh)). Decoupling the POST send from the socket receive lets a send succeed while the socket reconnects. Per-conversation encrypted SQLite files stay small and contain damage on office machines. No public data on Zalo users' PC hardware exists, so this is rationale, not a measured constraint.

| Choice | Primary driver | Confidence |
|---|---|---|
| Optimistic temp row, not awaited | perceived speed at 2.1B msgs/day | inferred |
| HTTP send + WS push | stateless scale; long-standing service split | inferred |
| Cursor saved after discard | phone/zCloud as recovery path; liveness | inferred |
| Phone gap sync, `replace:false` | relay-then-expire storage model | sourced model, inferred motive |
| Watermark receipts, 20-member cap | fan-in cost in 200–1,000-member groups | inferred |
| Reaction deltas + 5-min flush | write and push economy in bursts | inferred |
| Sender keys, group E2EE deferred | O(1) group encryption; regulatory gating | inferred |

## What a faithful chat-onboard demo should reproduce

chat-onboard already has a server-ordered `messages` table keyed by `(conv_id, seq)` with `client_msg_id`, plus `conv_members`, an `outbox`, and E2E device and prekey tables. It has no reactions or receipt tables (`backend/migrations/001_init.sql`). Zalo's design lives on the **client**, so most of the demo belongs in the Electron/React side as a local store (SQLite or IndexedDB) that mirrors Zalo's tables. The Go server only needs a send endpoint, an echo push, and a ctrl channel. Any Postgres schema change should be proposed and applied by the maintainer, not by an agent. The table below lists what to reproduce, in order of how much it defines the "feel".

| # | Behaviour to reproduce | Zalo tables / flow | Sharp edge to keep visible |
|---|---|---|---|
| 1 | Optimistic temp row with a local msgId; the POST is not awaited behind the insert | `Core.message` (`MSG_LOCAL`, `src LOCAL`), in-memory `cacheMessageLocalSend` | ghost `MSG_LOCAL` row when the success DELETE beats the INSERT; renderer reload loses in-flight sends |
| 2 | Send over HTTP POST, echo over WS with `uidFrom "0"`; echo-first cancels the request by `cliMsgId` | `fBUP` → `3AlX` queue (12-wide, 10 s); `XS0u._addMessages` | cancelled-but-accepted request; timeout retry can duplicate unless the server dedupes on clientId |
| 3 | Success = DELETE local + INSERT server id (`MSG_SENT`); failure = DELETE + new `MSG_FAIL` row | `Core.message` | three uncoordinated writes; group 161 deletes the text and leaves the group; 1:1 119–130 → `MSG_SENT + isErrorInfo` |
| 4 | Separate endpoints and ids for 1:1 (`toid`) vs group (`grid`, mentions) | `/api/message/*` vs `/api/group/*` | mentions are group-only |
| 5 | Non-awaited conversation merge with a running `numMsg` | `Core.conversation` | preview can point at a missing message |
| 6 | Receive: dedupe on `uidFrom_cliMsgId`, smaller msgId wins with an id rewrite; one global FIFO | `XS0u.addMessages`, `updateMsgId` | head-of-line blocking; in-memory dedupe lost on restart |
| 7 | `insertMulti(replace:true)`, 3 retries, low-watermark cursor saved **even on discard** | `Core.message`, `1iR4` queue ids | silent loss after "delivered" was already sent |
| 8 | Delivered POST fired alongside (not after) the write; seen on read; nothing stored | `/api/{message,group}/{delivered,seen}` | "delivered" ≠ stored |
| 9 | Inbound receipts as per-member max-msgId watermarks; "seen by" computed at render; cap at 20 members | `MsgInfo.ConvMsgStatus`, `Core.message.status` | two stores can disagree; no seen list in larger groups |
| 10 | Watermark-idempotent unread; own message from another device resets to 0; mention counter for groups | `Core.unread_conv` (`lastProcessMsgId`, `mentionUnreadCount`), `Core.notifications` | late older messages never counted |
| 11 | Group membership events as local synthetic rows | `Core.message` (`MSG_GROUP_NOTI`, `src LOCAL`) | ordering vs late real messages |
| 12 | Drop messages for unknown groups | `_processChatMessages` | first messages after being added can vanish |
| 13 | Reactions: optimistic, keyed by target `cliMsgId`, additive `{uid:{rType:count}}`, `rType -1` clears all of a user's icons, 300 ms / 10-item batch with drop, no rollback | `ofhN` cache → `Reaction.reaction` | permanent drift on duplicate or drop; counts not idempotent |
| 14 | Reaction receive on a separate ctrl channel with echo suppression and a wait queue for not-yet-arrived messages | ctrl 610/611/612/613; `WK05` | reaction before message; parked forever after 3 tries |
| 15 | Reaction persistence: localStorage snapshot ~60 s, SQLite on a 5-min timer or overflow above 300 | `Reaction.reaction`, localStorage `react` | ~60 s crash-loss window |
| 16 | One unread-reaction row per conversation, cleared on read, `lastSeenReactId` monotonic | `Reaction.unread_react`, `Core.unread_conv.lastSeenReactId` | no history of which messages got reactions |
| 17 | (Optional) phone-sourced gap ranges imported with `replace:false` | `Sync.missing_message_range` | discards never create a range |

Making the loss windows **switchable** would make the demo most useful for learning. For example, a "Zalo mode" that saves the cursor on discard and acks before storing, next to a "strict mode" that chains the ack to the write and uses `(client_msg_id)` as the stable key with an `UPDATE` on success. The trade-offs then become observable rather than theoretical. Skip E2EE sender keys unless the demo needs them. chat-onboard's existing pairwise X3DH tables cover the 1:1 half, and group sender keys add redistribution on every membership change.

### Open questions that client code cannot settle

The largest unknowns are on the server side. It is **[unresolved]** whether the server dedupes retried sends by `clientId`, whether it suppresses the echo to the originating device by `imei`, which conditions make it send a 533 hint instead of a full 501/521 push, when it sets `evict` on a queue, and whether it treats delivered and seen acks as watermarks (which decides whether the 50-item truncation loses information). Server-side group size and rate limits, the meaning of 161 and 804 beyond the client's "invalid group" and "lock chat" handling, and whether group sends can return the 120–130 stranger codes at all are also open. On the client, it is **[unresolved]** whether `checkDuplicate` consults the DB or only memory, whether any job sweeps ghost `MSG_LOCAL` rows or rebuilds `Core.conversation` bounds, how messages dropped for unknown groups or held in `_e2eeMessageWaiting` are recovered, and what `visibility`, `source: 6`, and subCmds 0/1 on 610/611 mean. Product-wise, `lockSendMsg` is ambiguous: send notes read it as a group admin lock, while the reaction path checks it only for 1:1. Remote config values decide much of the live behaviour: `media_cloud`, `ack_seen.*`, `enableWaitSaveId`, `ENABLE_REACTION_V2`, `e2ee.group.deactivated`, and the live seen cap. Whether group E2EE is deployed at all remains unsettled between the 2022 whitepaper and the current regulatory FAQ.

## Conclusion

The central lesson is that Zalo PC is not a database application with a network layer. It is a **cache with a reconciliation strategy**, and the strategy differs by data type. Messages reconcile through the server echo, the `cliMsgId` dedupe and phone gap sync. Receipts reconcile because watermarks are monotonic. Unread state reconciles because it is a high-water mark. Reactions, alone among the four flows, have **no** reconciliation path: no server read API, no idempotent merge, and no rollback, so they are the weakest-consistency data in the app. For a rebuild, that ranking matters more than any single table. Copy the message and receipt patterns, since they are sound designs with deliberate liveness trade-offs. Treat the reaction pattern as a cautionary example to demonstrate, not to imitate.

The second lesson is that the 1:1 vs group split is almost never about correctness. It is about cost. Every group-specific branch (sender keys, 533/611 pulls, the 20-member seen cap, skipped media writes, synthetic membership rows, dropping unknown-group messages) trades fidelity for bounded fan-out. A demo that reproduces those branches at small scale will look like needless complexity, unless it also shows the scale at which each one starts to pay off.

[send]: ../research_notes/Zalo%20PC%20messaging%20design%20tradeoffs/send_path_tradeoffs.md
[recv]: ../research_notes/Zalo%20PC%20messaging%20design%20tradeoffs/receive_path_tradeoffs.md
[react]: ../research_notes/Zalo%20PC%20messaging%20design%20tradeoffs/reaction_flows.md
[biz]: ../research_notes/Zalo%20PC%20messaging%20design%20tradeoffs/business_context.md
[guide]: ../research_notes/zalo-pc-db-guide.md
[writers]: ../research_notes/zalo-pc-db-writers.md
[fail]: ../research_notes/zalo-send-conversation-evidence.md
[rcpt]: ../research_notes/zalo-sync-receipts-evidence.md
