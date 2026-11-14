# Zalo PC phone import and plain-message receipt evidence

Verified 2026-11-12 against extracted v26.11.10 code. All findings below are **static source observations**, not observed execution or traffic. No user database, message content, or key material was read.

## Provenance and how to reproduce anchors

Let `S` denote `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/4ffbaf6f-caf5-42af-9257-795520391232/scratchpad`. Existing module anchors below refer to `S/pretty/<encoded-module-id>.js` (a `+` becomes `_2b`, `/` becomes `_2f`). These are pretty-printed split webpack factories; the original minified factories are in `S/all`. Function names and literal log IDs below provide anchors independent of formatting.

The missing phone-import caller was found in **`shared-worker.cfeba43a9a8e4e40dda3.js`, module `CdmT`**, not the lazy default-main shared-worker bundle. The new split and pretty copy are `/private/tmp/zalo-sync-receipts-shared/CdmT.js` and `CdmT.pretty.js`. Rebuild them from an extracted app:

```sh
node --max-old-space-size=8192 research_notes/zalo-tools/split.mjs <extracted-app>/pc-dist/shared-worker.cfeba43a9a8e4e40dda3.js /private/tmp/zalo-sync-receipts-shared
npx prettier --parser babel /private/tmp/zalo-sync-receipts-shared/CdmT.js > /private/tmp/zalo-sync-receipts-shared/CdmT.pretty.js
```

`split.mjs` currently resolves `oxc-parser` from the adjacent `rea` project; adjust that dependency location if rebuilding elsewhere. This pass used cached Prettier, did not execute the target code, and reused the earlier REA summary rather than repeating application analysis. Earlier parent Evidence: `ev_bd7bcd64416549cd24e0e4e94889d50297690e17b84beab969607d27fdbfefb4`; projected summary `ev_cf12b86acf27cb9c1573b409346538f479f27077c0d0d168bd06c7b43ce5f0c7`, saved at `S/rea_summary.json`, bundle `S/rea_ev.bundle`. Its graph is incomplete, reached semantic-node ceilings, and cannot prove runtime reachability. Findings added here are from direct source reading, not invented REA trace results.

SHA-256 identities (split-module hashes include the splitter comment and wrapper):

| Artifact | SHA-256 |
|---|---|
| shared-worker bundle | `6304c3fece19686a4a65d46044eca49a6df5fc1f8b4b65064ca5e728ef1aaf53` |
| sync-v2-sub-worker bundle | `7e1709e554104a46873f64ff0d7a40361682f495dff3daf33b42dc75ede50578` |
| CdmT split factory | `8b6820b3c9be91a986c41bc8f3b047357ad8f9d8aefa5dc0c8a247af5d045c7f` |
| Cv+n (`Cv_2bn.js`) | `a31a5cf1ad752e548acf6f78211527480d37c65d0b5bbded6213d406a6e763b1` |
| gogR | `d31e098d605b40b9f20f190b97ba79ff94456da21872584ec04ae5e7f59738af` |
| XS0u | `39c473b679215718337a4e0e55b1d0243604a2dd6571481e56916e6e0dd11202` |
| dThN | `8a8e60031c0dcb893c00ef3490bea0dbd664587c37ae023d861d7c1a3f68d852` |
| fBUP | `8a9d9b4f342dce06e0e5687989bdd72bb554d18c6f1291bba80e41de8985de14` |
| wYG4 | `a0d54ec911a8cd9b273f55ad04fbc841da3387782071b2883f71783040b01ff6` |
| fdn9 | `a0415f9779a2fd1f20294ef00a37baf7441d533247ef83c105379a412224eba6` |
| RZHG | `fad81e6589dfc81c10c0b71d62972550b2271735468d73ae282109396102a487` |
| Qtro | `ebddfd50a0b10b30883fb3aab3d39b00998fc9b8846728b2a65a5154d5836a39` |

## 1. Phone-sync writes: direct worker route confirmed

