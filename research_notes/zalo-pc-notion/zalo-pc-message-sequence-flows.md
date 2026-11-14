# Zalo PC: Message Sequence Flows

Source: Notion page https://app.notion.com/p/417c53c1d44c81529982f90fb452be6a (snapshot 2026-11-13).
Zalo for macOS 26.11.10, static reading of the shipped app code. Module ids from the app bundle are in brackets.
Companion page: `zalo-pc-database-table-design.md`.

## What was re-checked in code

- Confirmed: a failed send inserts a fresh local row with status `MSG_FAIL` through `addFailedMessage`.
- Confirmed: the receive cursor is also saved when a write fails on its last retry ("discard list msg").
- Confirmed: delivered and seen receipts go out over eight HTTP endpoints (1:1 and group, v1 and v2).
- Confirmed: status pushes 502 / 522 update `Core.Message.status` for messages you sent.
- Confirmed: phone sync imports straight into `Core/Message` with `replace: false`, skipping the normal receive path.

## Architecture

The UI never opens a database file. Every query is a message (MessagePort) to a separate SQLite utility
process (connection pool, SQLCipher). Each conversation gets its own message file named after its
conversation id. Group ids start with `g`.

- Renderer / shared worker: Chat UI -> ZStorage (data layer), HTTP API client, WebSocket client, Sync-v2 worker
- SQLite utility process: files `Core/Index.db`, `Core/Message/{convId}.db`, MsgInfo, Media, Sync ...
- HTTP API -> Zalo server: POST send and receipts
- Zalo server -> WebSocket: push 501 / 521 / 551 ...
- Sync-v2 worker <-> user's phone: SYNC_MESSAGE over the socket

## Sending a message

Participants: ChatBox [Em8I], ZStorage [XS0u], Conversation manager [3OF5], Message handler [bdot],
Send API [dThN, fBUP], Zalo HTTP API, Core.Message, Core.Conversation, Core.TempBlob.

1. STAGE_1 validate, mentions, link preview, quote, split. Files and photos upload first.
2. STAGE_3_GENERATE_MSG: build row with `clientId` and a local `msgId`.
3. Schedule the send `C(msg)` as a microtask.
4. STAGE_4_SAVE_TEMP_MSG: show row (status MSG_LOCAL, src LOCAL, cmd -1), keep it in `cacheMessageLocalSend`.
5. `addLocalMessage(convId, msg, oldId)` — not awaited. In `runTransactionV2([Core.Message])`:
   DELETE `oldId` (resend only), INSERT temp row (msgId = local id, status MSG_LOCAL).
6. Conversation manager `onReceiveNewMessages` -> merge Core.Conversation row (not awaited).
7. In parallel: `sendMsgObject(msg)`. E2EE: encrypt then POST `/api/e2ee/pc/message/{type}` or `/api/e2ee/pc/group/{type}`.
   Plain: POST `/api/message/sms` or `/api/group/sendmsg` (params AES-encoded).
8. If the server echo (push 501/521, uidFrom 0) arrives first, the HTTP request is cancelled with `MsgArrivedBeforeAPIResponse`.
9. Success: `updateMessageSendSuccess` -> DELETE local msgId, INSERT copy with server msgId, status MSG_SENT.
   E2EE also updates the conversation. Plain sends get their conversation update from the server echo.
10. Failure: DELETE temp row. Then one of:
    - Cancelled, invalid group (161) or checksum retry: own branch, no MSG_FAIL row.
    - Known 1:1 server error: `addErrorMessage` INSERT copy (MSG_SENT, isErrorInfo true) plus info messages.
    - Ordinary failure: `addFailedMessage` INSERT row (MSG_FAIL, resend data, src LOCAL) in a transaction,
      merge conversation, single photo -> Core.TempBlob `{clientId, data}`, emit MESSAGE_FAILED.

Key facts:
- Success and failure are DELETE + INSERT, never UPDATE.
- No message write and conversation write share a transaction. A crash between them leaves conversation bounds behind.
- The temp insert and the HTTP send run at the same time; the server can accept a message whose temp row never got saved.

## Receiving a message

Participants: WebSocket [8RMw], Chat handler [fdn9], Signal protocol, Chat processor [dThN], ZStorage [XS0u],
Conversation manager [3OF5], Core.Message, Core.e2ee_session/e2ee_deciphered, Media, Core.Notifications, Res.res/ref, Core.Conversation.

1. Binary frame: 4-byte header (version, cmd, subCmd) then JSON. Decrypt, decompress, dispatch by cmd.
2. 501/521/534/570 plain -> `_processMessage`. 551/552/535 encrypted -> wait for signal init, `_decryptMsgE2ee`,
   writing e2ee_session + e2ee_deciphered in one transaction.
3. `preProcessChatMsgs`, msgKey = uidFrom or `g`+idTo; `__gotData` tags src SOCKET / MISS_MSG / QUEUE_OVERFLOW.
4. Chat processor `onMessage`: POST delivered receipt (not tied to the write), then `addMessages` queued one batch at a time.
5. `checkDuplicate` on `uidFrom_cliMsgId`; smaller msgId wins via `updateMsgId`. `transformMessageFromServer`.
6. Loop: `insertMulti(msgs, partition convId, replace true)` = INSERT OR REPLACE, until success or retry limit.
7. Success: publish event, DELETE matching e2ee_deciphered rows, `saveChatData(saveActionId)` moves the queue cursor.
   Retry limit: log "discard list msg", save cursor anyway, reject.
