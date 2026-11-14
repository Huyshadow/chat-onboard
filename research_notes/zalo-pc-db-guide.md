# How the Zalo PC database is built

Target: Zalo for macOS 26.11.10 (`/Applications/Zalo.app`, Electron). Method: static reading of the shipped `app.asar` plus on-disk layout and file headers. No message content and no key values were read. `rea` (analyze-javascript-application) was used for the asar inventory and integrity check, and then on per-module splits of the webpack bundles. The flow traces (sections 7, 8, 10) name the exact module and function; see "How this was verified" at the end of section 10.

Confidence tags used below: **[observed]** = read in code or on disk, **[inferred]** = reasoned from names and structure, not confirmed.

---

## 1. Big picture

```mermaid
flowchart LR
  subgraph Renderer["Renderer / shared-worker (pc-dist)"]
    UI["Chat UI + stores"]
    DAL["DAL: schema DSL, query API"]
    WS["WebSocket client"]
  end
  subgraph Main["Electron main"]
    MC["MessageChannelMain port broker"]
  end
  subgraph UP["utilityProcess: utility-process-sqlite.js"]
    POOL["Pool + connection manager"]
    SQ["node_sqlite3.node (SQLCipher)"]
  end
  FILES[("ZaloData/Database/_production/*.db (WAL)")]
  SRV(("Zalo server"))
  UI --> DAL
  DAL -- "MessagePort invokeMessage" --> POOL
  MC -. "hands out ports" .-> DAL
  MC -. "forks" .-> UP
  POOL --> SQ --> FILES
  WS <--> SRV
  WS --> UI
```

- The renderer never opens a DB file. Every query is a message over a `MessagePort` to the SQLite utility process **[observed]**.
- The same schema definitions can be bound to **SQLite** (desktop) or **IndexedDB** (`IDB`, the web target). Each logical DB exposes both `useSqlite` and `useIdb` configs **[observed]**.

## 2. On-disk layout

Root: `~/Library/Application Support/ZaloData/`

| Path | What it is | State on disk |
|---|---|---|
| `Database/_production/Storage.db`, `Qos.db`, `Trust.db`, `SecureLocalstorage.db`, `Migrate/Subjects.db` | Shared across accounts | Plain SQLite, 4096-byte pages **[observed]** |
| `Database/_production/<userId>/{Meta,MsgInfo,Media,Reaction,Res,Sync,Preferences,E2ee}.db` | Per-user DBs | Encrypted (no SQLite header) **[observed]** |
| `Database/_production/<userId>/Core/Index.db` | Core index | Encrypted |
| `Database/_production/<userId>/Core/Message/<n>.db`, `g<n>.db`, `stranger_box.db` | Message partitions (about 186 files on this machine, 54 MB) | Encrypted. One file per conversation: the file name **is** the conversation id (`g<id>` = group, from `MAX_CONVERSATION_ID = "g999…"`; the DB-corruption handler reads `convId` back from the partition file name) **[observed]** |
| `Database/_production/Encrypt/DBState.db` | Tracks per-DB encryption migration state | Plain |
| `ftsm_<userId>.db` | Full-text search index | Encrypted |
| `database-config.json`, `migrate-config.json` | Migration progress and flags | JSON |
| `_production_bu`, `_production_temp_bu` | Backup roots (paths in code) | n/a |

All DBs run in WAL mode, which is why `-wal` and `-shm` files sit beside them.

## 3. Connection setup

Every connection opens with `OPEN_READWRITE | OPEN_CREATE | OPEN_WAL | OPEN_PRIVATE_CACHE` and runs these pragmas **[observed]**:

```
PRAGMA key="<cipherKey>"         -- only when the DB has a key
PRAGMA journal_mode=WAL
PRAGMA journal_size_limit=536870912   -- 512 MB
PRAGMA wal_autocheckpoint=500
PRAGMA analysis_limit=400
PRAGMA synchronous=NORMAL
PRAGMA locking_mode=NORMAL
PRAGMA cache_spill=OFF
PRAGMA busy_timeout=5000
```

Schema version is tracked per DB with `PRAGMA user_version`. The engine is SQLCipher (the `node_sqlite3.node` binding contains `sqlcipher_*` symbols and a SQLite version string of 3.53.4). KDF and page parameters were not verified.

## 4. Schema DSL and the 17 logical DBs (15 in the DAL registry, plus Meta and DBState)

Tables are declared once:

```js
new Table({ tableName:"MsgInfo", name:"MsgInfo",
  fields:{ msgId:{type:integer}, seenUids:{type:json}, deliveredUids:{type:json}, extraJson:{type:string, nullable:true} },
  indices:{ primary:{fields:[msgId], unique:true} } })
```

Each logical DB wraps a set of tables and has two bindings:

| DB | Session | SQLite file | SQLite ver / milestone | Corruption impact | IDB name | IDB ver / milestone |
|---|---|---|---|---|---|---|
| Core | yes | `<user>/Core/...` | 13 / 1 | FULL | `zdb` | 77 / 51 |
| MsgInfo | yes | `<user>/MsgInfo.db` | 3 / 1 | FULL | `msginfo` | 8 / 6 |
| Sync | yes | `<user>/Sync.db` | 2 / 1 | PARTIAL | `sync` | 1 / 1 |
| Meta | yes | `<user>/Meta.db` | 1 / 1 | PARTIAL | `mt` | 1 / 1 |
| Media | yes | `<user>/Media.db` | 2 / 1 | FULL | `media` | 2 / 1 |
| Res | yes | `<user>/Res.db` | 2 / 1 | FULL | `zres` | 4 / 1 |
| Reaction | yes | `<user>/Reaction.db` | 2 / 1 | FULL | `r_db` | 5 / 4 |
| E2ee | yes | `<user>/E2ee.db` | 2 / 1 | FULL | `e2ee` | 2 / 1 |
| Preferences | yes | `<user>/Preferences.db` | 3 / 1 | PARTIAL | `zpreferences` | 3 / 1 |
| Profile | yes | `<user>/Profile.db` (not on disk here) | 1 / 1 | PARTIAL | `zprofile` | 1 / 1 |
| Search | yes | `<user>/Search.db` (not on disk here; Search tables have no live DAL writer, and message search lives in `ftsm_*.db`, an FTS5 `searchIndex` written by `window.$zsqlite` in `preload-shared-worker.js` **[observed]**) | 1 / 1 | PARTIAL | `sidx` | 3 / 2 |
| DBState | no | `Encrypt/DBState.db` | 1 / 1 | FULL | `zdbstate` | 1 / 1 |
| Storage | no | `Storage.db` | 1 / 1 | PARTIAL | `zlocalstorage` | 5 / 5 |
| SecureLocalstorage | no | `SecureLocalstorage.db` | 1 / 1 | PARTIAL | `zsecure-localstorage` | 2 / 1 |
| Trust | no | `Trust.db` | 3 / 1 | PARTIAL | `trust` | 3 / 1 |
| Qos | no | `Qos.db` | 1 / 1 | PARTIAL | `zdb_qos` | 3 / 3 |
| ZLog | no | `ZLog` (not on disk here) | 1 / 1 | PARTIAL | `zdb_log` | 1 / 1 |

"Session" means the pools are cleared when the session ends (`clearSessionalPools`). "Corruption impact" tells the DAL how bad it is if that DB is corrupt (PARTIAL: only the broken file is deleted, recreated empty and the query retried once, with no dialog; Core.Message files count as PARTIAL through their table setting even though Core is FULL. FULL: every FULL database of the user is deleted together, the window blocks input and the app relaunches. Only `SQLITE_CORRUPT` / `SQLITE_NOTADB` trigger this; details in `zalo-db-broken-at-startup.md`, corrected 14 Nov 2026). The meaning of `milestoneVersion` was not decoded. It looks like the oldest schema version that can be upgraded in place, but that is **[inferred]**. IDB versions are far ahead of SQLite for Core (77 vs 13), which fits IDB being the older web-first backend.

Which tables are in which DB is in the appendix. The messaging core is the **Core** DB: `message`, `conversation`, `friend`, `group`, `ttlmsg`, `star_message`, `poll`, `todo`, `topic_v2`, `zcloud`, and the `e2ee_*` session set. Delivered and seen per-member watermarks sit in **MsgInfo.ConvMsgStatus**, one row per conversation; received status also updates **Core.Message.status**. The `MsgInfo.MsgInfo` table with `seenUids` / `deliveredUids` has no writer **[observed]**. **Sync** holds `missing_message_range`.

