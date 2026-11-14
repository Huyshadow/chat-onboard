# Zalo PC (macOS Electron 26.11.10): message SEND path, 1:1 vs group, decision by decision, with trade-offs

Scope: the client send path only. Reactions and the receive path are out of scope, except where the server echo meets the send. Method: static reading of the shipped bundle. Nothing was run and no traffic went to Zalo. Tags: **[observed]** = read in code. **[inferred]** = reasoned from code shape or names. **[unresolved]** = not settled from client code.

Source key (all local; module files are webpack modules split from `app.asar`, pretty-printed with prettier; line numbers refer to the pretty copies and change with the formatter):
- `MODS` = `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/2f38a4d7-3520-4d96-8c43-763142be8bec/scratchpad/zalo/mods/` (raw), and the pretty copies sit in the sibling `pretty/` folder.
- `GUIDE` = [zalo-pc-db-guide.md §7](../zalo-pc-db-guide.md), `FAIL` = [zalo-send-conversation-evidence.md](../zalo-send-conversation-evidence.md), `FLOWS` = [zalo-pc-message-sequence-flows.md](../zalo-pc-notion/zalo-pc-message-sequence-flows.md), `TABLES` = [zalo-pc-database-table-design.md](../zalo-pc-notion/zalo-pc-database-table-design.md), `WRITERS` = [zalo-pc-db-writers.md](../zalo-pc-db-writers.md).
- Module links below use the form [fBUP.sendZText](MODS/fBUP.js). They point to files in the scratchpad folder above.

Short map of the send modules: `Em8I` ChatBox controller (`_sendMessage`, `_showLocalMessage`, `_sentMessage`, `_handleMessageFailure`). `L9za` stage enum. `dThN.sendMsgObject` picks the endpoint by message type. `fBUP` HTTP API (`sendZText`, `sendMentionMessage`, `sendMsgE2ee`, `_postSendMsg`, `_request`). `3AlX` send queue (retry, network-aware, cancel by id). `ZK3Q` E2EE send wrappers. `GpwQ` Signal protocol manager (`encryptSendMsg`, `encryptForAllDevice`, group cipher). `XS0u` ZStorage (`addLocalMessage`, `_addMessages` echo cancel). `bdot` (`updateMessageSendSuccess`).

---

## D1. Optimistic temp row (MSG_LOCAL, local msgId) written to Core.message without waiting, in parallel with the HTTP POST

### Takeaway
Zalo draws the bubble and starts the SQLite insert of a temp row in the same tick as the send. The HTTP POST is queued as a microtask and never waits for the insert. This gives instant UI and no disk wait before the network call. The cost: the server can accept a message whose temp row was never saved, and the client handles that only through the server echo. 1:1 and group take the same code here.

### Cited Findings
- **[observed]** Order in `Em8I._sendMessage`: `STAGE_3_GENERATE_MSG` builds the row (clientId, local msgId). The send `C(msg)` is queued as `ne.then(C)`. In the same tick `STAGE_4_SAVE_TEMP_MSG` / `_showLocalMessage` builds the UI row (`status MSG_LOCAL`, `src LOCAL`, `cmd -1`), stores it in `cacheMessageLocalSend[msgId]`, dispatches `ChatBoxActions.SEND_MSG` to the main view and sidebar, and calls `ZStorage.addLocalMessage` without awaiting it — [GUIDE §7](../zalo-pc-db-guide.md); [FLOWS "Sending a message" steps 2–5](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)
- **[observed]** The `STAGE_4_*` values (3001 SEND_TO_SERVER, 3002 SAVE_TEMP_MSG, 3998, 3999) are log ids. They do not set the order — [L9za enum `s`](MODS/L9za.js); [GUIDE §7 "Stage 4 order"](../zalo-pc-db-guide.md)
- **[observed]** `XS0u.addLocalMessage` runs `Core.runTransactionV2([Core.Message], …)`: on a resend it deletes `oldId`, then inserts the row into the `toUid` partition (one file per conversation). After that it fires the DB event and the conversation manager callback — [FAIL step 4](../zalo-send-conversation-evidence.md); [GUIDE §7](../zalo-pc-db-guide.md)
- **[observed]** Local ids: `getNextLocalId(lastSmsLocalId)` of the conversation, or the sentinel `TO_GENERATE_LOCAL_MSGID` that `addLocalMessage` resolves — [FAIL step 3–4](../zalo-send-conversation-evidence.md)
- **[observed]** The flows note says the server can accept a message whose temp row never got saved, because the temp insert and the HTTP send run at the same time — [FLOWS key facts](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)
- **[observed]** The success path re-inserts the server-id row only when the message is still in the in-memory `ee[msgId]` map (`cacheMessageLocalSend`), is not marked deleted, and is not a local duplicate. It does not read the temp row back from SQLite. — [bdot.updateMessageSendSuccess](MODS/bdot.js) (`let s = ee[n]` … `if (s && t.msgId && !isDeleteMessage && !checkDuplicateLocal(s))`)

