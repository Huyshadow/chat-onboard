# Reaction send and receive flows in Zalo PC (macOS Electron v26.11.10, static read)

Method and citation format. I read the code only. Nothing was run and no network traffic was sent. A citation like `[ofhN L491-509]` means webpack module `ofhN`, pretty-printed with `npx prettier --parser babel`. The source is `.../scratchpad/zalo/mods/ofhN.js` and the line numbers refer to the copy at `.../scratchpad/zalo/pp/ofhN.js`. The scratchpad root is `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/2f38a4d7-3520-4d96-8c43-763142be8bec/scratchpad/zalo/`. Where a citation has no line number, the evidence is a grep match in the minified module. Tags: **[observed]** means I read the code; **[inferred]** means I reasoned from code I read; **[unresolved]** means I could not settle it.

Modules involved:
- `jW2l`: reaction "send" facade (V2 UI)
- `r7Y6` / `vhlx`: the old and V2 reaction-bar React components
- `Em8I`: chat-box view (photo viewer send, reading a conversation)
- `WK05`: reaction controller (send queue, receive preprocessing, delivered/seen)
- `ofhN`: reaction manager (in-memory cache, aggregation, unread)
- `d/7P`: Reaction DAL
- `pRxM`: Reaction DB schema
- `fBUP`: HTTP API
- `675T`: endpoint registry
- `8RMw`: ctrl-socket handler
- `Qtro`: cmd enum
- `dThN`: core data receiver/dispatcher
- `4SuC`: incoming dedup
- `4f+N`: last-seen-react sync
- `oQzU`: WebSocket request API
- `3OF5`: UnreadDataManager and the V2 reaction data store
- `XS0u`: message/conv storage facade
- `NDmK`: server config defaults
- `iiHg` / `iy3m`: notification delay config
- `X4fA`: logout cleanup

## 1. Local user adds, changes or removes a reaction (1:1 and group)

### Takeaway
A click updates the in-memory cache and the UI first (optimistic). It then queues a fire-and-forget HTTP POST, `/api/message/reaction` (1:1, code 12410) or `/api/group/reaction` (group, 12411), batched for 300 ms. There is no rollback on failure, and the server's response is ignored apart from success or error. Nothing is written to SQLite at click time. The change sits in the `ofhN` memory queue and a localStorage snapshot until a later flush.

### Cited Findings
**Step 1: UI entry.**
- `r7Y6._onClickReactIcon` → `sendReaction({rIcon,rType})`. It blocks 1:1 chats when `lockSendMsg` is set, generates per-message reaction objects with `ofhN.generateReactMsg`, then calls `WK05.sendReaction(...)` and `ofhN.onReceiveReactions(...)` **[observed]** — [r7Y6 L342-397, L507-513](r7Y6)
- The V2 component `vhlx` calls `jW2l.send(userId, msgId, emoji, message)` **[observed]** — [vhlx L785-791](vhlx)
- The photo viewer uses `Em8I.onPhotoViewerSendReaction`. It calls `jW2l.send` when `ENABLE_REACTION_V2` is on, otherwise the old pair **[observed]** — [Em8I L917-933](Em8I)
- `ENABLE_REACTION_V2` defaults to `false` locally (`reaction_v2:{enable_reaction_v2:!1,...}`) and can be overridden by server config **[observed]** — [UcF8, Nk8M, yhZf L19-37](yhZf)

**Step 2: `jW2l.send`.**
- Takes a new reaction client id from `NMlV.next()`.
- For an album (`MSG_PHOTO_GROUP`) it builds one reaction object per photo.
- Calls `WK05.sendReaction(e,n,s,p)`, then `ofhN.onReceiveReactions(g, cb, "msg.sendReaction")`. The callback pushes the merged result to the V2 store, `onChangeReactionDataList(..., JustSendNew)`.

All of this is **[observed]** — [jW2l L21-80](jW2l). Snippet:
```js
let s = i.a.next(), g = {};
... let t = l.b.generateReactMsg(e, n, s, p); g[t.rMsgId] = t;
(c.a.sendReaction(e, n, s, p), l.b.onReceiveReactions(g, cb, _ || "msg.sendReaction"));
```

**Step 3: optimistic object, `ofhN.generateReactMsg`.**
- The local user is always keyed as uid `"0"`. `rClientMsgId` is the *target message's* `cliMsgId`, not the reaction's own client id. `currentIcon` is set unless this is a removal (`rType` -1) **[observed]** — [ofhN L1077-1091](ofhN)
```js
reactions: { 0: { [t.rType]: 1 } }, lastUpdate: getTimeNow(), lastReactIcon: t.rType,
lastSender: "0", lastReceiveReactId: "0"  ...  -1 != t.rType && (s.currentIcon = t.rType)
```
- Removal is the same call with `{rType:-1, rIcon:""}` (constant `L`/`y` in vhlx/r7Y6) **[observed]** — [vhlx, r7Y6 grep `rType:-1`](r7Y6)