## 5. Encryption

| Backend | Mechanism |
|---|---|
| SQLite (desktop) | Whole-file SQLCipher via `PRAGMA key`. On top of that, the SQLite `message` table has a v0 `BasicEncryption` transform on the `message` column and is partitioned by `partitionField: "toUid"` **[observed]**. Tables also carry a field-encryption version (`setAddEncryptFieldConfig` with SQLite = 2 on `MsgUrgency`) **[observed]** |
| IDB (web) | Field-level: sensitive columns (for example `message`) pass through versioned transforms, v0 `BasicEncryption` then v1 `AESCBCEncryption` **[observed]** |
| Migration | Plain DB to encrypted DB with `ATTACH DATABASE ... KEY` plus `sqlcipher_export('targetDB')`. `DBState` records each DB as notStarted / running / finished **[observed]** |

On this machine `database-config.json` shows the per-user DBs as `finished` and the shared DBs as `notStarted`, which matches the file headers (shared DBs still plain).

Where the per-user key comes from was **not** traced. The main process uses Electron `safeStorage` somewhere, and the app ships static key-like constants. Neither is documented here.

## 6. Connection lifecycle

- One pool per DB name, optionally in a `Backup` mode **[observed]**.
- `getPool` waits for any maintenance or close in flight before returning **[observed]**.
- A sweep runs every 10 seconds. When more than 45 connections are open, the oldest ones idle for over 15 seconds are put to sleep, meaning closed. The next request calls `wake()` and reopens it **[observed]**.
- Upgrades run through `checkUpgradeNeeded` against `PRAGMA user_version` **[observed]**.

---

## 7. Sequence: Zalo PC sends a message

Traced through the split webpack modules (module ids in brackets; see "How this was verified"). Every step names the function that does it. **[observed]** unless tagged otherwise.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant CB as ChatBox controller [Em8I]
  participant ZS as ZStorage [XS0u]
  participant MH as Message handler [bdot, /7c0]
  participant UP as SQLite utility process
  participant DB as Core/Message/{convId}.db
  participant API as Send API [dThN.sendMsgObject, fBUP]
  participant E2 as Signal protocol [ZK3Q]
  participant SRV as Zalo HTTP API

  U->>CB: Press send
  Note over CB: STAGE_1: validate length, sync mention alias, RTF, link/contact preview, quote, special noti, split
  opt File or photo
    CB->>SRV: STAGE_1 upload flow (photo: convert to JXL, then upload)
  end
  CB->>CB: STAGE_3_GENERATE_MSG: build message (clientId, local msgId)
  CB->>CB: Queue send as ne.then(C). E2EE type wraps it: sendMessageE2ee(userId, msgId, callback that runs C(msg))
  Note over CB: The queued send runs as a microtask, so the block below starts first
  CB->>CB: STAGE_4_SAVE_TEMP_MSG: _showLocalMessage(msg) builds UI row (status MSG_LOCAL, src LOCAL, cmd -1), cacheMessageLocalSend[msgId] = row
  CB->>CB: Dispatch ChatBoxActions.SEND_MSG to main view and sidebar (optimistic render)
  CB->>ZS: addLocalMessage({conversationId, message, oldId, abortSignal}) (async)
  ZS->>ZS: getConvById, assign getNextLocalId(lastSmsLocalId) if needed
  ZS->>UP: Core.runTransactionV2([Core.Message]): delete(oldId) on resend, insert(msg)
  UP->>DB: INSERT temp row into message (partition = toUid)
  ZS->>ZS: publishZStorageAddDbMessagesEvent, convInfoDataManager.onReceiveNewMessages
  CB->>API: C(msg) = sendMsgObject(msg)
  alt getType(msg) === MSG_E2EE
    API->>E2: send* in ZK3Q
    E2->>E2: STAGE_3_ENCRYPT: signalProtocolManager.encryptSendMsg
    E2->>SRV: POST /api/e2ee/pc/message/{type} or /api/e2ee/pc/group/{type}
  else Plain message
    API->>SRV: STAGE_4_SERVER_SUBMIT: POST /api/message/sms (1:1) or /api/group/sendmsg (group), params AES-encoded
  end
  alt Success
    SRV-->>API: response with server msgId
    API-->>CB: STAGE_5_HANDLE_SUCCESS_RESULT then _sentMessage(msg, resp)
    CB->>MH: updateMessageSendSuccess(msg, resp)
    MH->>UP: Core.Message.delete(localMsgId, partition convId)
    MH->>UP: Core.Message.insert(copy with msgId = server msgId, status MSG_SENT)
    CB->>ZS: deleteMessageById(localMsgId, convId) (STAGE_5_TEMP_SENT_MSG_DELETE_MESSAGE_ID, runs alongside)
  else Failure
    SRV-->>API: error
    API-->>CB: STAGE_5_HANDLE_FAIL_RESULT (file: save temp blob or fall back to upload flow)
    CB->>ZS: deleteMessageById(temp id), then _handleMessageFailure → addFailedMessage(new local id, MSG_FAIL, resend metadata)
    ZS->>UP: addLocalMessage → Core.Message.insert(failed row)
    Note over CB,DB: Separate delete/insert; cancellation and recognized server errors take special branches
  end