**The sync-v2 path does not insert through `XS0u._addMessages`.** It has a dedicated transfer database adapter and a message-import sub-worker.

1. `CdmT` class `gl.syncMessages` (pretty 16340; `database.insertMessages` call 16535) receives rows from `remoteDatabase.executeMessageQuery`, then calls `database.insertMessages(userId, sessionUIN, globalNoisedId, conversationId, rows, ...)`. A thrown insert error is converted to `MSG_IMPORT_FAILED` and the code logs `Xgdiru`, “insert failed, range kept.” Empty remote results return success without an insert. After a nonempty result, it optionally updates the preview and reloads messages/media (`reloadUI`, 16628).
2. `CdmT` abstract database service `El.insertMessages` (17449) normalizes rows then awaits `insertToDb`. If its result has `batchLost`, it throws `MSG_IMPORT_FAILED`. `getMessageConverter` creates `Tl` with concrete converter `xl`.
3. Normalization: `_l.syncMessage2SVMessage` (17083) constructs server-shaped data; its object at 17236 sets `src: MSG_SRC.SYNC_MOBILE_DB`, `msgId = globalId.toString()`, `cliMsgId = clientId.toString()`, and status `MSG_DELIVERED` for self (`uidFrom == "0"`) or `MSG_READ` for others. `Cl.convertToNormalizedMessage` (17272) calls that conversion and `transformMessageFromServer`; `Al.transformMessageFromServer` (17568) creates the stored shape (`fromUid`, `toUid`, etc.; 17604). `xl` inherits `Al` and applies cached EXIF rotation (17889).
4. Concrete service `Rl extends El`, registered at singleton token `nl` (17910), creates `new wl(Il.a.IMPORT_MESSAGE)` and `worker.setup()`. Its `insertToDb` (17922) calls `worker.execute({credentials:{userId,sessionUIN}, msgs, track:first.toUid})`.
5. `CdmT` worker pool `wl` (16891): `addWorker` creates a worker from `__SRC_SYNC_V2_SUB_WORKER__`; `execute` (17036) posts `{route:this.route, data, id}`. `DhTe` enum assigns `IMPORT_MESSAGE = 10`.
6. `Cv+n` class `R` registers route `IMPORT_MESSAGE` (349), and `processEvent` (241) awaits `useDB`. `useDB` (276) waits for the session, opens the importer for the task's scoped identity, calls `insertToDb`, returns success/fail **message IDs**, and closes in `finally`. A thrown insert produces `errorCode: INSERT_FAILED` and all submitted IDs in `fail`.
7. `Cv+n` importer class `T.open` (57) authenticates scoped dependencies and resolves transfer database token `O6rC.b`. `T.insertToDb` (70) awaits `insertMessage`, then runs media, file-resource, and TTL writes on **successful messages** using `Promise.all`. Secondary-write errors are logged and caught; they do not undo successful message insertion.
8. `T.insertMessage` (110) groups messages by `toUid` and calls `database.table(O6rC.a.TablePath.Message).insertMulti(batch,{partition:toUid})`. `O6rC` defines `TablePath.Message = "Core/Message"` and token `transfer-msg-database`.
9. `Cv+n` session adapter branch (25) loads `CAeL` for IDB or `gogR` otherwise. **`gogR` SQLite adapter** maps Message to `fsN4.default.getInstance().Core.Message` (18); its `insertMulti` (30) forwards `{partition:t.partition, replace:false, optimized:true}`. Thus the PC SQLite route is a direct **non-replacing bulk insert into partitioned Core.Message**.
10. Back in `CdmT.Rl.insertToDb`, only `INSERT_FAILED` means `{batchLost:true}`. It filters submitted messages using `new Set(result.success)`, then awaits search indexing and media notification for those successful messages (17954 onward). Partial `fail` IDs are logged; the method otherwise returns `{batchLost:false}`. This is a real limit: a partial failed-ID result does not itself cause the range runner to throw or retry the whole batch.