### Inferences
- **What it buys [inferred]:** the bubble and the request start without waiting on an IPC round trip to the SQLite utility process (MessagePort → pool → SQLCipher write). Under WAL with `synchronous=NORMAL` and `busy_timeout=5000` ([GUIDE §3](../zalo-pc-db-guide.md)), a busy partition could otherwise delay the send by up to seconds.
- **What it costs [inferred]:** (a) Gap "server accepted, temp row never saved." If the insert fails or the app quits mid-write, the success step still works, because it reads from the in-memory map, not the DB. It deletes a row that does not exist and inserts the server-id row. The message survives only if the renderer lived long enough to run it. If the app dies before the HTTP response, nothing local records the message. Recovery then depends on the server echo or later phone sync. (b) Race: success `DELETE localId` can run before the temp `INSERT` lands. The two are separate operations on the same partition, with nothing ordering them except the per-connection queue. In that case the temp row is left behind as a ghost `MSG_LOCAL` row. The client does not appear to sweep these (not verified, see Gaps). (c) The in-memory map is the source of truth for the in-flight message, so a renderer reload loses it.
- **Simpler alternative [inferred]:** await the local insert, then send. That is one extra local round trip, usually a few ms, and it removes the ghost-row and lost-message gaps. Or keep the parallel send but run success as one transaction (`UPDATE … SET msgId=?, status=? WHERE msgId=localId`, or `INSERT … ON CONFLICT`) so order no longer matters.
- **Likely product reason [inferred]:** perceived speed. Bubbles must appear instantly on a chat app whose main metric is responsiveness, and a rare lost temp row is accepted because the echo or phone sync usually fixes it.

### Gaps
- **[unresolved]** Whether any startup job deletes or resends `MSG_LOCAL` rows left after a crash. Not found in the modules read.
- **[unresolved]** Real frequency of insert failure or of the delete-before-insert race. Static reading cannot measure it.

---

## D2. Send over HTTP POST (AES-encoded params) rather than the WebSocket; 1:1 and group use different endpoints and server domains

### Takeaway
Every send is an HTTP POST from `fBUP` through a shared send queue. 1:1 and group go to different paths and different server domain types (`CHAT` vs `GROUP`, and `FILE` for media). The WebSocket only carries the echo back. The server echo can arrive before the HTTP response, and the client then cancels its own request.