```

What this settles:

- **The temp message does hit SQLite at send time.** `_showLocalMessage` calls `ZStorage.addLocalMessage`, which runs `Core.runTransactionV2([Core.Message], …insert)` [XS0u]. `cacheFromLocalMessageObjectIfNeeded` is unrelated to persistence: it is a 1,000-entry LRU of link thumbnails, and it only acts on `MSG_LINK_CLIENT` [HvYi].
- **Stage 4 order.** The `STAGE_4_*` numbers (3001, 3002, 3998, 3999) are log ids, not an order. The real order: the send `C(msg)` is scheduled first as `ne.then(...)`. In the same tick `STAGE_4_SAVE_TEMP_MSG` caches the row, dispatches `SEND_MSG` to the UI and starts the async `addLocalMessage`. The send then runs as a microtask. The temp insert and the HTTP send therefore run **concurrently**, and nothing waits for the insert to finish before sending.
- **Encryption is per message type, not universal.** `STAGE_3_ENCRYPT` only runs in the `MSG_E2EE` branch [dThN.sendMsgObject → ZK3Q]. `STAGE_3_WAIT_UNTIL_E2EE_SESSION_ESTABLISHED` shares enum value 2002 with `STAGE_3_ENCRYPT` [L9za]. It is logged when `sendMessageE2ee` rejects with its session error [Em8I].
- **The send is HTTP, not a WebSocket frame.** Both branches end in `fBUP._postSendMsg → _request` with `method: "post"`. The WSS API table [Qtro] lists only E2EE signal commands and `SYNC_MESSAGE.*`, so the message send paths are not tunnelled over the socket.
- **The temp id is replaced by delete plus insert, not UPDATE.** `updateMessageSendSuccess` [bdot] deletes the local-id row and inserts a copy keyed by the server `msgId` with `status = MSG_SENT`. `_sentMessage` also calls `deleteMessageById(localMsgId)` in parallel [Em8I]. The re-insert only happens when the row is still in `cacheMessageLocalSend`, and when it is neither deleted nor a local duplicate.
- **Socket echo can beat the API response.** If the server pushes your own message (`uidFrom == "0"`) before the HTTP response, `_addMessages` cancels the pending request with `MsgArrivedBeforeAPIResponse` [XS0u].
- **Failure persistence:** the ordinary failure callback deletes the temp row and `_handleMessageFailure` inserts a fresh local row with `MSG_FAIL` and resend metadata through `XS0u.addFailedMessage → addLocalMessage`. These are separate operations. Cancellation, invalid-group, fallback-upload and recognized 1:1 error-info branches differ. Single-photo resend data may additionally go to `Core.TempBlob` [afi+]. See [the failure evidence and exceptions](zalo-send-conversation-evidence.md).
- **Conversation writes:** `3OF5.onReceiveNewMessages → mergeConv → updateInDB → TeMN.addOrUpdate → Core.Conversation.insert`. Existing rows can change `firstSmsLocalId`, `lastSmsLocalId`, `preLastSmsLocalId`, `outside`, `numMsg`, `respondedByMe`, `infoCheckSearch`, `topOut`, and `localType`, subject to merge conditions. New rows also initialize `isGroup`, `pinned`, and `label`; `userId` is the key. `verified` and `cloudMore` are removed before persistence. See [the column-by-column rules](zalo-send-conversation-evidence.md).
- **Success nuance:** E2EE send success directly calls the conversation manager in `bdot.updateE2eeLocalMessage`. Plain HTTP success should not be described as necessarily doing so; its server echo takes the receive path.

## 8. Sequence: Zalo PC receives a message

```mermaid
sequenceDiagram
  autonumber
  participant SRV as Zalo server
  participant WS as WebSocket [8RMw]
  participant CH as Chat handler [fdn9]
  participant E2 as Signal protocol
  participant PR as Chat processor [dThN._processChatMessages]
  participant ZS as ZStorage [XS0u]
  participant UP as SQLite utility process
  participant DB as Core/Message/{convId}.db + Core/Index.db
  participant UI as Stores / UI

  SRV->>WS: Binary frame (4-byte header: version, cmd, subCmd, then JSON)
  WS->>WS: _onMessage, _processEventBlob, _onRawData, _decrypt, _decompress
  WS->>WS: _onData: _getDataHanlder(cmd, subCmd)
  Note over WS: oQzU.isApiCommand gives the API handler. fdn9.isChatCommand gives chat. Otherwise ctrl
  WS->>CH: preParseData then onOnlineData(cmd, subCmd, payload)
  alt cmd 501 PUSH_MSG_1_1, 521 PUSH_MSG_GROUP, 570 GET_MSG, 534 PUSH_MISS_MSG (also 502/522 status, 504/524 clear unread)
    CH->>CH: _processMessage, then _onMsgData, then processSuccessData
  else cmd 551 RECEIVE_ONEONE, 552 RECEIVE_GROUP, 535 PUSH_MISS (E2EE)
    CH->>CH: Wait for signal init and offline E2EE queue
    CH->>E2: _decryptMsgE2ee(payload.data)
    E2-->>CH: msgs / groupMsgs / pageMsgs with e2ee = true
    CH->>CH: _processMessage, then processSuccessData
  else cmd 553 / 554 DELIVER_SEEN (E2EE ack)
    CH->>E2: signalProtocolManager.handleAckMessage
  else cmd 533 HAS_MSG
    CH->>CH: _onHasMsg
  end
  CH->>CH: preProcessChatMsgs: msgs (msgKey = uidFrom), groupMsgs (msgKey = "g" + idTo), pageMsgs
  CH->>CH: __gotData: src = SOCKET or MISS_MSG, emit QUEUE_OVERFLOW if a queue has evict = 1
  CH->>PR: onMessage({messages, saveActionId, statusMap: {delivered, seen, clearUnreads}})
  PR->>PR: Apply chat.delete / chat.undo and clearUnreads (unread point, MsgInfo.unreadInfo is flushed every 10 min [1Abx])
  PR->>UP: delivered and seen: RZHG.update / processSeenFromServer, then _saveToDB: fAKS.addOrUpdate(MsgInfo.ConvMsgStatus, {userId: convId, data: {uid: {seen, deliver, lastCheck}}})
  PR->>UP: inbound status: XS0u.updateMessage → Core.Message.update(status, partition convId)
  PR->>ZS: storage.addMessages(convId, msgs, saveActionId) (queued, one batch at a time)
  ZS->>ZS: _addMessages: dedupe on uidFrom_cliMsgId (smaller msgId wins via updateMsgId), local/server time pairing, transformMessageFromServer
  ZS->>UP: _setMessage: Core.Message.insertMulti(msgs, {partition: convId, replace: true})
  UP->>DB: INSERT OR REPLACE into message partition
  ZS->>ZS: On success: publishZStorageAddDbMessagesEvent, remove e2ee_deciphered rows, saveChatData(saveActionId)
  Note over ZS,DB: Terminal write retry failure also saves the cursor before rejecting (discard branch)
  par Side writes
    ZS->>UP: receiveMediaFromMessage (images, files, links)
    ZS->>UP: Core.Notifications.insertMulti (mentions of me)
  end
  ZS->>ZS: convInfoDataManager.onReceiveNewMessages(convId, msgs)
  ZS->>UI: ZStorageAddMessagesEvent (conversation, messages, images, files, links, mentions)
  ZS->>ZS: unreadDataManager.onReceiveNewMessages(convId, {msgId, msgTime}, msgs)
  PR->>UI: callback {type: CONVERSATION, action: "new_messages"}
```

**Ordering caveat [observed]:** `_addMessages` schedules the message-write promise and conversation/preview processing separately. Conversation persistence is not atomic with message insertion, and its manager does not await `updateInDB`. Cursor saving belongs to the message-write/retry path (including its terminal discard branch), not a combined message+conversation transaction.

What this settles:

- **Command numbers** [Qtro, A9FD]: 1:1 push is 501 and group push is 521. Status pushes are 502 and 522, clear-unreads are 504 and 524, `HAS_MSG` is 533, `PUSH_MISS_MSG` is 534, `GET_MSG` is 570. E2EE receive is 551 (1:1) and 552 (group), with 535 for push-miss and 514 for group offline. E2EE delivered/seen acks are 553 and 554.
- **Group vs 1:1** is decided by the payload array, not the cmd alone. `groupMsgs` get `msgKey = "g" + idTo` and `isGroup = true` [fdn9]. That `g` prefix is also the conversation id prefix (`MAX_CONVERSATION_ID = "g999…"`).
- **Dedupe** happens in `_addMessages` with `checkDuplicate(convId, msg)` keyed on `uidFrom_cliMsgId`. When both sides have the message, the smaller msgId is kept and the other is rewritten with `updateMsgId` [XS0u].
- **Cursor advancement has a discard exception.** `XS0u.setMessage` calls `_successWriteData(saveActionId) → saveChatData` after a successful insert, **and also after terminal retry exhaustion before rejecting the promise**. The latter logs “discard list msg”. Cursor persistence therefore does not always prove message persistence; the previous “only after the write succeeds” handoff claim was too strong. A crash before either branch saves the cursor leaves the old cursor, but static reading alone does not guarantee server replay or recovery.
- **Delivered and seen live in `MsgInfo.ConvMsgStatus`, one row per conversation, not in per-message columns.** `RZHG` merges `statusMap.delivered` and `statusMap.seen` into `{uid: {seen, deliver, lastCheck}}` and writes it with `fAKS.addOrUpdate(MsgInfo.ConvMsgStatus, …)` [RZHG]. Delivered acks are queued until offline sync finishes. The `MsgInfo.MsgInfo` table has `seenUids` and `deliveredUids` columns, but nothing in any bundle writes to it, so it looks like a leftover schema. The earlier guide said seen and delivered were written into `MsgInfo.seenUids/deliveredUids`. That was wrong.
- **The unread point** goes to `MsgInfo.unreadInfo`, flushed every 10 minutes by `1Abx` through `fAKS.setUnreadPoint`.

### 8a. The PC sends plain delivered/seen receipts

**[observed static code]** Eligible socket/poll messages enter `dThN._processChatMessages → sendDelivered`; `ack_seen.queue_enable` optionally routes through `wYG4` (batches of 50, configured delay or 150 ms). Read/clear-unread processing enters `3OF5.Qv.clearUnreadConversation → sendClearUnreadToServer → dThN.sendSeen`. `ack_seen.v2_enable` chooses the API variant. Actual remote defaults were not observed.

| Receipt | 1:1 HTTP POST | Group HTTP POST |
|---|---|---|
| Delivered | `/api/message/delivered` or `/api/message/deliveredv2` | `/api/group/delivered` or `/api/group/deliveredv2` |
| Seen | `/api/message/seen` or `/api/message/seenv2` | `/api/group/seen` or `/api/group/seenv2` |

These `fBUP` functions AES-encode serialized request parameters. Outgoing delivered acknowledgement is scheduled alongside message storage, **not after its successful completion**. Sending a receipt is distinct from persisting receipts received from others. Inbound plain status pushes 502/522 update conversation watermarks in `MsgInfo.ConvMsgStatus` **and** stored `Core.Message.status` via `dThN._processUpdatedStatusMessages` / `RZHG.updateSeenStatusForConversation → XS0u.updateMessage`. They do not write the separate `MsgInfo.MsgInfo.seenUids/deliveredUids` columns.

See [receipt triggers, payloads, retry settings and source anchors](zalo-sync-receipts-evidence.md).

### 8b. Gap sync (sync-v2): history comes from the phone

The earlier version of this diagram said the PC asks the Zalo server for missing ranges. The code says otherwise. The sync-v2 worker pulls conversations and messages **from the user's phone**: `getConversationsFromMobile`, `closeConversationRemoteDatabase`, and the WSS API list has `SYNC_MESSAGE.REQUEST`. Requests carry the session identity key pair and a temp key. Their values were not inspected.

```mermaid
sequenceDiagram
  autonumber
  participant EV as Range triggers [3OF5 class hde, l6ff]
  participant MGR as missing-message-range-manager
  participant DB as Sync.db missing_message_range
  participant CV as Conversation sync [l6ff "sync-conversation-macro-client"]
  participant MS as Message sync tasks [gJ9g]
  participant PH as User's phone (via +bsT sync service)
  participant IM as Import service [CdmT Rl]
  participant WK as Import sub-worker [Cv+n]
  participant MSG as Core.Message [gogR adapter]

  EV->>MGR: addMissingRange({convId, fromTs, toTs, reason, status})
  Note over EV: first_login (0..now), e2ee_change_device (last online..now), overflow_queue (onDoneCheckOverflow: last online..now), db_corruption (full: universal convId, partial Message partition: convId = partition file name), first_sync (lastSyncConvSuccessTs == 0)
  MGR->>DB: insert, id = convId_fromTs, skipped if a row with a larger toTs exists
  CV->>MGR: getAndMergeOverlappingRangesByConvId(universal)
  MGR->>DB: merge overlaps in one transaction (deleteMulti + insertMulti)
  loop Pages of conversations
    CV->>PH: getConversationsFromMobile(fromTs, toTs, batch)
    PH-->>CV: conversations (convId, lastTs)
    CV->>CV: handleMissingMessageRanges: split universal range per conversation (NEED_SYNC_PREVIEW or NEED_SYNC_OTHER_MESSAGES)
    CV->>MGR: addMultiMissingRanges(per-conversation ranges)
    CV->>CV: importConversations, updateConversationPreviews
  end
  CV->>MGR: deleteMultiRanges(universal ranges), setLastSyncConvSuccessTs
  loop Each per-conversation range task
    MS->>PH: syncMessages(range, batch)
    PH-->>MS: messages
    MS->>IM: normalize (SYNC_MOBILE_DB), insertMessages
    IM->>WK: route 10 IMPORT_MESSAGE
    WK->>MSG: group by toUid, insertMulti(partition, replace=false, optimized=true)
    MSG-->>WK: success/fail rows
    WK->>WK: successful rows: media / Res / TTL writes
    WK-->>IM: success/fail ids or INSERT_FAILED
    IM-->>MS: batchLost only on INSERT_FAILED; success rows: search/media notification
    Note over IM,MSG: Partial failed ids alone do not mark batchLost; follow-up writes are not atomic with message insertion
    MS->>MS: return lastTs / hasMore to range task
    alt hasMore
      MS->>MGR: updateRange(id, toTs = lastTs, PREVIEW becomes OTHER_MESSAGES)
    else Range done
      MS->>MGR: deleteRange(convId_fromTs)
    else MSG_IMPORT_FAILED
      MS->>MS: keep the range for the next sync
    else Other error
      MS->>MS: retry once at LOW priority. Partition not found deletes the range. Otherwise stop at max retries
    end
  end