### Preview/recent versus range import

The **preview initialization path** is `CdmT.cl.syncPreviewMessages` (15686), selecting `NEED_SYNC_PREVIEW` ranges. `syncPreviewAndRecentForOneRange` (15851) calls `queryPreviewMessages` (15898), which queries the remote DB with the range bounds, configured recent-message limit and transfer timeout/batch settings. `handleQuerySuccess` (15942) converts the returned rows, writes the first normalized message through `updatePreviewMessageAndInsertToDb`, accumulates remaining normalized recent messages subject to the recent-conversation budget, and queues the range status transition to `NEED_SYNC_OTHER_MESSAGES`. `insertMessagesAndUpdateRanges` (15998) bulk-inserts accumulated recent messages, then updates queued ranges. `El.updatePreviewMessageAndInsertToDb` (17480) explicitly awaits the insert **before** updating preview state.

The **range/history path** is `CdmT.gl.syncMessages` above. It calls `El.insertMessages` for the queried batch, updates preview on the first applicable batch, reloads UI, and returns `hasMore` plus `lastTs` to its caller. It does not call `XS0u._addMessages`. Range scheduling and final range acknowledgement beyond that returned result remain covered by the earlier gap-sync investigation; this pass does not reassert an atomic range/message transaction.

There is also an older **cross-message importer** in the same `CdmT` module (e.g. `insertToDb` 1921, `_insertMessage` 1981; an additional nested variant at 994). It transforms records, sets `SYNC_MOBILE_DB` (1868), groups by `toUid`, and directly uses the transfer database table's `insertMulti`. It then inserts media, Res entries and TTL and notifies the main process. This corroborates direct import, but is distinct from the new `Rl` worker-pool route; feature-selection defaults are not established here.

### What the XS0u branch really proves

`XS0u._addMessages` (3103) copies incoming `src` (3400). At 3516 it checks the **first normalized message** for `SYNC_MOBILE_DB`, sets the non-replacement flag `Z`, and calls `setMessage(t,S,Z,dataId)`. `setMessage` (3883) calls `_setMessage` (3985), which forwards `Core.Message.insertMulti(messages,{partition:conversationId,replace:!flag})`. Thus a batch entering that method with this source uses `replace:false`, and successful-message callbacks use the returned `success` list. This is confirmed conditional behavior, **not evidence that sync-v2's dedicated importer enters this branch**. The `dThN` normal receive gate for delivered receipts only accepts socket/poll source, so this source is not acknowledged via that gate.

```mermaid
sequenceDiagram
  participant R as CdmT preview/range runner
  participant D as CdmT Rl database service
  participant W as Cv+n sync sub-worker
  participant A as gogR transfer adapter
  participant C as Core.Message
  R->>D: normalize and insert batch
  D->>W: route 10 IMPORT_MESSAGE (msgs)
  W->>A: insertMulti grouped by toUid
  A->>C: insertMulti(partition=toUid, replace=false, optimized=true)
  C-->>W: success/fail rows
  W->>W: successful rows → media / Res / TTL
  W-->>D: success/fail msgIds
  D->>D: successful rows → search / media notification
  D-->>R: batchLost only on INSERT_FAILED
```

## 2. Plain outgoing receipt requests (this PC acknowledges received/read messages)

### Delivered trigger and optional queue

`dThN._processChatMessages` (7235), inside the per-conversation loop (7630), collects receipt candidates if: not suppressed by argument `a`; sender is not self (`parseInt(uidFrom) != 0`) unless remote `ack_seen.from_me` allows it; status is neither delivered nor seen; server message ID is valid; E2EE state is neither failed nor pending; `validMessageFromServer` passes; and **`fromPolling || src === MSG_SRC.SOCKET`**. It calls `this.sendDelivered(candidateMap, false, groupConversationOrFalse)` at 7768. This call is scheduled alongside `storage.addMessages`; it is **not chained to completion of that DB write**.