### Cited Findings
- **[observed]** Plain text: `fBUP.sendZText` → group: `grid = getGroupIdFromConversationId(convId)`, `visibility = getVisibility(convId)`, `domainType GROUP`, path `/api/group/sendmsg`, QoS command 11163. 1:1: `toid`, `domainType CHAT`, path `/api/message/sms`, command 11151. Both carry `message, clientId, imei` and post `params=encodeURIComponent(encodeAES(JSON.stringify(d)))` — [fBUP.sendZText](MODS/fBUP.js) (~line 2851)
- **[observed]** Per-type pairs (group / 1:1): `/api/group/quote` / `/api/message/quote`. `/api/group/sendlink` / `/api/message/link`. `/api/group/sticker` / `/api/message/sticker`. `/api/group/sendpt` / `/api/message/photo` (FILE domain). `/api/group/sendmp3` / `/api/message/voicemp3`. `/api/group/sharefile_full` / `/api/message/sharefile_full`. `/api/group/forward` / `/api/message/forward`, and `mforward`. `/api/group/contact` / `/api/message/contact`. `/api/group/asyncfile/msg` / `/api/message/asyncfile/msg`. `/api/group/photo_url` / `/api/message/photo_url`. Mentions have a **group-only** endpoint `/api/group/mention` (command 11198) — [fBUP send methods](MODS/fBUP.js) (lines ~2960–3700)
- **[observed]** E2EE: `fBUP.sendMsgE2ee(type, …, isGroup, …)` posts to `/api/e2ee/pc/group/${type}` (`domainType CHAT_E2EE_GROUP`) or `/api/e2ee/pc/message/${type}` (`CHAT_E2EE`), also AES-wrapped. Command ids are per type, for example quote 16103 (group) vs 16003 (1:1) — [fBUP.sendMsgE2ee](MODS/fBUP.js) (~line 2752); [ZK3Q.sendMsgQuote](MODS/ZK3Q.js) (`x ? 16103 : 16003`)
- **[observed]** All of these go through `_postSendMsg(e,t,n,a,s,i,o)`, which sets `n.id = clientId` and calls `_post(..., isSendMsg=true)`. `_request` builds `method:"post"`, form-urlencoded, `timeout: 1e4`, `withCredentials` — [fBUP._postSendMsg/_post/_request](MODS/fBUP.js) (lines 502–612)
- **[observed]** With a retry config and `retryConfig.setting_feature` on, `me()` puts the request in the send queue (`enqueue` / `enqueueLowPriority`). Otherwise it retries in place, only on `ERR_CONNECTION_TIMED_OUT` / `ERR_NO_NETWORK` — [fBUP `me`](MODS/fBUP.js) (line 261)
- **[observed]** The send queue is `new u(12, networkState)`: at most 12 concurrent sends, separate normal and low-priority queues, a pending-network-check list, and a resume on network status change. `cancel(id)` removes the item from any list and rejects it with `{cancelled:true}` — [3AlX](MODS/3AlX.js)
- **[observed]** Echo-first: in `XS0u._addMessages`, every incoming message with `uidFrom == "0"` (my own message) calls `f.b.cancel(+e.cliMsgId, {code: MsgArrivedBeforeAPIResponse, cancelled: true})`. The same loop maps the echo `ts` back to the local send time stored under `convId_cliMsgId` when the two are within 120 s, and saves a local/server time pair per conversation — [XS0u._addMessages](MODS/XS0u.js) (~lines 3270–3310)
- **[observed]** `Em8I._sentMessage` calls `abort("arrived")` on a passed abort controller, then `updateMessageSendSuccess` — [Em8I._sentMessage](MODS/Em8I.js) (~line 2537)
- **[observed]** The WSS command table lists only E2EE signal commands and `SYNC_MESSAGE.*`. No message-send command — [GUIDE §7](../zalo-pc-db-guide.md)
- **[observed]** Failure callback guards: after deleting the temp row, it returns early when `hasCancelledSending`, `isDelSendingMsg(clientId)` or `e.cancelled`. An echo-cancelled send therefore makes no `MSG_FAIL` row — [Em8I failure callback](MODS/Em8I.js) (~lines 6919–6937)

### Inferences
- **What HTTP buys [inferred]:** each send has its own request/response with a status and server `msgId`. Retries, timeouts and per-endpoint QoS counters come from the generic HTTP stack and `zcommandId`. Group and 1:1 can live on separate backend domains (`apiChatDomain`, `apiGroupDomain`, `apiFileDomain`, set by `setEndpoints`) and scale apart. The socket stays a push channel.
- **What it costs [inferred]:** two channels for one message. The echo (socket) and the response (HTTP) race. Zalo handles it with cancel-by-clientId, but a request already in flight in `_running` is only rejected locally. The server has accepted it and the HTTP response is dropped. Correctness then depends on the echo path running dedupe (`checkDuplicate` on `uidFrom_cliMsgId`, smaller msgId wins — [FLOWS receive step 5](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)) and on the failure guard not writing `MSG_FAIL`. Each send also pays TLS/HTTP overhead plus the AES param wrap. The 10 s timeout plus queue retries can resend a message the server already took. The server can only dedupe that if it keys on `clientId`, which is not visible in client code.
- **Simpler alternative [inferred]:** one bidirectional socket frame with a request id, whose ack carries the server msgId. That gives a single ordering channel with no echo/response race, but needs its own ack, timeout and retry logic. A single endpoint with a `isGroup` flag would cut the duplicated per-type method pairs.
- **Likely product reason [inferred]:** reuse of a mature HTTP API shared with web and older clients, and separate backend services for chat, group and file.

### Gaps
- **[unresolved]** Whether the server dedupes retried sends by `clientId`. Likely, given `clientId` is in every payload and `n.id = clientId`, but not confirmed.
- **[unresolved]** Server-side rate limits for 1:1 vs group. The client shows only the 12-wide send queue and error-code handling (D5), no explicit per-conversation throttle.

---

## D3. Success = DELETE local row + INSERT under the server msgId (MSG_SENT); failure = DELETE temp + INSERT a new MSG_FAIL row