**Step 4: local merge, `ofhN.onReceiveReactions` → `update` → `updateReaction`.**
- `update` tries `_updateReactionInCache` first. If the message is not cached, it goes through a serial request queue (`_makeSetRequest` → `updateMessageReactions`). That path reads the row from DB (`_getReactionFromDb`), merges, then `_pushQueueMessage({...}, true)` marks it dirty **[observed]** — [ofhN L1051-1076, L696-711](ofhN)
- Merge rules in `updateReaction` **[observed]** — [ofhN L1092-1132](ofhN):
  - A `{"-1":…}` entry deletes the whole per-user map: `s[-1] && (delete n[e], delete s[-1])`. Removal therefore clears *all* of that user's icons on the message.
  - Otherwise counts are **added**, not replaced: `n[e][t] = addReaction(n[e][t], a)`. Repeated taps on the same icon increment the count.
  - If either value is a string, the result becomes `"9k+"`. `z0WU.addReaction` returns `"9k+"` once the sum exceeds 9000 — [z0WU L2241-2247](z0WU)
  - `currentIcon` is overwritten when it is present.
  - `lastUpdate/lastSender/lastReactIcon/lastReceiveReactId` are only updated when `t.lastUpdate >= e.lastUpdate && -1 != t.lastReactIcon`.
  - Listeners (`updateReactionListener`) and the "latest reacted" list are notified in `setTimeout(...,1)`.

**Step 5: network send, `WK05.sendReaction` → `_callSendReaction` → `_send` → `fBUP.sendReactionMessage`.**
- Payload per message: `{rMsg:[{gMsgID, cMsgID, msgType}], rIcon, rType, source:6}`.
- `gMsgID` is blanked when the target still has a fake/local msgId, so the server must resolve it by `cMsgID`.
- A group id has its `g` prefix stripped and sets `isGroup`.
- Calls `waitForMessageId(clientId)` to remember the reaction's own client id for echo suppression.

All **[observed]** — [WK05 L719-780](WK05)

**Request format.**
- 1:1: `{react_list:[{message:JSON, clientId}], toid}` → `/api/message/reaction` (12410)
- Group: `{react_list, grid, imei}` → `/api/group/reaction` (12411)
- Both are AES-encrypted into `params=` and go to the REACTION domain via `_postSendMsg`.

All **[observed]** — [fBUP L2921-2950](fBUP); registry [675T L1036-1045](675T)

**Batching** (defaults `send_reaction_config:{batch_time:300, seen_batch_time:100, batch_size:10, max_react_list_length:50}` **[observed]** — NDmK):
- A new reaction joins the last queue entry if all of these hold: same `toUid`, the entry is not sending, and it is less than 300 ms old.
- If that entry already holds 10 items, the reaction is **dropped** with only a log line (`"[reaction] drop reaction"`) **[observed]** — [WK05 L755-775](WK05)
- After a network reconnect, `batchSendQueue` merges adjacent entries up to 50 **[observed]** — [WK05 L612-632](WK05)

**Failure handling (`errorHandler`)** **[observed]** — [WK05 L633-672](WK05):
- An item gets at most 1 retry (`retryCount > 1` → drop).
- `error_code -69` → drop.
- 112 → retry after 1 s.
- `ERR_NO_NETWORK` → wait for the CONNECTED event.
- `ERR_CONNECTION_TIMED_OUT` → retry after 2 s.
- Anything else → drop.
- No code path reverts the optimistic cache or UI. I found no caller that undoes `onReceiveReactions` (absence after grepping WK05/jW2l/r7Y6) **[observed]**.
- The success path only does `.then(d.a)` (response check) and discards the body. No server reaction id is stored, so `lastReceiveReactId` stays `"0"` for your own reactions **[observed]** — [WK05 L586-598](WK05)

**Echo suppression.** When your own reaction comes back over the ctrl socket with the same `cliMsgId`, `_preprocessReaction` drops it: `if (c.cliMsgId && this.waitForMsgId[c.cliMsgId]) { this.removeWait(...); continue; }` **[observed]** — [WK05 L326-345](WK05)
- `waitForMsgId` has no expiry. An entry is removed only when its echo arrives **[observed]**.

**What is (and is not) written at click time.**
- `Reaction.reaction` is not written immediately. `_pushQueueMessage` → `_scheduleSaveCacheToDb()` arms a 5-minute timer, and `_updateReactionInCache` only schedules the localStorage snapshot (see Q3) **[observed]** — [ofhN L491-509, L571-593](ofhN)
- `Reaction.live_emoji` is written by `checkIcon` only on receive (new `rType`), not on send **[observed]** — [ofhN L950-960](ofhN)
- `Core.message.hasReact`: no writer exists anywhere in the reaction path. A grep for `hasReact` hits only the `message` schema (`oRsZ`) and UI props (`hasReacts`, computed from `reacts`) **[observed]**.
- `Core.conversation` and notifications are not touched on send **[observed by absence in jW2l/WK05/ofhN send path]**.

**1:1 vs group differences on send** **[observed]** — [fBUP L2921-2950](fBUP):
- Field name (`toid` vs `grid`) and endpoint.
- The group request adds `imei`.
- The 1:1 path checks `lockSendMsg`; the group path does not (`!isGroup(e) && verifySetting(lockSendMsg)` in jW2l/r7Y6).