`dThN.sendDelivered` (4908) converts the seen flag to 0/1. If `ack_seen.queue_enable`, it invokes `wYG4.b.sendDelivered(values,seen,conversation)`. Otherwise it maps the wire metadata, keeps the last 50 entries, and selects v1/v2 APIs using `ack_seen.v2_enable`.

`wYG4` class `g.sendDelivered` (85) splits into batches of 50; `_callWakeSendDelivered` uses configured `queue_delay` or 150 ms; `_wakeSendDelivered` serializes queue items; `_doSendDelivered` (114) partitions plain versus E2EE messages and selects the plain APIs below. It builds `cmi,gmi,si,di,mt,st,at,cmd,ts`; missing numeric metadata usually becomes -1. The plain request is `{seen:0|1,data:[...]}`, with `grid` for groups. In this build `sendDelivered` does not return an aggregate Promise; queue-error handling resolves the internal task with the error. Do not claim durable/reliable acknowledgement completion from the call alone.

### Seen trigger

`3OF5` class `Qv` (31227), `clearUnreadConversation` (33173), checks conversation unread count and provided candidate messages. It calls `sendClearUnreadToServer`; when configured aggressive seen is enabled and candidates are absent, it loads last messages and keeps valid messages from others. `sendClearUnreadToServer` (33263) computes group type and awaits `dThN.sendSeen(messages,conversationId,isGroup,requestContext)`. Its failure handler skips retries for errors 114/-69, otherwise can enqueue `SEND_SEEN_V2` when `retrySendSeen` is enabled (33320 onward).

`dThN.sendSeen` (4750) builds compact metadata (up to the latest 50 after sorting), adds `senderId` or `grid`, selects v1/v2 via `ack_seen.v2_enable`, calls `fBUP`, parses its response and aggregates Promises. Wire data uses `cmi,gmi,si,di,mt,st,at,cmd,ts`. Plain failures are excluded from E2EE classification as described in the code; this finding specifically concerns ordinary non-E2EE candidates.

### Confirmed fBUP HTTP API table

All of these call `this._post` with common query parameters and form field `params=encodeURIComponent(encodeAES(serializedPayload))`; this is a static request construction fact, not proof of E2EE. Key values/derivation are outside scope.

| Function and pretty anchor | Path | Payload before encoding | `_post` retry | internal API code |
|---|---|---|---|---|
| sendDelivered, 1862 | `/api/message/delivered` | `msg_ids`, `seen` | 2 | 11153 |
| sendDeliveredV2, 1876 | `/api/message/deliveredv2` | `msgInfos` wrapping JSON `{seen,data}` | 2 | 12117 |
| sendSeen, 1915 | `/api/message/seen` | `msg_ids`, `senderId` | 0 | 11150 |
| sendSeenV2, 1927 | `/api/message/seenv2` | `msgInfos` wrapping JSON `{data,senderId}`, adds `imei` if absent | 0 | 12118 |
| sendGroupDelivered, 1960 | `/api/group/delivered` | `msg_ids`, `grid`, `seen` | 2 | 11166 |
| sendGroupDeliveredV2, 1981 | `/api/group/deliveredv2` | `msgInfos` wrapping JSON `{seen,data,grid}`, adds `imei` | 2 | 12119 |
| sendGroupSeen, 1996 | `/api/group/seen` | `msg_ids`, `grid` | 0 | 11167 |
| sendGroupSeenV2, 2007 | `/api/group/seenv2` | `msgInfos` wrapping JSON `{data,grid}`, adds `imei` | 0 | 12124 |

The numeric API codes in the last column are **not WebSocket commands**. Config values determine which version/queue is active; this pass does not establish remote defaults.

## 3. Receipts about messages this account sent: inbound persistence

This separate direction closes the ambiguous phrase “outgoing delivered/seen receipt.”