### Takeaway
Zalo never updates the temp row in place. Success and failure both delete it and insert a new row. This keeps the primary key (`msgId`) equal to the server id once known. The cost: each transition is two writes, the success pair and the parallel `deleteMessageById` are not one transaction, and failure branches differ by conversation kind.

### Cited Findings
- **[observed]** Success: `bdot.updateMessageSendSuccess` takes the cached row `ee[msgId]`, calls `messageDBHandler.deleteMessageByMsgId(localId, convId)`, then inserts a copy with `msgId = server msgId`, `status = MSG_SENT`, `resend` removed. `Em8I._sentMessage` also runs `deleteMessageById(localId)` (`STAGE_5_TEMP_SENT_MSG_DELETE_MESSAGE_ID`) next to it — [bdot.updateMessageSendSuccess](MODS/bdot.js); [GUIDE §7](../zalo-pc-db-guide.md)
- **[observed]** E2EE success also re-pairs local/server time (±120 s) and merges media URLs (photo/file/gif/video) from the response. Only the E2EE branch calls the conversation manager directly (`updateE2eeLocalMessage`). The plain conversation update waits for the echo — [bdot.updateMessageSendSuccess](MODS/bdot.js); [FAIL "Success nuance"](../zalo-send-conversation-evidence.md)
- **[observed]** Ordinary failure: the callback deletes the temp row (not awaited). Then `_handleMessageFailure` builds a `MSG_FAIL` row with a new local id and resend data, and `XS0u.addFailedMessage → addLocalMessage` inserts it in its own transaction. The delete and insert are not one transaction — [FAIL "Failed send"](../zalo-send-conversation-evidence.md)
- **[observed]** Single photo with a kept Blob: `afi+.processPhotoSendFailed → Core.TempBlob.insert({clientId, data})`. Resend points at `{tempBlob:1, clientId}`. Errors are caught and logged — [FAIL](../zalo-send-conversation-evidence.md)
- **[observed]** Group-only branch: `error_code 161` → `_handleInvalidGroup(convId)` → `handleInvalidGroup` plus `GROUP_LEAVE` dispatched to the sidebar and other windows. It returns **before** any `MSG_FAIL` insert. The temp row has already been deleted. The same 161 check sits in the forwarded-message and poll-creation paths — [Em8I._handleMessageFailure](MODS/Em8I.js) (~line 9021); [Em8I._handleInvalidGroup](MODS/Em8I.js) (line 8962); forward path (~line 5847)
- **[observed]** Checksum retry (file-based, both kinds): when `_isSupportCheckSumCached(n)` and a cached checksum task exist, the handler resends via `sendMsgObject(n, a)` (fallback to the upload flow, `STAGE_5_FILE_BASED_MSG_HANDLE_FAIL_FALLBACK_TO_UPLOAD_FLOW`) before any failed row — [Em8I failure callback](MODS/Em8I.js) (~lines 6938–6975)
- **[observed]** 1:1-only branch: `!isGroup && conv && _errorMessageInfo(e)` (codes 119–130, 205, 206) → `_generateErrorMessageInfo`: `addErrorMessage` inserts a copy with `MSG_SENT, isErrorInfo:true`, plus a local info message. Code 119 creates an event message instead — [Em8I._errorMessageInfo](MODS/Em8I.js) (line 2748); [FAIL](../zalo-send-conversation-evidence.md)
- **[observed]** Meaning of those codes from the bundled strings: 119 "is not accepting messages right now"; 120 cannot message strangers; 121 content inappropriate for strangers; 122 recipient blocks messages from strangers; 123 / 128–130 inappropriate content; 125 "I don't want to receive messages"; 205 cannot send files to a Zalo Page; 206 cannot send files to strangers — `STR_SEND_MSG_ERR_*` in `app/pc-dist/compact-app-pc.cfeba43a9a8e4e40dda3.js` (scratchpad `zalo/app/`); mapping in [Em8I._getMsgTextErrorLocal](MODS/Em8I.js)
- **[observed]** Other send-level errors in `dThN.sendMsgObject`: `804` → `pushLockChat(convId, data)`, and reject. `112` (when `retry_err_unknown_exception` is on and the type is text/photo/sticker/link) → one retry after 30 s with low priority. E2EE failures may go to `RetrySocketController` and re-run `sendMessageE2ee` — [dThN.sendMsgObject](MODS/dThN.js) (~lines 5600–5660)