### Inferences
- **[inferred]** Optimistic local state can drift from the server permanently. A send can be dropped by batch overflow, by error code -69, by a second failure, or by app exit while queued (`sendQueue` lives only in memory). The cache still shows the reaction and nothing reconciles it later.
  - Technical trade-off: instant UI and few HTTP calls, at the risk of silent divergence and no user-visible failure state.
- **[inferred]** Counts are additive deltas (`{uid:{rType:count}}`). Any duplicate or missed event skews counts for good. The only guards are `4SuC` (5-minute TTL) and echo suppression.
  - Technical trade-off: a cheap merge with no server round trip, but not idempotent.
- **[inferred]** Using the target's `cliMsgId` (plus a blank `gMsgID` when the msgId is fake) lets you react before the server assigns the message id.
  - Technical trade-off: extra mapping machinery (`mapCliID`, wait queues) on every receiver.

### Gaps
- **[unresolved]** The server response schema for `/api/*/reaction`, and whether the server rate-limits or merges per-user counts. The client ignores the body.
- **[unresolved]** What `source: 6` means. A caller can override it via the `s = 6` default parameter.

## 2. Socket cmds that deliver incoming reactions, and how they are parsed and dispatched

### Takeaway
Incoming reactions arrive on the **ctrl socket**. The cmds are 612 `CTRL_PUSH_REACT`, 610 `CTRL_PULL_REACT`, 611 `CTRL_PULL_REACT_BIG_GR`, and 613 `CTRL_PUSH_CLEAR_REACT` for "seen" clears. Each payload carries separate `reacts` (1:1) and `reactGroups` arrays. `dThN` merges them into one `reactions` list and hands it to `WK05.processReactionMessages`. A legacy path also takes `msgType:"chat.reaction"` items out of polled message batches. I found no E2EE-specific reaction cmd.

### Cited Findings
- The cmd enum `Qtro` has `CTRL_PUSH_REACT: 612, CTRL_PUSH_CLEAR_REACT: 613, CTRL_PULL_REACT: 610, CTRL_PULL_REACT_BIG_GR: 611, CTRL_GET_LAST_SEEN_REACT: 614` **[observed]** — [Qtro L144-148](Qtro)
- `8RMw` (class `L`, `"ctr-handler"`) lists them in its ctrl-cmd list `w`. `onQueuedData` routes 610/611/612/613 (and 601/603) to `processControl` **[observed]** — [8RMw L44-57, L130-148](8RMw)
- `processControl` behaviour **[observed]** — [8RMw L169-206](8RMw):
  - Honours `resetLastActionId`.
  - Otherwise records `lastActionId` through `queueIds.addLastActionIds(n.queueStatus, ...)`.
  - Counts `controls + reacts + reactGroups` for offline metrics.
  - Calls `__gotData(n, saveActionId)` → `onMessage(...)`.
- Online and offline frames take the same path (`onOnlineData` and `onOfflineData` both → `onQueuedData`). On auth, offline cmds come from `ctrl_qCmds` → `signalGetOffline()` **[observed]** — [8RMw L79-129](8RMw)
- A staging-only trace logs `reactGroups.msgId`, `reacts.msgId` and `clearUnreads.lastMsgId` **[observed]** — [8RMw L219-236](8RMw)
- `dThN._preprocessCtrMsgs` merges `reacts` with `reactGroups`. Group entries get `idTo = "g" + idTo`, and an entry missing `idTo` is logged and dropped. The result becomes `e.reactions`. The frame is then pushed to an ordered work queue `{t:2, data, isRaw}` **[observed]** — [dThN L5551-5574, L6928-6930](dThN)
- Queue handler `h` → `_processCtrlMessages`, then `handleClearUnreadCtrl(e.clearUnreads)`, then `ne.a.processReactionMessages(e.reactions, t)` (`ne` = WK05). Consecutive same-type frames are concatenated (`e.data.reactions.push.apply(...)`) **[observed]** — [dThN L6741-6751, L6805-6828](dThN)
- Legacy "single reaction" path: polled message batches remove items with `msgType === "chat.reaction"` and call `processReactionMessages(i, t, true)`. `normalizeSingleReaction` maps `content.params` → `content` and `msgKey` → `idTo` **[observed]** — [dThN L6699-6738; WK05 L566-584](WK05)
- `fdn9` (chat handler) and `A9FD` contain no reaction references (grep for `react` returned nothing) **[observed]**.
- The monitor in `3OF5` counts frames under keys `"610_0"`, `"611_0"`, `"610_1"`, `"611_1"`, so subCmds 0 and 1 both exist for the pull cmds **[observed]** — [3OF5 grep `"610_0"`](3OF5)

**Parsing in `WK05.processReactionMessages`** **[observed]** — [WK05 L496-565](WK05). The steps run in this order:
1. If `off_message_reaction` is set, return.
2. Dedup with `4SuC.getNewReactions`.
3. `_preprocessReaction`.
4. `_processValidateMessageId`.
5. `ofhN.onReceiveReactions(finalData, cb)`.
6. Entries without a resolvable msgId go to `pushToPending`.