8. Side writes, each separate: Media image/file/link, Core.Notifications (mentions of me), Res cache [IJ+6],
   Conversation merge (not awaited). Then unread manager, then UI event.

Key facts:
- A saved cursor does not prove the messages were stored.
- Receive uses `replace: true`; phone sync uses `replace: false`.
- Unread counters likely go to `Core.unread_conv` (not traced). MsgInfo.unreadInfo flushed every 10 minutes.

## Delivered and seen receipts

Outgoing (this PC acknowledges): Chat processor picks candidates (not from me, not yet delivered/seen, valid server
msgId, E2EE ok, src SOCKET or polling) -> receipt queue [wYG4] (batches of 50, 150 ms delay, split plain/E2EE) ->
HTTP API [fBUP]. Seen is triggered by Unread manager `clearUnreadConversation` -> `sendSeen` (latest 50).

| Receipt | 1:1 | Group | Retries |
| --- | --- | --- | --- |
| Delivered v1 | /api/message/delivered | /api/group/delivered | 2 |
| Delivered v2 | /api/message/deliveredv2 | /api/group/deliveredv2 | 2 |
| Seen v1 | /api/message/seen | /api/group/seen | 0 |
| Seen v2 | /api/message/seenv2 | /api/group/seenv2 | 0 |

Each data entry: `cmi, gmi, si, di, mt, st, at, cmd, ts`. Seen errors 114 / -69 give up; others queue SEND_SEEN_V2.

Incoming (others got or read your messages): push 502 (1:1) / 522 (group) -> Chat handler `getDeliveredsFromData` ->
Chat processor statusMap -> in parallel:
- Receipt status [RZHG]: hold until offline sync done, `_mergeWithLocal` keeps max seen/deliver per member,
  UPSERT `MsgInfo.ConvMsgStatus {userId: convId, data: {uid: {seen, deliver, lastCheck}}}`.
- Per-message: `updateMessage(msgId, {status})` -> UPDATE Core.Message status (never backwards, ignoreNotFound).
E2EE acks 553 / 554 go to signalProtocolManager.handleAckMessage instead.

Key facts:
- Receipts stored twice: per-member watermark per conversation, and status per sent message.
- The only real UPDATE of a stored message.
- The two writes are checked with `Promise.allSettled`; one can fail while the other lands.
- `MsgInfo.MsgInfo.seenUids/deliveredUids` exist but nothing writes them.

## Filling gaps from the phone

Missing history comes from the user's phone, not Zalo's servers. Gaps live in `Sync.missing_message_range`.

1. Triggers (first_login, e2ee_change_device, overflow_queue, db_corruption, first_sync) -> `addMissingRange` INSERT id = convId_fromTs.
2. Conversation sync [l6ff] merges overlapping universal ranges (deleteMulti + insertMulti, one transaction).
3. Pages of conversations from the phone; split the universal range per conversation (status 1 preview / 3 other messages).
4. DELETE universal ranges.
5. Per range: phone `syncMessages` -> Import service [CdmT Rl] -> sub-worker [Cv+n] -> `insertMulti(partition, replace false)`
   into Core.Message (src SYNC_MOBILE_DB), then Media / Res / MsgInfo.TTLItem writes for saved rows.
6. hasMore -> UPDATE range toTs; done -> DELETE range; MSG_IMPORT_FAILED -> keep range; other error -> retry once.

## When a database file is broken

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI as Chat window [FK2X]
  participant AN as Corruption analyzer [Ofqi]
  participant SY as Sync [3OF5, IC3h]
  participant SP as SQLite process (pool and corruption wrapper)
  participant F as Database files
  participant PH as User's phone
  Note over SP,F: No check at startup. Found on the first open or query
  SP->>F: Open the file or run a query
  F-->>SP: SQLITE_CORRUPT or SQLITE_NOTADB
  Note over SP: Any other error goes back to the caller and nothing is deleted
  SP->>AN: analyzeCorruption(database)
  AN-->>SP: PARTIAL or FULL, with the affected databases
  alt PARTIAL (a chat's message file, Sync, Meta, Preferences and others)
    SP->>SY: signalCorruption
    SY->>SY: Save the corruption time when the table is Core.Message
    SP->>SP: Pause the pool and close its connections
    SP->>F: Delete the .db, -wal and -shm of that file
    SP->>F: Reopen an empty file and run the schema migration
    SP->>F: Retry the failed call once, no delay
    SY->>PH: Later, fill the range with reason db_corruption
    PH-->>SY: Messages for that chat
  else FULL (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState)
    SP->>SP: Close the connections of every pool
    SP->>F: Delete every FULL database (.db, -wal, -shm)
    SP->>UI: signalCorruption
    UI->>SY: Save the corruption time (full)
    UI->>U: Block input and show the recover dialog, no way to refuse
    U->>UI: Confirm
    UI->>SP: closeDB
    UI->>UI: Relaunch the app
    SY->>PH: After restart, full transfer and sync counters reset
    PH-->>SY: Conversations and messages
  end
```

## Command numbers

| Cmd | Meaning |
| --- | --- |
| 501 / 521 | New message 1:1 / group |
| 502 / 522 | Delivered and seen status 1:1 / group |
| 504 / 524 | Clear unread 1:1 / group |
| 533 | Has message (pull hint) |
| 534 / 570 | Missed message push / get message |
| 551 / 552 | Encrypted message 1:1 / group |
| 553 / 554 | Encrypted delivered and seen ack |

## Limits

Static code reading only; no live traffic, no remote flags observed, DB key source deliberately skipped.