### Inferences
- **What delete+insert buys [inferred]:** `msgId` is the primary key and partition rows are ordered by it ([TABLES](../zalo-pc-notion/zalo-pc-database-table-design.md)). Changing the key in place is a key rewrite anyway. A fresh row also reuses the one `insert` code path that receive and sync use, and the failed row gets a new local id that sorts at the conversation tail.
- **What it costs [inferred]:** (a) Three uncoordinated writes on success (`bdot` delete, `bdot` insert, `Em8I` delete). A crash between delete and insert loses the message locally until the echo arrives. (b) On 161, the message silently disappears: temp deleted, no failed row, the group is marked left. Defensible (you are no longer a member), but the text cannot be recovered. (c) On a 1:1 privacy rejection (119–130), the row shows as `MSG_SENT` with `isErrorInfo`, so the local `status` no longer means "the server stored it." Any reader of `status` has to check `isErrorInfo`. (d) Group sends with the same codes fall to the generic `MSG_FAIL` path, so the same server reason looks different in 1:1 and group.
- **Simpler alternative [inferred]:** a stable client key (`cliMsgId`) as the primary key, with `serverMsgId` as a nullable unique column. Success and failure become one `UPDATE` of status and server id. Error info becomes a status value, not a fake `MSG_SENT`.
- **Likely product reason [inferred]:** the stranger/privacy errors exist only in 1:1 (messaging non-friends), and the UI shows an inline explanation, not a resend button. Group membership loss is handled as "leave the group" UX.

### Gaps
- **[unresolved]** Server-side meaning of 161 and 804 beyond the client handling ("invalid group", "lock chat"). No string located for these in this pass.
- **[unresolved]** Whether group failures with codes 120–130 can actually occur server-side.

---

## D4. Storage layout under the send: separate non-awaited Core.conversation merge; no foreign keys; one SQLite file per conversation; single SQLite utility process over MessagePort; SQLCipher + WAL

### Takeaway
Each send touches at least two independently committed stores: the conversation's own message file and the conversation row in `Core/Index.db`. They are written by separate, non-awaited calls through one utility process. Writes never block the UI or each other across conversations. The conversation row can drift from the messages.

### Cited Findings
- **[observed]** `XS0u.addLocalMessage` calls `convInfoDataManager.onReceiveNewMessages` after the message insert succeeds. That leads to `3OF5.mergeConv → updateInDB → TeMN.addOrUpdate → Core.Conversation.insert`. It is launched without awaiting, and `updateInDB` catches errors. `numMsg` is a merge counter, not a SQL count — [FAIL "Conversation columns"](../zalo-send-conversation-evidence.md)
- **[observed]** No message write and conversation write share a transaction. A crash between them leaves the conversation bounds behind — [FLOWS key facts](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)
- **[observed]** Message partitions: `Core/Message/<convId>.db`, groups as `g<id>.db`. The partition field is `toUid`, and the DB-corruption handler reads the convId back from the file name — [GUIDE §2, §5](../zalo-pc-db-guide.md)
- **[observed]** The renderer never opens a DB. Each query is a MessagePort message to `utility-process-sqlite.js` (pool, SQLCipher). Connections open WAL, `synchronous=NORMAL`, `busy_timeout=5000`, `journal_size_limit` 512 MB. A sweep closes idle connections above 45 open — [GUIDE §1, §3, §6](../zalo-pc-db-guide.md)
- **[observed]** No foreign keys across `message`, `conversation` and side tables. Relations are by id convention only — [TABLES](../zalo-pc-notion/zalo-pc-database-table-design.md)

### Inferences
- **What it buys [inferred]:** per-conversation files mean a corrupt file loses one chat, and the corruption handler can rebuild by convId. Deleting a conversation is a file delete. Busy group chats do not lock 1:1 chats, because WAL writers are per file. The utility process keeps SQLite (native, blocking) off the renderer, and the pool can close idle files when hundreds of conversations exist (~186 files on the sample machine). Groups and 1:1 share the layout. The only difference is the `g` prefix in the id and file name.
- **What it costs [inferred]:** no cross-conversation atomicity, and no atomic message+conversation commit even within one send. The sidebar preview (`lastSmsLocalId`, `numMsg`) can point at a message that does not exist, or miss one that does. Cross-chat queries (search, unread totals) need an extra index (`ftsm_*.db`, `Core.unread_conv`) or a fan-out over many files. Each IPC hop adds latency, which is part of why D1 avoids awaiting it. No FKs means orphans (TempBlob, Media rows) need app-level cleanup.
- **Simpler alternative [inferred]:** one `messages` table in one DB with `conversation_id` indexed, and a single transaction that inserts the message and updates the conversation row (or a trigger). Simpler and atomic, but one write lock for all chats and one blast radius for corruption.
- **Likely product reason [inferred]:** robustness on consumer desktops (corruption isolation, cheap chat deletion) and parity with the IndexedDB web build, which uses the same schema DSL.