**`_preprocessReaction`** **[observed]** — [WK05 L307-433](WK05):
- `"0" == idTo` → `idTo = uidFrom` (1:1 normalisation).
- Tracks the max reaction id per conversation in `lastReactionId[idTo]`.
- Queues the reaction id for "delivered" receipts (`deliveredMsg.group[conv]` or `deliveredMsg.one_one`).
- Drops your own echoes (see Q1).
- `JSON.parse(preParse(content, ["gMsgID"]))` → `{rMsg:[...], rIcon, rType}`.
- Validates `rIcon` length against `R_ICON_MAX_LENGTH` (default 30, [Nk8M]) and requires a numeric `rType`. Failing items are skipped.
- Calls `checkIcon` (may write `live_emoji`).
- Builds `{rMsgId, reactions:{[uidFrom]:{[rType]:1}}, rClientMsgId:cMsgID, idTo, ts, lastSender:uidFrom, lastUpdate:parseInt(ts), lastReactIcon:rType, lastReceiveReactId:msgId}`.
- `currentIcon` is set only when `uidFrom == "0"` (your own reaction from another device).
- Several events for the same message in one batch are folded with `_pushToResultData`. A removal sets `{"-1":1}`; adds increment. The `last*` fields are taken from the newer `lastUpdate` or `lastReceiveReactId` — [WK05 L277-306](WK05)

