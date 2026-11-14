# Failed sends and conversation writes

Static continuation, 2026-11-12, Zalo macOS 26.11.10. **[observed]** below means inspected code, not an executed send or a read of a user's database. No user DB, message content, or key values were inspected.

## Failed send

The ordinary failure path is a **delete followed by a new failed local row**, rather than an update of the original temporary row.

1. `Em8I._showLocalMessage`, failure callback `M`, sets `STAGE_5_HANDLE_FAIL_RESULT`, calls `ZStorage.deleteMessageById(n.msgId, n.conversationId)`, notifies the preview manager of deletion and cleans local TTL state. The deletion is launched with `.then(...)`; it is not awaited before the remainder of the failure handler.
2. Cancellation/deleted-send guards can return here. A cached-checksum fallback can retry the upload/send path before producing a failed row. Error code 161 takes the invalid-group handler.
3. Otherwise `Em8I._handleMessageFailure` builds a UI message with `status: MSG_FAIL`, a locally computed `sendDttm`, `resend: t`, and `progressHandler: null`. It chooses `getNextLocalId(lastSmsLocalId)` or the `TO_GENERATE_LOCAL_MSGID` sentinel. The row can carry cancellation or partial-upload metadata. It calls `XS0u.addFailedMessage(conversationId, {...row, msgId: newLocalId}, oldId)`; `oldId` defaults to null in this caller, while the forwarded-message failure path passes its old sending id.
4. `XS0u.addFailedMessage` delegates to `addLocalMessage`. That function normalizes `src = MSG_SRC.LOCAL`, stringifies message/client/timestamp ids, generates a local id for the sentinel, and runs `Core.runTransactionV2([Core.Message], ...)`: optionally delete `oldId` in the conversation partition, then `insert(row)`. The ordinary failure callback's earlier delete and this insert are **not one transaction**.
5. After the insert, it publishes the DB message event, updates preview/conversation state and returns the new id. The UI receives `MESSAGE_FAILED` with that id.

Special 1:1 server errors recognized by `_errorMessageInfo` call `_generateErrorMessageInfo` instead. This inserts a local copy with `status: MSG_SENT, isErrorInfo: true` through `addErrorMessage` (also an `addLocalMessage` wrapper), then generates explanatory info/event messages. Code 119 has its own `_createEventMessage` insertion. Thus `MSG_FAIL` is the ordinary outcome, not every possible error outcome.

For a single photo with a retained File/Blob, `afi+.processPhotoSendFailed` launches `insertTempBlob(clientId, blob)` → `Core.TempBlob.insert({clientId, data})` and replaces the resend file reference with `{tempBlob: 1, clientId}`. This asynchronous auxiliary write is separate from inserting the failed message, and its error is caught/logged. It is not the only DB write on failure.

## Conversation columns

`3OF5` contains the conversation info manager (DI `Ln14.c`) with `onReceiveNewMessages`, `mergeConv`, `cleanConversation`, and `updateInDB`. `TeMN` exports its injected repository (`db-conversation-info`); `addOrUpdate(row)` calls `Core.Conversation.insert(row)`.

For a new conversation, `onReceiveNewMessages(convId, messages, options)` builds these persistent fields:

| Column | Source |
|---|---|
| `userId` | conversation id |
| `firstSmsLocalId` | first message in supplied list |
| `lastSmsLocalId` | last message; an older `MSG_INFO` can retain the cached last id |
| `isGroup` | options or `g` prefix |
| `numMsg` | supplied list length |
| `respondedByMe` | `includeMyMessage(messages)` |
| `pinned` | initially 0 |
| `label` | label lookup, or null |
| `topOut` | last message's `topOut` |
| `outside` | supplied options |
| `infoCheckSearch` | `{lastMessageTime: Number(sendDttm), lastType: msgType}` from last valid message, when any |

For an existing conversation `mergeConv`:

- Advances `lastSmsLocalId`, saves the preceding id in `preLastSmsLocalId`, and takes the incoming `outside` only when the new last id compares greater (or the cached last id is invalid).
- Adds the incoming list length to `numMsg`; ORs `respondedByMe`.
- Takes an earlier/missing `firstSmsLocalId` (the code uses JavaScript `<` here).
- Replaces `infoCheckSearch` when absent or the incoming valid-message time is newer.
- Fills a missing `preLastSmsLocalId`; takes `topOut` from an incoming batch without my messages when truthy; clears `localType` for a previously kicked/disbanded group.
- Preserves existing pinned/label values in this merge.

`cleanConversation` allows only `userId, label, firstSmsLocalId, lastSmsLocalId, isGroup, respondedByMe, numMsg, pinned, outside, lastActionId, topOutImprTimeOut, topOutTimeOut, syncFromMobile, topOut, localType, infoCheckSearch, preLastSmsLocalId` into the repository write. `verified` and `cloudMore` are cache fields removed before persistence. Allowed columns such as `syncFromMobile` are not necessarily changed by this callback.

`XS0u.addLocalMessage` invokes the callback after its message insert succeeds, including temporary, failed and error-info messages. Receive `_addMessages` also invokes it, but schedules the message-write promise and conversation processing separately; the two are not an atomic message+conversation commit. Conversation writes are launched without awaiting completion, and `updateInDB` catches errors. `numMsg` therefore must not be described as a verified SQL row count.

Success nuance: `bdot.updateMessageSendSuccess` inserts the server-id message. It directly calls `updateE2eeLocalMessage` (and hence the conversation callback) only on its E2EE branch. Ordinary-message server echoes subsequently take the receive path. Do not assume every HTTP success alone advances the plain conversation to the server id.

## Reproducible anchors

Existing scratch root: `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/4ffbaf6f-caf5-42af-9257-795520391232/scratchpad`.

Pretty-file anchors (formatting-dependent): `Em8I.js` 6801–6987, 8970–9190, 9254–9365; `XS0u.js` 3520–3600 and 3727–3843; `3OF5.js` 29790–29825 (allowlist), 29978–30076 (receive), 30213–30260 (merge), 30831–30865 (persistence); `bdot.js` 539–680; `afi_2b.js` functions `processPhotoSendFailed` and `insertTempBlob`; raw `all/TeMN.js`.

Rebuild from the bundle list and splitter in [the handoff](zalo-handoff.md). Search function names after formatting rather than assuming line numbers survive a new formatter. The prior REA parent is `ev_bd7bcd64416549cd24e0e4e94889d50297690e17b84beab969607d27fdbfefb4`; it has partial semantic coverage and does not establish these newly read cross-module chains. The conclusions here come from direct static reading of the named functions. Artifact/module hashes are recorded in `zalo-tools/desktop-continuation-manifest.json`.

## Correction to the receive cursor guarantee

`XS0u.setMessage` (pretty lines 3883–3984) calls `_successWriteData(a)` in both the resolved `_setMessage` branch and the terminal `.catch` branch when the attempt count reaches `polling_conf.retry_set_message` (or its default). The terminal branch logs `discard list msg`, saves the cursor, then rejects. `_successWriteData` calls `saveChatData`. Therefore “only after the write succeeds” is not an unconditional property of this code. This is an observed static error branch; its real-world frequency and server replay consequences were not measured.