### Gaps
- **[unresolved]** Whether a repair job rebuilds `Core.conversation` bounds from partitions after drift.

---

## D5. Group vs 1:1: every place the send differs

### Takeaway
The pipeline is shared (`Em8I` stages → `dThN.sendMsgObject` → `fBUP` → shared queue), and the split is mostly a boolean `isGroup` picking endpoint, id field and domain. The real structural difference is E2EE: 1:1 encrypts per recipient device (and per own device), group encrypts once with a Signal **sender key**. Mentions, `visibility`, invalid-group handling and admin send locks exist only for groups. Stranger/privacy errors and `isBroadcast` exist only for 1:1.

### Cited Findings
- **[observed] Detection:** `isGroup = e.isGroup || convId.startsWith(GROUPID_PREFIX)` in `sendMsgObject`. Group ids carry the `g` prefix, stripped for the wire with `getGroupIdFromConversationId` — [dThN.sendMsgObject](MODS/dThN.js) (line ~5597); [fBUP.sendZText](MODS/fBUP.js)
- **[observed] Wire ids:** group sends `grid` (prefix stripped) plus `visibility = getVisibility(convId)` (→ `getTypeVisibility`). 1:1 sends `toid` (E2EE uses `toId`) — [fBUP.sendZText, sendMentionMessage](MODS/fBUP.js); [OcYd.getVisibility](MODS/OcYd.js)
- **[observed] 1:1-only param:** `buildParams` copies `isBroadcast` only when not a group (`n || (i.isBroadcast && (t.isBroadcast = …))`) — [fBUP.buildParams](MODS/fBUP.js)
- **[observed] Mentions:** `sendMsgObject` routes any non-photo message with `content.mentions.length > 0` to `sendMentionMessage`, which always posts `grid` + `mentionInfo` to `/api/group/mention`. Photos carry `mentionInfo` on `/api/group/sendpt`. Links put `mentionInfo` on the group link and send `""` on 1:1. E2EE has `ZK3Q.sendMentionMessage` → `sendMsgE2ee("mention", …, isGroup=true, …, 16111)` — [dThN.sendMsgObject](MODS/dThN.js); [fBUP](MODS/fBUP.js); [ZK3Q](MODS/ZK3Q.js) (line 462)
- **[observed] Mention stage:** `TEXT_MSG_STAGE_1_SYNC_MENTION_ALIAS` (3), and `cmd_*` pseudo-mentions are filtered out in `_sendMessage` — [L9za](MODS/L9za.js); [Em8I](MODS/Em8I.js) (~line 8530)
- **[observed] Group-only commands from the composer:** legacy tag commands, for example `NOTICE` → `createGroupNoticeCmd`, and `@poll` → `createPoll`. Their failures also check 161 — [Em8I](MODS/Em8I.js) (~lines 8580–8745)
- **[observed] Send-lock setting:** `verifySetting({field:"lockSendMsg", convId})` blocks the send with a toast (seen on the sticker path) — [Em8I._sendSticker](MODS/Em8I.js) (~line 3858)
- **[observed] Pending members:** `_fetchPendingMember` runs only when `this.isGroup` — [Em8I](MODS/Em8I.js) (line 2755)
- **[observed] Payload size:** `limitSendTextPerTurn` rejects over-long text (`_notifyTextTooLong`). Above `limitMsgCheckThreshold`, text is split into several messages (`getTextToSend` / `getRemainText`). Group notices use `limitMessage`. These come from remote config (`d.default`), and no `isGroup` branch was seen on them — [Em8I](MODS/Em8I.js) (~lines 8538–8830)
- **[observed] E2EE 1:1 fan-out:** `GpwQ.encryptSendMsg` → `encryptForAllDevice(userId)` → `getBroadcastAddress(userId)` = all active devices of the recipient **plus `getMySubdevices()` of the sender**. It encrypts once per device in parallel (Signal pairwise sessions), with an optional re-encrypt for stale sessions. `sendMsgE2ee` posts them as `listParams` (array) with `destType` and `threadId`. It rejects when the recipient has no available device — [GpwQ.getBroadcastAddress / encryptForAllDevice](MODS/GpwQ.js) (~line 17633 onward); [fBUP.sendMsgE2ee](MODS/fBUP.js)
- **[observed] E2EE group:** for a `g…` id, `encryptForAllDevice` calls `encrypt(groupId, this._deviceId, …)` once and returns one cipher. The group session's `encrypt` uses `getGroupCipher(userId, deviceId)` (a sender key) and prefixes `MSG_TYPE_GROUP`. `sendMsgE2ee` posts only `t[0]` with `grid` — [GpwQ group session `encrypt`](MODS/GpwQ.js) (~line 5548); [fBUP.sendMsgE2ee](MODS/fBUP.js)
- **[observed] Sender-key setup:** the protobuf includes `SenderKeyMessage` / `SenderKeyDistributionMessage`. Group session `init` gets compatible members (`getCompatibleMembers`, which throws `GET_COMPATIBLE_ERROR` on create when some are incompatible), runs `createSenderKeyDistribution()`, and sends it per member device via `initWithUser` — [GpwQ](MODS/GpwQ.js) (~lines 3605–3852, 5458–5520)
- **[observed] E2EE waiting:** `STAGE_3_WAIT_UNTIL_E2EE_SESSION_ESTABLISHED` shares value 2002 with `STAGE_3_ENCRYPT`. It is logged when `sendMessageE2ee` rejects with a session error. Slow encrypts (>5 s) are bucketed into QoS codes — [L9za](MODS/L9za.js); [GUIDE §7](../zalo-pc-db-guide.md); [GpwQ.encryptSendMsg](MODS/GpwQ.js)
- **[observed] Error handling split:** 161 → invalid group (group). 119–130/205/206 → `isErrorInfo` row only when `!isGroup` (D3) — [Em8I._handleMessageFailure](MODS/Em8I.js)
- **[observed] Shared:** both kinds use the same 12-wide send queue (`3AlX`), the same 10 s timeout, the same `112` retry and `804` lock-chat handling — [3AlX](MODS/3AlX.js); [dThN.sendMsgObject](MODS/dThN.js)