**Dedup with `4SuC`** **[observed]** — [4SuC](4SuC):
- Key `${cliMsgId}_${idTo}_${uidFrom}` (the reaction event's own cliMsgId).
- Map capped at 1000 entries (FIFO eviction).
- Entries older than 5 minutes are pruned on save.
- Persisted to localStorage key `rcdk` with a 2 s debounce.

**Resolving the target msgId** **[observed]** — [WK05 L77-111, L139-276, L434-495](WK05):
- `gMsgID` when present.
- Else `mapCliID` (LRU of 900 entries, key `${conv}_${cliMsgId}`).
- Else `XS0u.getMessageByCliMsgId` from DB.
- Else park in `waitForMessage`. It is re-checked when new messages arrive (`pushNewMessageToMap`), every 10 s up to 3 times, and once after SyncMessageController `ON_SUCCESS`.
- After 3 checks the entry is skipped but never deleted.
- `_processValidateMessageId` also swaps a real msgId for a local fake one when the map points there. If the message is not found anywhere, it still keeps the reaction under the given id (`t[a] = s` + log `"msg's not found"`).

**E2EE.** No reaction-specific E2EE cmd exists in `Qtro`, and the reaction payload holds only msg ids, an icon and a type **[observed]**. The offline-preprocess metrics split messages into e2ee and plain, but list reactions only as `clearUnreadsReact` **[observed]** — [3OF5/IfQO grep](IfQO)

### Inferences
- **[inferred]** E2EE chats send reactions over the same plaintext REACTION-domain HTTP endpoint and ctrl socket. The server can see who reacted with which icon to which message id.
  - Technical trade-off: one simple path for all chats, but reaction metadata is not end-to-end encrypted.
- **[inferred]** 611 `PULL_REACT_BIG_GR` (judging by its name) separates large-group reaction traffic into its own pull queue so it cannot starve 1:1 delivery. The client handles 611 the same way as 610.
- **[inferred]** Reactions whose target message never arrives within the 3 retries stay in `waitForMessage` and never reach the cache. The reaction is lost locally while its ctrl-queue `lastActionId` has already advanced.
  - Technical trade-off: a bounded retry cost, but a small leak plus silent loss.
- **[inferred]** Using a separate ctrl socket with its own `lastActionId` cursor keeps reaction and seen traffic away from the message queue.
  - Technical trade-off: two ordering domains, so a reaction can arrive before its message (hence the wait machinery).

### Gaps
- **[unresolved]** What subCmd 0 vs 1 means on 610/611 (perhaps online vs offline, or compressed vs plain).
- **[unresolved]** Which socket frames carry 612 versus the pull cmds in practice. The client treats them the same.

## 3. The `ofhN` cache: flush timing, overflow, crash loss, and the shape of `reactions`

### Takeaway
`ofhN` keeps a `messageQueue` of reaction rows. Each row is marked `isInQueue = 1` (clean, S) or `2` (dirty, C). It snapshots the queue to localStorage about 60 s after a change and on `beforeunload`. It writes to SQLite only through:
- a 5-minute timer, armed only when *new* rows enter the queue;
- an overflow above 300 rows;
- `forceClearCacheAndSaveToDb` on logout.

`reactions` is a per-user map of per-icon counts: `{ "<uid>|0": { "<rType>": count | "9k+" } }`.

### Cited Findings
- Constants: `T = "react"` (localStorage key), `R = 3e5` (5 min DB flush), `b = 300` (queue cap, also the LRU size for `isFromMe`), `O = 100` (latest-reacts cap), `S = 1` (clean), `C = 2` (dirty) **[observed]** — [ofhN L26-31](ofhN)

**`_scheduleSaveCacheToDb`.**
- Arms a single timer for 5 minutes minus the time since the last save, then calls `_saveCacheToDbAndMarkAsNotUpdate()` **[observed]** — [ofhN L653-664](ofhN)
- Only `_pushQueueMessage` calls it **[observed]** — [ofhN L508](ofhN)
- `_updateReactionInCache` (an update to an already-cached row) marks the row dirty (C) and only schedules the localStorage snapshot **[observed]** — [ofhN L571-593](ofhN)

**`_saveCacheToDbAndMarkAsNotUpdate`** **[observed]** — [ofhN L617-652](ofhN):
- Collects dirty rows.
- `d/7P.updateMsgReaction` → `Reaction.Reaction.insertMulti(rows, {replace:true})`.
- `deleteReactions` → `deleteMulti` for rows whose `reactions` is null.
- Marks the successfully written rows clean.
- Bug: `n.push(t)` runs unconditionally *and* again when `t.reactions` is set. Rows with reactions are inserted twice in one `insertMulti`, and rows without reactions are both upserted and deleted:
```js
t && t.rMsgId && this.isInQueue[t.rMsgId] === C && (n.push(t), t.reactions ? n.push(t) : a.push(t.rMsgId));
```

**`_pushQueueMessage` overflow** **[observed]** — [ofhN L491-509, L594-616](ofhN):
- New rows are `unshift`ed (newest first).
- When the length exceeds 300, it calls `_saveCacheToDbAndRemove(300, len - 300 + numberMessage(15))`.
- That writes the *dirty* rows beyond index 300 and removes only the ones written successfully.
- Clean rows beyond 300 are not removed.
- Rows built for "not found in DB" reads carry `isResponseForUI` and are filtered out, so they are never cached.

**`_scheduleSaveCacheToLocalStorage`** **[observed]** — [ofhN L665-695](ofhN):
- Writes `messageQueue` (and the ids of `latestReacts` under `l_r_msg`) to per-user secure localStorage `react`.
- Fires on `beforeunload`, or 60 s later from a timer.
- The guard is broken: `this._saveCacheToLocalStorageHandler = window.addEventListener(...)` always stores `undefined`. Every call therefore adds a new listener and a new 60 s timer.

**Startup, `init` → `_loadReactionCache`** **[observed]** — [ofhN L220-238, L790-810](ofhN):
- Reloads the localStorage queue (with legacy migration via `Kfp5`).
- Marks every reloaded row **dirty** (`isInQueue[t] = C`).
- Also loads `unread_react`, the icon map (`live_emoji`), queued clear-unread requests (`cl_u_r`), and the latest-reacted list.
- `init` is skipped when `off_message_reaction` is set.

**`forceClearCacheAndSaveToDb`.**
- Awaits a full dirty flush, then removes the `react` and `cl_u_r` keys **[observed]** — [ofhN L1043-1050](ofhN)
- Its only caller is the logout/data-cleanup routine `k()` in `X4fA` (`await P.b.forceClearCacheAndSaveToDb()`) **[observed]** — [X4fA grep](X4fA)

**DAL, `d/7P`** **[observed]** — [d/7P](d_2f7P):
- Holds a `_commitingData` LRU (100 entries) of rows in flight during `insertMulti`/`deleteMulti`.
- `getReaction` builds that list with `a.filter(...)` and *discards* the result. It then queries all ids and lets the DB rows overwrite the in-flight values.
- For ids missing below `_lowerBoundId`, `getReaction` retries with integer keys (legacy int ids) and rewrites them as snowflake rows (`retryGetReaction`).
- A 5 s timeout wrapper `_makeRequest` exists but has no caller in the module.
- No explicit transaction is opened at this layer; it is a single `insertMulti(..., {replace:true})` per flush.

**Row shape** (`y()` defaults and the `pRxM` schema) **[observed]** — [ofhN L32-44; pRxM](pRxM):
- Fields: `idTo, msgType:"chat.reaction", rClientMsgId, rMsgId (PK, snowflake), rMsgType, currentIcon (default 3 = "/-strong"), reactions json, lastSender, lastUpdate, lastReceiveReactId (snowflake), lastReactIcon, ts`.
- The DB is per user (`<user>/Reaction.db`, or IDB `r_db`), with corruption impact FULL.

**Meaning of the fields** **[observed]** — [ofhN L1092-1122, L1077-1091; WK05 L380-405](ofhN):
- `reactions`: `{uid: {rType: count}}`. Local-user keys are `"0"`. Values are numbers, or `"9k+"` above 9000.
- `currentIcon`: the icon the *local user* last chose. It is set only from your own sends, or your own reactions arriving from another device (`"0" == uidFrom`), and is never cleared on removal.
- `lastSender` / `lastReactIcon` / `lastUpdate` / `lastReceiveReactId`: the newest non-removal event by `lastUpdate`. The server `ts` is used for incoming events and local `getTimeNow()` for your own.

**Default icon table.** `d/7P` holds a 90-entry default `live_emoji` table (rType → rIcon, e.g. 5 `/-heart`, 3 `/-strong`). `getLiveEmoji` seeds it when the table is empty **[observed]** — [d/7P L10-98, getLiveEmoji](d_2f7P)

### Inferences
- **[inferred] Crash-loss window.**
  - A dirty change reaches localStorage within about 60 s, or immediately on a clean `beforeunload`.
  - It reaches SQLite only when a later *new* row enters the cache and the 5-minute timer fires, on overflow, or on logout.
  - A hard crash (no `beforeunload`) loses up to about 60 s of reaction changes outright, both your own optimistic ones and incoming ones.
  - The server will not re-push incoming ones, because the ctrl-queue `lastActionId` was already saved through `saveActionId`.
  - Your own sends are on the server already; incoming deltas are not recoverable.
  - Technical trade-off: very few DB writes during reaction bursts, at the cost of a durability gap and of relying on localStorage as the real persistence layer.
- **[inferred]** Updates to rows already cached do not arm the DB timer. Dirty rows can therefore stay out of SQLite for a whole session when no new message reactions are loaded. Rows reloaded at startup are all dirty, so they are rewritten wholesale at the next flush.
  - Technical trade-off: the code stays simple, but write amplification and staleness are unpredictable.
- **[inferred]** Overflow never evicts clean rows. `messageQueue`, and with it the `JSON.stringify` snapshot written every 60 s, can grow past 300 in long sessions.
  - Technical trade-off: memory and localStorage size grow without bound, and the main-thread cost of stringify grows with it.
- **[inferred]** Storing counts per user and per icon lets one row answer both "total per icon" and "who reacted".
  - Technical trade-off: the JSON blob grows with group size, and every update rewrites the whole blob.

### Gaps
- **[unresolved]** Whether the SQLite adapter wraps `insertMulti` in a transaction (adapter module not read).
- **[unresolved]** The exact effect of the double-insert bug (does `insertMulti` with replace tolerate duplicate PKs in one batch?).

## 4. When `unread_react` is written and cleared, and how it relates to the badge and `lastSeenReactId`

### Takeaway
`unread_react` holds **one row per conversation** (PK `conversationId`): the newest reaction by someone else on *your* message. It is written by `callNotify` and deleted by `clearUnreadReact`. Clearing also advances `Core.unread_conv.lastSeenReactId`, enforced to only grow, and queues a batched POST to `react_seen` (12448/12449). It does not change the message unread count (`smsUnreadCount`). The conversation item shows it as a separate indicator.

### Cited Findings
**Selecting candidates.**
- `WK05.addUnreadCandidate` ignores your own reactions (`uidFrom !== "0"`). Reactions without a resolved msgId go to `pendingUnread`, keyed by cliMsgId **[observed]** — [WK05 L796-806](WK05)
- `ofhN.addUnreadCandidate` keeps the highest reaction id per target message. For `rType -1` it deletes the candidate, and also clears the unread when the `handle_unreact` config is on (default 0) **[observed]** — [ofhN L1167-1180; NDmK `handle_unreact:0`](ofhN)

**Triggering.** `updateReaction` → `_checkUnreadCandidates(prevState, rMsgId)` **[observed]** — [ofhN L386-443](ofhN):
- Rejects reactions whose id is not greater than `lastReceiveUnread[conv]`.
- `shouldShowPopupNoti` is true only when the previous state had *no* reaction from that user.
- Resolves "is this my message?" through the `isFromMe` LRU (300 entries), falling back to `XS0u.getMessage`.
- When the message is not found locally, retries via `pendingUnreadCandidates` (`unread_react_setting:{retryGetMsgTimeout:1000, retryNum:3}`) **[observed]** — [ofhN L306-385; NDmK](ofhN)

**Notifying.** `processPushNotifyDataToQueue` **[observed]** — [ofhN L250-305, L169-185](ofhN):
- Requires `isFromMe` and a conversation that is not hidden.
- Normal mode: calls `callNotify` immediately.
- Otherwise: queues, and `flushNotifyDataQueue` coalesces to the highest reaction id per conversation.
- Delay values come from `delay_noti_react` (`when_disconnect_network / when_resume_app / when_start_app: 999 ms`, `max_waiting: 30000`). `3OF5` switches modes on those app states **[observed]** — [iiHg L13-18; iy3m; 3OF5 grep TimeFlushNotiReact](iy3m)

**`callNotify`** **[observed]** — [ofhN L259-281](ofhN):
- Accepts only ids greater than `lastReceiveUnread`.
- Optionally fires the popup (`notifyFunction`).
- Sets `unreadMap[conv]`.
- `d/7P.updateUnreadReact` → `UnreadReact.insert(e,{replace:true})`. Not awaited; errors are only logged — [d/7P updateUnreadReact](d_2f7P)
- Listeners run via `setTimeout(0)`.

**Row shape.** `{userId, conversationId, msgId (target), reactIcon, reactionId, reactionCliId}` **[observed]** — [pRxM UnreadReact](pRxM)

**Clearing when you read a conversation.**
- `UnreadDataManager.onReadConversation` (3OF5) calls `WK05.sendClearUnread(conv, lastSeenReactId)`.
- Reading from the conversation list calls `Em8I.readMessageOfConvListByID` → `WK05.clearUnreadIfExist` **[observed]** — [3OF5 grep `sendClearUnread`; Em8I L1643-1653](Em8I)
- `sendClearUnread` takes `lastReactionId[conv]` (max id seen on any incoming reaction). If that is greater than `lastSeenReactId`, it calls `ofhN.clearUnreadReact(conv, id)` and then `addClearUnreadData` **[observed]** — [WK05 L874-888](WK05)

**`ofhN.clearUnreadReact`** **[observed]** — [ofhN L870-898](ofhN):
- Monotonic guard.
- Refuses when the current unread id is larger than the id being cleared.
- Sets `lastReceiveUnread[conv]`.
- Deletes `unreadMap[conv]`.
- `UnreadReact.delete(conv)`, not awaited.
- `XS0u.clearUnreadReaction(conv, id)`.
- Notifies clear listeners.

**`XS0u.clearUnreadReaction` → `UnreadDataManager.updateLastSeenReactId`** **[observed]** — [XS0u L4623-4641; 3OF5 grep](XS0u):
- Rejects an id that is not greater than the current one.
- Then calls `forkUpdateCacheAndDB(s, false)`. The `false` skips `unreadChanged`, so the badge counters are not recomputed. The DB write `updateInDB` is awaited inside the fork, but the caller does not await it.

**Telling the server (`react_seen`)** **[observed]** — [ofhN L1152-1166, L967-983; WK05 L808-873; fBUP L2887-2920](WK05):
- `addClearUnreadData` upserts `{convId, reactionId}` into `clearUnreadQueue`, persisted to localStorage `cl_u_r`.
- `runClearUnread` waits `seen_batch_time` (100 ms), then `getFirstBatchClearUnread` takes one batch that is *all group* or *all 1:1*.
- The batch is POSTed: `/api/message/react_seen` (12448) or `/api/group/react_seen` (12449) with `{seenInfos:[{msgIds:[reactionId], uid|groupId}], imei}`.
- Retry rules: 112 → 3 s; no network → on reconnect; default → `awakeTimeAfterFail` backoff starting at 3 s.
- Bug: `clearUnreadErrorHandler` begins with `if (-69 === e.error_code) return void this.onSendDone();`. `onSendDone` shifts the reaction *send* queue, and the later `case -69` (`onStopSendClearUnread`) is unreachable for `error_code` errors.

**Clears from other devices or the server.** ctrl `clearUnreads` entries with `type === CLEAR_UNREAD_TYPE.REACTION` → `WK05.onReceiveClearUnreadCtrl` → `ofhN.clearUnreadReact(idTo, lastMsgId)` **[observed]** — [dThN L8303-8320; WK05 L889-904](dThN)
- The preload (`pSni` / `+tVb`, `getLastMessagesForPreview`) returns `clearUnreadsReact` → `handleClearUnreadCtrl` **[observed]** — [pSni, +tVb grep](pSni)

**Startup and reconnect resync (`4f+N.syncReactStatus`)** **[observed]** — [4f+N L56-213; oQzU L232-238; fBUP L6609-6618](4f_2bN):
- Runs after the local unread rows load. It also runs on ctrl-socket `ON_DONE_OFFLINE`, on network reconnect, and on long-poll queue overflow.
- For each conversation that has an unread reaction, it asks the server for last seen.
- Uses WS cmd 614, subCmd 0, `{oneone, group}`, falling back to HTTP `GET /api/react/gLastSn` (12450).
- Requests are chunked by `last_seen_react.max_thread_get_last_seen`, with a cap of `max_batch_get_last_seen`.
- Retries with Fibonacci×1 s + random salt.
- Results go to `handleClearUnreadCtrl`.

**Conversation-list UI.** When `noti_center_config.unread_react_in_conv` is on, the item shows `ofhN.getUnread(conv)` only if `reactionId > unread_conv.lastSeenReactId`. If the conversation is active when an unread reaction arrives, it calls `UnreadDataManager.onReadConversation(conv, false)`, clearing it immediately **[observed]** — [Zb+t L7335-7420](Zb_2bt)

### Inferences
- **[inferred]** Keeping a single row per conversation, with ids that only grow, makes unread state a high-water mark. It is cheap and order-tolerant, but only the latest reaction is remembered.
  - Technical trade-off: no history of which messages got reactions while you were away (the "latest reacts" list is in memory and capped at 100).
- **[inferred]** A conversation with only reaction-unread has no count badge (`smsUnreadCount` is untouched). The only signal is the conversation-item indicator and the optional popup.
- **[inferred]** The `unread_react` and `lastSeenReactId` writes are fire-and-forget and live in two different DBs (Reaction vs Core). A crash between them can leave them inconsistent, and the next `syncReactStatus` repairs that from the server.
  - Technical trade-off: no cross-DB transaction, so the server is relied on to reconcile.

### Gaps
- **[unresolved]** The default values of `last_seen_react.max_thread_get_last_seen` and `max_batch_get_last_seen` (not found in the `NDmK` excerpt I read).
- **[unresolved]** Whether `getTotalUnread()` (the number of conversations with unread reactions) feeds any global badge. I found no caller in the files I read.

## 5. Are reactions part of gap sync, phone sync or history load?

### Takeaway
Reactions missed while offline are re-delivered only through the ctrl socket's offline queue (`ctrl_qCmds` → pull cmds 610/611 with a `lastActionId` cursor). When older messages are loaded, their reactions come **only from the local cache or DB**. The client has no HTTP endpoint to fetch reaction summaries, and I found no reaction fields consumed from message-history or phone-sync responses.

### Cited Findings
- The full REACTION-domain endpoint registry has 7 entries: `react_delivered` (12423 1:1, 12424 group), `react_seen` (12448/12449), `reaction` (12410/12411), `react/gLastSn` (12450). None of them fetches reaction contents **[observed]** — [675T L1036-1045](675T)
- **Delivered receipts:** every incoming reaction id is buffered in memory and flushed **every 30 min** (`18e5`). 1:1: `POST /api/message/react_delivered {msg_ids, imei}`. Group: one POST per group, `/api/group/react_delivered {grid, msg_ids, imei}` **[observed]** — [WK05 L782-795; fBUP L2086-2113](WK05)
- **Offline delivery:** on ctrl-socket auth, `ctrl_qCmds` lists the offline cmds and `signalGetOffline()` pulls them. Pulled frames run through the same `processControl` → `processReactionMessages` path **[observed]** — [8RMw L79-129](8RMw)
- **History load:**
  - The chat box collects visible messages without `reacts` and calls `ofhN.get(ids)` (cache → DB). It then dispatches `ChatBoxActions.LOAD_REACTIONS`, and reducers merge with `mergeReactions` / `mergeReactionPerMsg` **[observed]** — [+ISi grep `LOAD_REACTIONS`; iKSP L17885-17900; MPLC L1165-1173](iKSP)
  - The V2 store does the same with `getFromCacheSync` and `Vv.b.get(r, true)` **[observed]** — [3OF5 grep `getDataFromCache`](3OF5)
- `chat.reaction` appears in only two modules, `dThN` (the polling filter) and `ofhN` (row default) **[observed]**.

### Inferences
- **[inferred]** On a fresh install, a new device, or after local DB loss, older messages show no reactions. Reactions exist only on devices that were online, or pulled the ctrl queue, when they happened. When the long-poll queue overflows (`4f+N.onLPQueueOverflow`), only seen state is resynced, not reaction contents.
  - Technical trade-off: no server-side reaction read API and no extra payload on history fetches, at the cost of incomplete reaction history across devices.
- **[inferred]** The 30-minute in-memory delivered buffer is lost if the app quits first.
  - Technical trade-off: very few receipt requests, but receipts are approximate.

### Gaps
- **[unresolved]** Whether the server's message-history or phone-sync payloads (`/api/syncmsg/*`, backup restore) carry reaction data that the client ignores. I did not read those response parsers end to end.

## 6. Group-specific behaviour: reactor lists, limits, "who reacted", server aggregation

### Takeaway
Groups use the same client-side aggregation as 1:1. The server sends one event per (user, icon) tap, and the client builds a `{uid:{rType:count}}` map. The differences are the endpoint and field names, a separate `reactGroups` array or cmd (611 for big groups), and receipts batched per group. The "who reacted" view is drawn from the local per-uid map. I found no server fetch for reactor lists.

### Cited Findings
- **Send:** `/api/group/reaction`, with `grid` (the group id without the `g` prefix) and `imei` **[observed]** — [fBUP L2921-2950](fBUP)
- **Receive:** `reactGroups` items get the `g` prefix and are merged with 1:1 `reacts` **[observed]** — [dThN L5560-5571](dThN)
- **Clear/seen:** `getFirstBatchClearUnread` never mixes groups and 1:1 in one request (`startsWith(GROUPID_PREFIX)` partition) **[observed]** — [ofhN L967-983](ofhN)
- **Reactor tooltip (`r7Y6.prepareData`):**
  - Iterates the per-uid keys of `reactions`.
  - Shows up to 3 display names (`FriendsManager.getDName`), puts "You" (`STR_YOU_2`) first when `"0"` is present and fewer than 3 names were collected, and shows `total` = the number of distinct reactors.

  All **[observed]** — [r7Y6 L80-96](r7Y6)
- The V2 store exposes `getReactedListFromMessage`, built from the same local data. The config `max_popup_username_character: 25` truncates names **[observed]** — [3OF5 grep; UcF8 reaction_v2](3OF5)
- **Limits found:**
  - Per-icon count shows `"9k+"` above 9000.
  - `R_ICON_MAX_LENGTH` (default 30) for incoming icons.
  - Send batching (10 per 300 ms per target; extra reactions are dropped).
  - Merged batches up to 50.

  All **[observed]** — [z0WU L2241-2247; Nk8M; NDmK](NDmK)

### Inferences
- **[inferred]** In large groups, aggregating on the client means each tap is a separate push to every member. The reaction JSON grows with every distinct reactor (one key per uid).
  - Technical trade-off: a simple server fan-out, but O(reactors) blob size and per-tap push load. The separate 611 big-group pull likely exists to contain that load.
- **[inferred]** The "who reacted" list is only as complete as this device's receive history (see Q5).

### Gaps
- **[unresolved]** Whether the server enforces a per-user reaction cap per message, or aggregates counts in the push. The client accepts any per-event count of 1 and adds them up.
- **[unresolved]** How a full reactor list (more than 3 names) is drawn in the V2 detail popup. I did not trace `xq.d` / the `vhlx` popup component.