```

- Range fields are `id, convId, fromTs, toTs, reason, status` [6Lm6]. Reasons are `overflow_queue`, `e2ee_change_device`, `first_login`, `db_corruption`, `first_sync`, `full_resync`. Statuses are `NEED_SYNC_CONVERSATION = 0`, `NEED_SYNC_PREVIEW = 1`, `NEED_SYNC_OTHER_MESSAGES = 3` [0Qt+]. All **[observed]**.
- `full_resync` ranges are built in memory for that run and are not inserted [l6ff].
- **The phone insert path is direct worker import [observed].** `CdmT.gl.syncMessages → El.insertMessages → Rl.insertToDb → wl` posts `IMPORT_MESSAGE = 10` to `Cv+n`; its importer groups by conversation and calls the `gogR` SQLite adapter → `Core.Message.insertMulti({partition: toUid, replace:false, optimized:true})`. `CdmT` is in the **shared-worker** bundle omitted from the previous merged selection. It does not pass through `XS0u._addMessages`.
- **Preview/recent import** uses `CdmT.cl.syncPreviewMessages → handleQuerySuccess → updatePreviewMessageAndInsertToDb` plus accumulated recent-message insertion; preview insertion is awaited before preview update. The history/range path uses `gl.syncMessages`. Both are detailed in [the importer evidence](zalo-sync-receipts-evidence.md).
- **Error boundary:** `INSERT_FAILED` becomes `batchLost` / `MSG_IMPORT_FAILED`, retaining the range. A returned partial failed-ID list alone does not set `batchLost`. Media/Res/TTL and search follow-ups do not form one transaction with message insertion. The separate `XS0u` `SYNC_MOBILE_DB` branch also selects `replace:false`, but is not the traced sync-v2 importer.

## 8c. Public-source cross-check

The [public-source report](zalo-public-research.md) compares official sync/storage documentation, the April 2022 E2EE whitepaper, the current official E2EE FAQ, original forensic publication metadata and historical VNG architecture presentations. Public evidence supports device-resident history but does not independently prove the exact client write order or current backend products. The 2022 protocol paper and current deployment wording are not reconciled; shipped E2EE code does not prove universal deployment.

“Only E2EE messages are encrypted” would be too broad: the traced ordinary send also AES-encodes request parameters and uses protected transport. The narrower observation is that the **end-to-end message-encryption stage** runs only for the E2EE type. This says nothing about confidentiality from the service for ordinary messages.

## 8d. Direct web-release storage check

The unauthenticated public `chat.zalo.me` release (declared v26.11.10, build token `081738ba2350940a6b28`) contains an actual IDB adapter, not just desktop-compatible schema definitions: `cF85.L.create → indexedDB.open`, `R._createTable → createObjectStore/createIndex`, and `V._insertOrReplace → objectStore.put`. Missing adapter settings default to IDB through `JTyQ` and `qLCR`; saved account-specific settings can differ. These are **[observed static code]** facts, not authenticated runtime observations.

Naming code yields Core IDB `zdb_<userId>` **[inferred from code]**. The desktop's per-conversation Message partitioning is SQLite-specific and must not be carried over to browser storage. The selected web Core schema exports `ZInstant` where the inspected desktop target exports `TempBlob`. Version gates (Core 76/77), actual account adapter choice, executed writes and browser storage contents remain unobserved. `web.zalo.me` could not be resolved in this environment; no redirect was observed.

See [web storage evidence](zalo-web-storage-evidence.md) and its [URL/hash manifest](zalo-web-storage-manifest.json) for exact public-bundle offsets, module names, REA limitations and rebuild steps.

## 9. What is still not known

- Runtime flags selecting legacy/v2 receipt queues and importers; authenticated web adapter state; frequency and recovery consequences of terminal receive-write discards or partial import failures.
- Current E2EE deployment scope and present server architecture. Public protocol/architecture sources do not establish either universally.
- Where the per-user cipher key comes from, plus the SQLCipher KDF and page settings (left out on purpose).
- The function that turns a partition value into a file name. Its output is confirmed from the other direction: the corruption handler reads the conversation id back from the partition file name.
- Account-specific runtime web adapter selection, active version gates, authenticated message-write reachability, browser retention and quota behavior (public shipped web code was inspected; see §8d).
- The 52 integrity mismatches `rea` reported are unpacked native binaries. Re-signing is a likely cause, but it was not verified.

## 10. Who writes each DB (summary)

The full per-table list, with module, method, op and trigger for each row, is in [`zalo-pc-db-writers.md`](zalo-pc-db-writers.md). The highlights, all **[observed]** unless tagged otherwise:

| DB | Main writers and triggers |
|---|---|
| Core: `message` | Send: `ZStorage.addLocalMessage` (temp row), success `bdot.updateMessageSendSuccess` (delete local id, insert server id), ordinary failure `addFailedMessage → addLocalMessage` (new local failed row). Receive: `ZStorage._addMessages` → `Core.Message.insertMulti`. Phone sync: `CdmT → Cv+n → gogR → Core.Message.insertMulti(replace:false)`; receipts also UPDATE `Message.status` |
| Core: `conversation` | `3OF5.onReceiveNewMessages / mergeConv / updateInDB → TeMN.addOrUpdate → Core.Conversation.insert`; bounds, count, respondedByMe, search metadata and conditional state updates. See §7 and the linked evidence for initialization and merge conditions |
| Core: contacts and groups | `friend` / `friends_info` from `JWY6` (friend list and profile refresh). `group` / `group_info` from `8apa` and `gm+A` (group list, create, rename, member events) |
| Core: per-conversation state | `unread_conv` (`hkvp` repo), `preview_message` (`GSHL` repo), `notifications` (mentions of me), `star_message`, `label`, `topic_v2` / `group_topics` / `board_suggest` / `poll` / `todo` |
| Core: cloud and media | `zcloud` (`zkmc`, My Cloud sync), `zcloud_upload` (`P6F4`, auto-upload queue), `cloud_segment`, `temp_blob` (photo send failure, `afi+`). `image` / `file` / `link` go to **Core or Media depending on the remote flag `change_media_db.should_use_new_media_db_flow`** [1erv]. Mobile sync always writes Media |
| Core: E2EE store | `e2ee_session` + `e2ee_deciphered` in one transaction on decrypt. Prekey, identity and group stores are in GpwQ. `e2ee_meta` in Core is legacy, read only to migrate into E2ee.E2eeMeta |
| MsgInfo | `ConvMsgStatus` (delivered and seen, per conversation) from `RZHG`. `unreadInfo` (10-min flush, `1Abx`). `MsgUrgency` (`h5Sw`). `TTLItem` (`Ceyj`). `MsgInfo`, `Quotes`, `ThreadMsg`, `ThreadHis`: **no writer found** |
| Reaction | `reaction` / `unread_react` from the reaction manager `ofhN` (flushes its cache). `effect_res` from `zq+o`. `live_emoji` |
| Res | `res` / `ref` from `IJ+6.writeThoughCacheByMessage` on message receive, and from the sync worker. `SyncDownload` (`POdc`, cross-device "downloaded" state). `meta`: deletes only, insert **[unresolved]** |
| E2ee | `e2ee_metadata`, `e2ee_registration` (DI repos in GpwQ). `device_list` (TrustStorage, on server device list and linking) |
| Trust (shared) | `trust_identity` + `link_history` in one transaction when QR device-linking completes. `enclave_root`, `enclave_keyring`: **no writer found** |
| Sync | `missing_message_range`, see 8b |
| Preferences | `ai_translation_settings` / `ai_translation_consent` (DI adapters). `reminder_extra` (`TKik`: patch, 60-s prune) |
| Profile | `alias`: writer `W7LR.saveAll` exists, but nothing calls it **[unresolved]** |
| Storage (shared, plain) | `info-cache` (`ej3F`, a DB-backed localStorage stand-in with a 5-s debounce), `cocos-res`, `db-stchecksum`. `retry-cache` and `friend-blocked`: effectively unused |
| SecureLocalstorage (shared, plain) | `async-store` through `igA5.set*Async` (about 15 call sites) |
| Qos (shared, plain) | `qoslogv2` (`v3Dh`, timed upload queue). `actionlog`: no writer |
| ZLog, Search | No DAL writers (ZLog writes plain files. `Search.idx_queue` is used only by backup restore) |
| `ftsm_<uid>.db` | Outside the DAL: `window.$zsqlite` in `preload-shared-worker.js` creates an FTS5 `searchIndex` table and writes it from the shared-worker task manager |
| Meta, DBState, Migrate | `partition_key` (Meta, written by the query engine for partitioned tables). `data_transform` (DBState, field-encryption migrater). `Migrate/Changes` and `Migrate/Subjects` (IDB→SQLite migration log and checkpoints) |

The 15-entry DB registry [+ExH] has Core, MsgInfo, Qos, Reaction, Search, Storage, Res, SecureLocalstorage, ZLog, Media, E2ee, Sync, Trust, Profile and Preferences. Meta and DBState are defined separately. **Why the shared DBs are plain:** the SQLCipher converter only queues `DBRoot/<userId>/` DBs, and its `buildSharedState(){}` is empty in both `preload-sqlite.js` and `utility-process-sqlite.js` **[observed code; the link to the on-disk state is inferred]**.

## How this was verified

1. Extracted `app.asar` with `npx @electron/asar extract` into a scratch directory.
2. Split the big bundles into one file per webpack module with a small `oxc-parser` script (from `rea/node_modules`). The bundles were `default-login-main-startup-shared-worker-znotification` (3,322 modules), `sync-v2-sub-worker` (4,960), `trust-worker` (108), `default-main-startup-shared-worker` (89) and `main-startup` (129). About 5,185 unique modules in total.
3. Ran `rea analyze-javascript-application <dir> --artifact-format directory --source-paths-json <list> --detail summary --evidence_output <bundle> --integrity-policy record-and-continue`. The input was the 11 key modules (`Em8I`, `L9za`, `HvYi`, `3+/x`, `61KI`, `cRcd`, `ZK3Q`, `8RMw`, `6Lm6`, `pRxM`, `ex88`). rea parsed all of them (the whole bundles had parsed 0), and its summary view covered 41 of 41 items. rea leaves about 17,700 semantic unknowns on this minified code, so call chains were confirmed by reading the pretty-printed modules (`prettier`), following `n("<id>")` imports.
4. Built a regex index of `.<Table>.<op>(` and `runTransactionV2([...])` across all modules as a lead list. Three parallel sub-agents then traced writers per DB group, and I spot-checked their key claims (`RZHG._saveToDB` → `MsgInfo.ConvMsgStatus`, the Media repos in `rBRb`, `buildSharedState(){}`, the FTS5 `searchIndex`).

Key modules: send `Em8I` (ChatBox), `XS0u` (ZStorage), `bdot` and `/7c0` (message handler), `dThN.sendMsgObject` and `fBUP` (HTTP API), `ZK3Q` (E2EE send). Receive: `8RMw` (socket), `fdn9` (chat handler), `dThN._processChatMessages`, `XS0u._addMessages`, `RZHG` (status). Gap sync: `3OF5` (range triggers), `default-main-startup-shared-worker` (range manager and repository), `l6ff` (conversation sync), `gJ9g` (message range tasks), `Z182` and `0Qt+` (range split and enums). Constants: `Qtro`, `A9FD`.

---

## Appendix: tables per DB (extracted from the bundle)

Types: string, integer, boolean, float, json, blob, snowflake. A trailing `?` means nullable.

### Core

- **ava_history** — `submit_dttm`:integer, `orient`:json, `size`:json, `fileName`:string
  - indices: UNIQUE primary(submit_dttm)
- **avatar** — `userId`:string, `url`:string
  - indices: UNIQUE primary(userId)
- **board_suggest** — `groupId`:string, `actionId`:string
  - indices: UNIQUE primary(groupId,actionId)
- **catalog_db** — `ownerId`:string, `isDefault`:boolean, `created_time`:integer, `catalog_id`:string, `catalog_name`:string, `version_catalog`:integer, `catalog_photo`:string, `totalProduct`:integer, `path`:string
  - indices: UNIQUE primary(catalog_id)
- **cloud_segment** — `cloudFirstSmsLocalId`:string?, `cloudSegmentCheck`:json, `cloudSegmentCheckAutoFetch`:json, `conversationId`:string, `hasMore`:integer, `lastCloudVerifiedDttm`:integer?, `lastDeletedMsgID`:snowflake?, `lastGetMaxRecentTs`:integer?, `maxCloudMsgId`:snowflake?
  - indices: UNIQUE primary(conversationId)
- **conversation** — `userId`:string, `localType`:integer?, `outside`:integer?, `isGroup`:boolean?, `firstSmsLocalId`:string?, `respondedByMe`:boolean?, `numMsg`:integer?, `infoCheckSearch`:json?, `syncFromMobile`:boolean?, `lastActionId`:string?, `lastSmsLocalId`:string?, `topOut`:string?, `topOutImprTimeOut`:string?, `topOutTimeOut`:string?, `pinned`:integer?, `label`:integer?, `preLastSmsLocalId`:string?
  - indices: UNIQUE primary(userId)
- **download_retry** — `url`:string
  - indices: UNIQUE primary(url)
- **e2ee_deciphered** — `key`:string, `content`:string, `ts`:integer
  - indices: UNIQUE primary(key)
- **e2ee_group** — `id`:string, `sessions`:json?, `sessionsInfo`:json?, `enabledGroups`:json?, `refetchedUsers`:json?, `rqdReinitGroups`:json?, `rqdResetKey`:json?, `staleUsers`:json?, `ts`:integer?, `cipherId`:string?, `resetKeyAt`:integer?
  - indices: UNIQUE primary(id)
- **e2ee_hash** — `sha256`:string, `ts`:integer
  - indices: UNIQUE primary(sha256)
- **e2ee_identity** — `keyId`:string, `keyPair`:json, `ts`:integer?, `regId`:integer?, `version`:integer?
  - indices: UNIQUE primary(keyId)
- **e2ee_meta** — `identifier`:string, `devices`:json, `errorInitAll`:boolean?, `waiting`:boolean?, `upgrading`:boolean?
  - indices: UNIQUE primary(identifier)
- **e2ee_prekey** — `keyId`:integer, `keyPair`:json, `ts`:integer?, `regId`:integer?, `version`:integer?
  - indices: UNIQUE primary(keyId); regId(regId)
- **e2ee_session** — `identifier`:string, `record`:string
  - indices: UNIQUE primary(identifier)
- **e2ee_signed_prekey** — `keyId`:integer, `keyPair`:json, `ts`:integer?, `regId`:integer?, `version`:integer?
  - indices: UNIQUE primary(keyId)
- **file** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `type`:string?, `cliMsgId`:string?, `id`:integer?, `updateTime`:integer?, `localPath`:string?, `downloadError`:boolean?, `folderPath`:string?, `dimension`:json?, `ttl`:integer
  - indices: UNIQUE primary(msgId); sendDttm(sendDttm); userId_sendDttm_msgId(userId,msgId,msgId)
- **friend** — `userId`:string, `username`:string?, `displayName`:string, `zaloName`:string, `avatar`:string, `bgavatar`:string?, `cover`:string?, `gender`:integer?, `dob`:integer, `sdob`:string, `status`:string?, `phoneNumber`:string, `isFr`:integer, `isBlocked`:integer?, `lastActionTime`:integer?, `lastUpdateTime`:integer?, `isActive`:integer?, `key`:integer?, `type`:integer, `isActivePC`:integer?, `isActiveWeb`:integer?, `isValid`:integer?, `userKey`:string?, `accountStatus`:integer?, `oaInfo`:json?, `oa_status`:json?, `user_mode`:integer?, `globalId`:string?, `createdTs`:integer?, `lastOnlineTime`:integer?, `_lastRequestTime`:integer?, `bizInfo`:json?, `zentInfo`:json?, `globalNoiseId`:string?
  - indices: UNIQUE primary(userId)
- **friends_info** — `userId`:string, `username`:string?, `displayName`:string, `zaloName`:string, `avatar`:string, `bgavatar`:string, `cover`:string?, `gender`:integer?, `dob`:integer, `sdob`:string, `status`:string?, `phoneNumber`:string, `isFr`:integer, `isBlocked`:integer?, `lastActionTime`:integer?, `lastUpdateTime`:integer?, `isActive`:integer?, `key`:integer?, `type`:integer, `isActivePC`:integer?, `isActiveWeb`:integer?, `isValid`:integer?, `userKey`:string?, `accountStatus`:integer?, `oaInfo`:json?, `oa_status`:json?, `user_mode`:integer?, `globalId`:string?, `createdTs`:integer?, `lastOnlineTime`:integer?, `friendRequestFetchTime`:integer?, `friendRequestRead`:boolean?, `_lastRequestTime`:integer?, `friendRequestMsg`:string?, `friendRequestSource`:integer?, `friendRequestType`:integer?, `friendRequestSrc`:integer?, `friendRequestSortOrder`:integer?, `userRank`:string?, `bizPkg`:json?, `bizInfo`:json?, `zentInfo`:json?, `globalNoiseId`:string?
  - indices: UNIQUE primary(userId)
- **global_noiseid** — `userId`:string, `globalId`:string
  - indices: UNIQUE primary(globalId)
- **group** — `desc`:string, `type`:integer, `creatorId`:string, `totalMember`:integer, `topMember`:json, `topic`:json?, `visibility`:integer, `userId`:string, `isGroup`:boolean, `displayName`:string, `avatar`:string, `bgavatar`:string, `authorId`:string?, `lastUpdate`:integer?, `defaultAvatar`:boolean?, `memberIds`:json?, `e2ee`:integer?, `version`:string?, `subType`:integer?, `globalId`:string?, `status`:integer?
  - indices: UNIQUE primary(userId)
- **group_info** — `memberIds`:json, `maxMember`:integer, `setting`:json, `lastUpdate`:integer, `topMember`:json, `pendingApproveHintShow`:integer?, `pendingApproveUsers`:json?, `userId`:string, `pendingApprove`:integer?, `adminIds`:json?
  - indices: UNIQUE primary(userId)
- **group_topics** — `conversationId`:string, `topics`:json, `boardVersion`:integer, `lastFetch`:integer
  - indices: UNIQUE primary(conversationId)
- **image** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `subType`:integer?, `type`:string?, `cliMsgId`:string?, `localPath`:string?, `id`:integer?, `previewThumb`:string?, `updateTime`:integer?, `ttl`:integer, `width`:integer?, `height`:integer?
  - indices: UNIQUE primary(msgId); userId_sendDttm_msgId(userId,msgId,msgId)
- **label** — `color`:string, `createTime`:integer, `emoji`:string?, `id`:integer, `conversations`:json, `offset`:integer, `text`:string, `textKey`:string?
  - indices: UNIQUE primary(id)
- **link** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `type`:string?, `cliMsgId`:string?, `id`:integer?, `updateTime`:integer?, `ttl`:integer, `previewThumb`:string?
  - indices: UNIQUE primary(msgId); userId_sendDttm_msgId(userId,msgId,msgId)
- **mention** — `msgId`:integer, `userId`:string
  - indices: UNIQUE primary(msgId)
- **message** — `msgId`:string, `cliMsgId`:string, `toUid`:string?, `msgType`:integer, `sendDttm`:string, `message`:json, `updateMemberIds`:json?, `act`:string?, `action`:string?, `eventInfo`:json?, `src`:integer?, `status`:integer?, `notify`:string?, `mentions`:json?, `quote`:json?, `serverTime`:string?, `fromUid`:string?, `dName`:string?, `localDttm`:integer?, `ttl`:integer?, `st`:integer?, `at`:integer?, `cmd`:integer?, `originMsgType`:string?, `subState`:integer?, `e2eeStatus`:integer?, `sequenseId`:integer?, `isLocalMsgId`:boolean?, `properties`:json?, `originTs`:string?, `subType`:integer?, `localPath`:string?, `folderPath`:string?, `root`:integer?, `syncFromMobile`:boolean?, `topOut`:string?, `topOutTimeOut`:string?, `topOutImprTimeOut`:string?, `previewThumb`:string?, `refMessageId`:string?, `urgency`:integer?, `dimension`:json?, `extra`:json?, `_friendRequestData`:json?, `content`:string?, `isErrorInfo`:boolean?, `hasReact`:boolean?, `uidSenderDel`:string?, `footer`:json?, `sendErrorCode`:integer?, `__isUpdateMessage`:boolean?, `__updateData`:json?, `width`:integer?, `height`:integer?, `zipKey`:string?, `resend`:json?, `forwardFail`:string?, `cancelled`:boolean?, `z_parsedTokens`:json?, `isLastMsg`:boolean?, `isSelected`:boolean?, `textArguments`:json?, `msgText`:string?, `actionText`:string?, `platformType`:integer?, `oldMsgId`:string?, `vOrient`:integer?, `fileSize`:integer?, `upSrc`:integer?, `reader`:integer?, `sequenceId`:integer?, `staredDttm`:integer?, `reference`:json?, `paramsExt`:json?
  - indices: UNIQUE primary(msgId); UNIQUE userId_sendDttm_msgId(toUid,sendDttm,msgId); userId_msgType_sendDttm(toUid,msgType,sendDttm); msgType_sendDttm(msgType,sendDttm)
- **notifications** — `type`:integer, `uid`:string, `ts`:integer, `toUid`:string?, `msgId`:string?
  - indices: UNIQUE primary(ts)
- **poll** — `group_id`:string?, `updater`:string?, `creator`:string, `question`:string, `options`:json, `joined`:boolean, `closed`:boolean, `poll_id`:integer, `allow_multi_choices`:boolean, `allow_add_new_option`:boolean, `is_anonymous`:boolean, `poll_type`:integer, `created_time`:integer, `updated_time`:integer, `expired_time`:integer, `is_hide_vote_preview`:boolean?, `poll_version`:integer?, `msgId`:string?, `cliMsgId`:string?, `id`:integer?, `num_vote`:integer
  - indices: UNIQUE primary(poll_id)
- **preview_message** — `convId`:string, `msgId`:string, `dName`:string, `message`:json, `messageType`:json, `messageTime`:string, `isGroup`:boolean, `fromUid`:string?, `toUid`:string?, `urgencyLevel`:integer?, `properties`:json?, `mentions`:json?, `ttl`:integer?, `cliMsgId`:string?, `status`:integer, `substate`:integer?, `computedMessage`:string?, `computedIcon`:string?
  - indices: UNIQUE primary(convId); messageTime(messageTime)
- **product_db** — `price`:string, `description`:string, `product_id`:string, `product_name`:string, `currency_unit`:string, `product_photos`:json, `create_time`:integer, `catalog_id`:string, `owner_id`:string
  - indices: UNIQUE primary(product_id)
- **quick_message** — `id`:integer, `keyword`:string, `type`:integer, `createdTime`:integer, `lastModified`:integer, `message`:json, `media`:json?, `version`:integer
  - indices: UNIQUE primary(id)
- **refresh_token** — `uid`:string, `encK`:string, `refreshToken`:string
  - indices: UNIQUE primary(uid)
- **star_message** — `msgId`:string, `userId`:string, `staredDttm`:integer
  - indices: UNIQUE primary(msgId); staredDttm(staredDttm)
- **sticker** — `id`:integer, `cateId`:integer, `type`:integer, `text`:string, `uri`:string, `fkey`:integer, `status`:integer, `stickerUrl`:string, `stickerSpriteUrl`:string, `stickerWebpUrl`:string?, `totalFrames`:integer, `duration`:integer, `effectId`:integer, `checksum`:string?, `ext`:integer?, `source`:integer?, `fss`:string?, `fssInfo`:string?, `version`:integer?, `extInfo`:json?, `fetchTs`:integer, `updateState`:integer?, `recentItemType`:string?, `recentItemId`:string?
  - indices: UNIQUE primary(cateId,id)
- **temp_blob** — `clientId`:integer
  - indices: UNIQUE primary(clientId)
- **todo** — `id`:string, `creator`:string, `updateTime`:integer, `createTime`:integer, `assignees`:json, `dueDate`:integer, `content`:string, `description`:string, `extra`:json, `dateDefaultType`:integer, `status`:integer, `watchers`:json, `personalBoardType`:integer, `dingTimes`:integer?, `schedule`:json?, `attach`:json?
  - indices: UNIQUE primary(id)
- **topic_v2** — `editorId`:string?, `emoji`:string, `color`:integer, `groupId`:string, `creatorId`:string?, `editTime`:integer, `eventType`:integer?, `responseMem`:json?, `params`:json, `type`:integer, `duration`:integer?, `repeatData`:json?, `createTime`:integer, `repeat`:integer, `startTime`:integer, `id`:string, `action`:integer?, `listRespMem`:json?, `creatorUid`:string?, `toUid`:string?, `editorUid`:string?, `repeatInfo`:json?
  - indices: UNIQUE primary(groupId,id)
- **ttlmsg** — `globalDelMsgId`:string, `ts`:string, `expired`:integer, `type`:integer, `conversationId`:string, `clientDelMsgId`:string
  - indices: UNIQUE primary(globalDelMsgId); expired(expired)
- **unread_conv** — `convId`:string, `smsUnreadCount`:integer, `smsUnreadNotCount`:integer, `mentionUnreadCount`:integer, `strangerUnreadCount`:integer, `lastProcessMsgId`:string, `lastSeenReactId`:string, `unreadMark`:json?, `lastProcessMsgTime`:string
  - indices: UNIQUE primary(convId); lastProcessMsgId(lastProcessMsgId)
- **uploaded_file_thumb** — `checksum`:string, `url`:string, `dimension`:json
  - indices: UNIQUE primary(checksum)
- **zcloud** — `action`:integer, `noiseId`:string, `actionType`:integer, `ts`:integer, `cliTs`:integer, `msgInfo`:json, `mediaInfo`:json, `verified`:integer?, `encryptInfo`:json?, `zKey`:string?, `zDate`:integer?, `zSize`:integer?, `zConv`:string?, `zType`:string?, `cloudInfo`:json?, `localPath`:string?
  - indices: UNIQUE primary(noiseId); zKey(zKey); UNIQUE zSize(zSize,noiseId); UNIQUE zDate(zDate,noiseId); UNIQUE zType(zType,noiseId); UNIQUE zConv_zType(zConv,zType,noiseId); UNIQUE zConv_zSize(zConv,zSize,noiseId); UNIQUE zConv_zDate(zConv,zDate,noiseId)
- **zcloud_upload** — `convId`:string, `msgId`:string, `cliMsgId`:string, `fromUid`:string, `toUid`:string, `msgType`:integer, `sendDttm`:integer, `src`:string, `uploadedAt`:integer
  - indices: UNIQUE primary(msgId); uploadedAt_msgId(uploadedAt,msgId)
- **zinstant_db** — `data`:string, `modify_time`:integer, `key`:string
  - indices: UNIQUE primary(key)

### MsgInfo

- **ConvMsgStatus** — `userId`:string, `data`:json
  - indices: UNIQUE primary(userId)
- **MsgInfo** — `msgId`:integer, `seenUids`:json, `deliveredUids`:json, `extraJson`:string?
  - indices: UNIQUE primary(msgId)
- **MsgUrgency** — `sendDttm`:string, `cliMsgId`:string, `fromUid`:string, `mentions`:json?, `message`:json, `msgId`:snowflake, `msgType`:integer, `toUid`:string, `src`:integer?, `quote`:json?, `properties`:json?, `urgency`:integer?
  - indices: UNIQUE primary(msgId); sendDttm(sendDttm); UNIQUE conv_msgId(toUid,msgId)
- **Quotes** — `msgId`:integer, `convId`:string, `sendDttm`:integer, `parentId`:integer
  - indices: UNIQUE primary(msgId); convId_sendDttm(convId,sendDttm)
- **TTLItem** — `cliMsgId`:string, `fromUid`:string, `toUid`:string, `msgId`:snowflake, `beginTime`:integer, `sendDttm`:string?, `serverTime`:string, `ttl`:integer, `ttlType`:string, `expireOn`:integer, `mediaType`:string?
  - indices: UNIQUE primary(msgId,ttlType); UNIQUE expireOn_toUid_pk(expireOn,toUid,msgId,ttlType); UNIQUE toUid_serverTime_pk(toUid,serverTime,msgId,ttlType)
- **ThreadHis** — `msgId`:integer, `toUid`:string, `isGroup`:boolean, `childs`:json
  - indices: UNIQUE primary(msgId)
- **ThreadMsg** — `ownerId`:string?, `cliMsgId`:integer, `globalMsgId`:integer, `cliMsgType`:integer, `ts`:integer, `msg`:string, `attach`:string, `fromD`:string, `convId`:string
  - indices: UNIQUE primary(globalMsgId)
- **unreadInfo** — `mId`:snowflake, `userId`:string, `timestamp`:integer
  - indices: UNIQUE primary(userId)

### Sync

- **missing_message_range** — `id`:string, `convId`:string, `fromTs`:integer, `toTs`:integer, `reason`:string, `status`:integer
  - indices: UNIQUE primary(id); convId_toTs(convId,toTs); status_toTs(status,toTs)

### Meta

- **partition_key** — `database`:string, `table`:string, `key`:string, `value`:string
  - indices: UNIQUE primary(database,table,key)

### Media

- **file** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `type`:string?, `cliMsgId`:string?, `id`:integer?, `updateTime`:integer?, `localPath`:string?, `downloadError`:boolean?, `folderPath`:string?, `dimension`:json?, `ttl`:integer
  - indices: UNIQUE primary(msgId); sendDttm(sendDttm); userId_sendDttm_msgId(userId,msgId,msgId)
- **image** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `subType`:integer?, `type`:string?, `cliMsgId`:string?, `localPath`:string?, `id`:integer?, `previewThumb`:string?, `updateTime`:integer?, `ttl`:integer, `width`:integer?, `height`:integer?
  - indices: UNIQUE primary(msgId); userId_sendDttm_msgId(userId,msgId,msgId)
- **link** — `msgId`:string, `userId`:string, `message`:json, `sendDttm`:integer, `fromUid`:string?, `type`:string?, `cliMsgId`:string?, `id`:integer?, `updateTime`:integer?, `ttl`:integer, `previewThumb`:string?
  - indices: UNIQUE primary(msgId); userId_sendDttm_msgId(userId,msgId,msgId)
- **utils_media** — `id`:string, `convId`:string, `mediaType`:string, `senderIds`:json, `fileTypes`:json
  - indices: UNIQUE primary(id)

### Res

- **SyncDownload** — `fromId`:string, `convId`:string, `actionId`:string?, `clientMsgId`:integer, `globalMsgId`:string?, `platform`:integer, `deviceId`:string, `actionSource`:integer, `sendDttm`:integer, `status`:integer, `sendDate`:integer, `submited`:boolean, `mediaType`:string?, `metaData`:json?, `errorName`:string?
  - indices: UNIQUE primary(convId,fromId,clientMsgId); sendDate_status(sendDate,status); actionSource_status_clientMsgId(actionSource,status,clientMsgId)
- **meta** — `id`:string, `expiredFlag`:integer?
  - indices: UNIQUE primary(id)
- **ref** — `msgId`:snowflake, `convId`:string, `uid`:string
  - indices: UNIQUE primary(msgId); UNIQUE uid_msgId(uid,msgId); convId(convId); uid(uid)
- **res** — `uid`:string, `size`:integer, `type`:integer, `atime`:integer, `params`:string
  - indices: UNIQUE primary(uid)

### E2ee

- **device_list** — `devices`:string, `uid`:string
  - indices: UNIQUE primary(uid)
- **e2ee_metadata** — `uid`:string, `devices`:json, `status`:integer, `rqdReinitAll`:boolean?, `waitingAck`:boolean?, `e2dErr`:string?, `disableTs`:integer?
  - indices: UNIQUE primary(uid); status(status)
- **e2ee_registration** — `identifier`:string, `regId`:integer, `ts`:integer?, `oldRegIds`:json?
  - indices: UNIQUE primary(identifier)

### Preferences

- **ai_translation_consent** — `convId`:string, `flow`:string, `touVersion`:integer, `touUrl`:string?, `consentedAt`:integer
  - indices: UNIQUE primary(convId)
- **ai_translation_settings** — `convId`:string, `auto`:boolean, `suggest`:boolean, `srcLang`:string, `desLang`:string, `version`:integer
  - indices: UNIQUE primary(convId)
- **reminder_extra** — `id`:string, `convId`:string, `onlyMe`:integer, `repeatRule`:json, `editTime`:integer, `lastRemindAt`:integer, `deletedAt`:integer, `expireAt`:integer, `updatedAt`:integer, `creatorId`:string
  - indices: UNIQUE primary(id)

### Profile

- **alias** — `uid`:string, `alias`:string
  - indices: UNIQUE primary(uid)

### Search

- **idx_queue** — `msgId`:string, `toUid`:string, `message`:json, `msgType`:integer, `ts`:string, `fromUid`:string
  - indices: UNIQUE primary(msgId)
- **stcont** — `msgId`:string, `convId`:string, `msgType`:integer, `index`:integer
  - indices: UNIQUE primary(index); UNIQUE msgId(msgId)
- **stidx** — `keywordId`:integer, `contentId`:integer, `freq`:integer, `index`:integer
  - indices: UNIQUE primary(index); keywordId(keywordId)
- **stkw** — `keyword`:string, `index`:integer
  - indices: UNIQUE primary(index); UNIQUE keyword(keyword)

### DBState

- **data_transform** — `scope`:string, `database`:string, `table`:string, `version`:integer, `migrate`:json
  - indices: UNIQUE primary(scope,database,table)

### Qos

- **actionlog** —
  - indices: -
- **qoslogv2** — `record`:string, `ts`:integer, `cmdId`:string, `type`:string, `requestId`:integer?
  - indices: UNIQUE primary(ts,cmdId,type); ts(ts)

### ZLog

- **metas** — `id`:integer, `current`:integer, `startups`:json, `currentPage`:integer, `ss`:integer, `ss_ln`:integer
  - indices: UNIQUE primary(id)
- **modules** — `id`:integer, `hash`:string, `encver`:integer
  - indices: UNIQUE primary(hash)
- **pages** — `id`:integer, `mtime`:integer, `curoffs`:integer, `max`:integer
  - indices: UNIQUE primary(id)

### Reaction (was "unresolved"; schema module `pRxM`, per-user, SQLite 2/1 FULL, IDB `r_db` 5/4) **[observed]**

- **effect_res**, **live_emoji**, **reaction**, **unread_react** (below)

### Trust (shared; schema module `ex88`, SQLite 3/1 PARTIAL, IDB `trust` 3/1) **[observed]**

- **trust_identity**, **link_history**, **enclave_root**, **enclave_keyring** (below)

### Fields of the eight tables above

- **effect_res** — `icon`:string, `genDate`:integer
  - indices: UNIQUE primary(icon)
- **enclave_keyring** — `keyId`:string, `userId`:string, `usage`:string, `key`:json, `status`:string, `createdAt`:integer
  - indices: UNIQUE primary(keyId); by_user_usage_status_created(userId,usage,status,createdAt)
- **enclave_root** — `userId`:string, `keyId`:string, `key`:json, `provider`:string, `createdAt`:integer, `metadataMAC`:blob?
  - indices: UNIQUE primary(userId)
- **link_history** — `masterId`:string, `uid`:string, `companionId`:integer, `linkingSecret`:string, `identity`:string, `primaryIdentity`:string, `linkId`:string, `linkingTimestamp`:integer
  - indices: UNIQUE primary(masterId); uid_linkingTimestamp(uid,linkingTimestamp); linkingTimestamp(linkingTimestamp)
- **live_emoji** — `rType`:integer, `rIcon`:string
  - indices: UNIQUE primary(rType)
- **reaction** — `idTo`:string, `msgType`:string, `rClientMsgId`:integer, `rMsgId`:snowflake, `rMsgType`:integer?, `currentIcon`:integer, `reactions`:json?, `lastSender`:string?, `lastUpdate`:integer?, `lastReceiveReactId`:snowflake?, `lastReactIcon`:integer?, `ts`:string?
  - indices: UNIQUE primary(rMsgId)
- **trust_identity** — `pubKey`:string, `privKey`:string, `primaryKey`:string, `uid`:string, `verified`:string?, `status`:string?
  - indices: UNIQUE primary(uid)
- **unread_react** — `userId`:string, `conversationId`:string, `msgId`:string, `reactIcon`:string, `reactionId`:string, `reactionCliId`:string
  - indices: UNIQUE primary(conversationId)



## Continuation evidence (2026-11-12)

[Failed sends and conversation column rules](zalo-send-conversation-evidence.md) records the newly traced branches, reproducible function anchors, artifact hashes, and static-analysis limitations. No user DB, message content, or key values were inspected in this continuation.

[Public-source research](zalo-public-research.md) and [direct web-code evidence](zalo-web-storage-evidence.md) cover the remaining research tracks; their scope and unresolved runtime questions are recorded separately.

[Receipt and phone-import evidence](zalo-sync-receipts-evidence.md) supplies the shared-worker caller omitted by the previous module selection, direct bulk-insert path, partial-failure boundary, outgoing receipt HTTP calls and inbound status UPDATE path.