### Inferences
- **Sender keys, what they buy [inferred]:** group send cost is O(1) encryption and one upload regardless of member count. Pairwise fan-out would be O(members × devices) ciphertexts per message. **Cost:** a key distribution step whenever membership or devices change (`init`, `reinit`, `process`), weaker post-compromise security inside a group (one chain key per sender until it rotates), and a compatibility gate (`getCompatibleMembers`) that can block E2EE group creation when a member's client is old. 1:1 pairwise fan-out gives per-device ratchets but grows the payload with device count, and fails outright with "no available device."
- **Separate group endpoints [inferred]:** the group backend must do membership checks, fan-out and `visibility` (likely community/topic scoping), which a 1:1 send does not need. Putting that logic behind `/api/group/*` keeps the 1:1 path lean. The cost is about twice the client method surface and divergent error semantics (D3).
- **Simpler alternative [inferred]:** one `/send` endpoint with `{convType, convId}`, and server-side fan-out only. Cleaner client, but harder to scale or deploy the services apart.
- **Likely product reason [inferred]:** groups in Zalo can be very large (communities), so per-member encryption and per-member checks on the client are impractical. Mentions and notices are group-only features by product design.

### Gaps
- **[unresolved]** Meaning of `visibility` values (`getTypeVisibility` was not read in depth).
- **[unresolved]** Whether `lockSendMsg` is the "only admins can send" group setting. The name suggests it, and `verifySetting` was not read.
- **[unresolved]** Whether the sender's own other devices are included in group sender-key distribution.
- **[unresolved]** Server-side group size or rate limits. Not in client code.

---

## D6. Multi-device: how the sender's other devices learn about a sent message

### Takeaway
For plain messages the server is the fan-out point. The sender's devices, including the sending PC, get the message back as a socket push marked `uidFrom "0"` ("from me"), and the sending PC uses it to cancel or dedupe its own request. For 1:1 E2EE the sending client itself encrypts a copy for each of its own other devices. History the PC missed comes from the phone, not the server.

### Cited Findings
- **[observed]** The receive path treats `uidFrom == "0"` as my own message. On the sending PC it cancels the pending HTTP request by `cliMsgId` and rebases `ts` to local send time when within 120 s — [XS0u._addMessages](MODS/XS0u.js)
- **[observed]** Duplicate handling on receive: `checkDuplicate` on `uidFrom_cliMsgId`, and the smaller msgId wins via `updateMsgId` — [FLOWS receive step 5](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)
- **[observed]** The plain conversation row moves forward to the server id via the echo's receive path, not via HTTP success — [FAIL "Success nuance"](../zalo-send-conversation-evidence.md)
- **[observed]** 1:1 E2EE: `getBroadcastAddress` appends `this._store.getMySubdevices()` (own userId, each sub-device id) to the recipient's devices, so own devices get their own ciphertext in the same `listParams` POST. Group E2EE uses one sender-key cipher that any device holding the sender key can decrypt — [GpwQ.getBroadcastAddress](MODS/GpwQ.js)
- **[observed]** Plain sends include `imei: getZaloClientID()` (sendZText both kinds, 1:1 asyncfile) — [fBUP](MODS/fBUP.js)
- **[observed]** Gaps in history come from the phone via sync-v2 (`Sync.missing_message_range`, `replace:false` import) — [FLOWS "Filling gaps from the phone"](../zalo-pc-notion/zalo-pc-message-sequence-flows.md)