1. `Qtro` command constants (123–128) define plain push messages 501/521 and **plain push status 502/522**. `fdn9` includes both status commands in its plain handler set `H` (813); `onOnlineData` (1339) calls `_processMessage` for this set. These are distinct from Signal/E2EE acknowledgements.
2. `fdn9.getDeliveredsFromData` (1021) maps `delivereds` to `msgId,seen,seenUids,deliveredUids,cliMsgId,convId`. Group IDs gain prefix `g`; otherwise it uses `threadId` or the first delivered UID. It maps `groupSeens` into the same collection with `seen:1`. `__gotData` (1063) puts these into `statusMap.delivered` and `e.seens` into `statusMap.seen`.
3. `dThN._processChatMessages` (7357) ignores a delivered record whose sole delivered UID is the current account, computes delivered versus seen (respecting stranger privacy), updates the status cache, and groups pending per-message updates. It calls `RZHG.processSeenFromServer(statusMap.seen,dispatch)` and `RZHG.update(statusMap.delivered)` (7386/7396).
4. `RZHG.update` (348), `_processMessageFromPolling` (342), `_updateConvStatusFromPoll` (272) merge per-member delivered/seen **watermarks**. Updates may wait in `_pendingAckFromQueue` until `onDoneOffline` (326). `_mergeWithLocal` (430) merges maxima and calls `_saveToDB` (268), which invokes `addOrUpdate(MsgInfo.ConvMsgStatus,{userId:convId,data:cache})`. This is one row per conversation, with per-member status in `data`.
5. **There is also a `Core.Message.status` write.** `dThN._processUpdatedStatusMessages` (7823) gets message rows, computes the non-regressing status, and calls `storage.updateMessage(msgId,{status},["status"],toUid)` (7864). It dispatches changed self-sent rows for UI updates; DB writes are checked with `Promise.allSettled`.
6. Seen path: `RZHG.processSeenFromServer` (748) derives each conversation and latest seen ID, calls `update(undefined, [{convId,msgId}])` to persist the conversation watermark, and `processUpdatedStatusMessages`. `updateSeenStatusForConversation` (788) fetches corresponding rows and for **self-sent rows (`fromUid === "0"`) not already seen**, calls `XS0u.updateMessage` with status seen (838).
7. `XS0u.updateMessage` (1874) reaches `Core.Message.update(msgId,{value,partition:conversationId,attributes:["status"],ignoreNotFound:true})`. This is a real UPDATE, unlike local-send success's delete/insert path.

Thus “receipt state goes to ConvMsgStatus” is incomplete unless it also mentions stored `Message.status`. This pass found no new writer to the separate `MsgInfo.MsgInfo.seenUids/deliveredUids` columns; those arrays here feed the conversation cache, not that table.

```mermaid
sequenceDiagram
  participant S as Server
  participant H as fdn9
  participant D as dThN
  participant R as RZHG
  participant M as Core.Message
  participant C as MsgInfo.ConvMsgStatus
  S->>H: Plain status push 502 / 522
  H->>D: statusMap delivered / seen
  D->>R: merge per-member watermarks
  R->>C: addOrUpdate(conversation row)
  D->>M: delivered/status update by msgId + partition
  R->>M: seen update for matching self-sent rows
```

## Bounded remaining unknowns

- No runtime tests, live receipt traffic, remote flag values, or server/phone internals were observed. The report establishes shipped-client control/data flow.
- `CAeL` is the alternative IDB adapter selected in the worker. Its implementation was not traced in this PC SQLite pass.
- Dedicated sync import partial failures are surfaced as IDs but do not automatically become `batchLost`; exact collision/error classification inside the DAL/native SQLite engine was not expanded here.
- `XS0u`'s source branch is confirmed, but this pass does not identify a sync-v2 caller into it. It must not be drawn as an intermediate step between `Rl` and `Cv+n`.
- The old cross-message importer and new v2 pool coexist. This report does not establish which remote feature flags select them for a particular account/session.
- UI clear-unread methods are proven receipt triggers; all user interaction entry points and privacy policy decisions were not exhaustively enumerated.