### Inferences
- **What it buys [inferred]:** one mechanism (the 501/521 push) serves the recipient, the sender's phone and other PCs, and confirms the send for the sending PC. No device-to-device sync is needed for plain messages.
- **What it costs [inferred]:** the sending PC gets its own message twice (HTTP response and echo), which forces the cancel/dedupe logic in D2. If the echo is lost and the HTTP response is lost too (timeout after server accept), the sending PC holds a `MSG_FAIL` row for a message the others received. A user resend then creates a real duplicate unless the server dedupes on `clientId`. For E2EE 1:1, an own device not known to `MetadataStorageService` (new or inactive) gets no copy, and must recover through phone sync.
- **`imei` [inferred]:** likely lets the server know which device originated the send (QoS, or skipping the echo to that device). Not confirmed, because the echo does reach the sending PC in code.
- **Simpler alternative [inferred]:** server-side fan-out for E2EE too (encrypt once to an account key). Simpler, but it breaks per-device E2EE.
- **Likely product reason [inferred]:** the phone is the primary device and history store. PCs are secondary and kept consistent by server push plus phone sync.

### Gaps
- **[unresolved]** Whether the server sends the 501/521 echo to the originating device or suppresses it by `imei`. The client clearly handles receiving it, but the server rule is not visible.
- **[unresolved]** The echo command for E2EE sends (551/552 with my uid?) was not traced in this pass.

---

## D7. Composer pipeline stages (Em8I + L9za): pre-send work before the message exists

### Takeaway
Before the temp row exists, `Em8I` runs a fixed series of STAGE_1 steps (record, validate length, mention alias sync, rich text, link/contact preview, quote, special notification mode, split). File/photo messages upload first (photos converted to JXL). This front-loads slow work, so the optimistic row only appears once the content is final. Uploads then sit outside the D1 optimistic window.

### Cited Findings
- **[observed]** Stage enum: TEXT stages 1–9, FILE_BASED 101–107 (including `PHOTO_MSG_STAGE_1_UPLOAD_FLOW_CONVERT_TO_JXL`), 199/200 temp checksum/upload, sticker 201, then 2001 generate, 2002 encrypt/wait, 3001–3999 send/save, 4001–4999 result handling. Execution categories: TEXT, PHOTO, GIF, VIDEO, FILE, STICKER, LEGACY_CONTACT, LEGACY_LINK — [L9za](MODS/L9za.js)
- **[observed]** Photo sends carry `jcp.convertible = "jxl"` when `jxlStatus === 1`, and `is_original` for original-resolution sends. Text with a URL gets `containType 2, shouldParseLinkOrContact 1` — [fBUP.buildParams](MODS/fBUP.js); [dThN.sendMsgObject MSG_TEXT case](MODS/dThN.js)
- **[observed]** Each stage logs `[convId][msgId][type][step][retry]` via `setLogData`, and outcome events go to `dn.a.once(<category>, {success, step, data})` — [dThN](MODS/dThN.js); [Em8I](MODS/Em8I.js)

### Inferences
- **What it buys [inferred]:** precise per-stage telemetry on where sends fail (validation vs upload vs encrypt vs submit), and identical stages for 1:1 and group.
- **What it costs [inferred]:** long uploads delay the bubble unless shown through a separate progress UI. Splitting long text into several messages means several independent sends, which can partly fail and arrive out of order relative to each other.
- **Simpler alternative [inferred]:** show the bubble first, then upload, then send (fully optimistic media), at the cost of more failure states per row.
- **Likely product reason [inferred]:** data-driven reliability work. Stage-tagged QoS shows which step hurts send success across a very large user base.

### Gaps
- **[unresolved]** Whether a placeholder row is written during upload for file messages (the `FILE_BASED_MSG_STAGE_1_TEMP_*` stages hint at it). Not traced to a DB write here.
