# Zalo PC multi-reaction: DB and sequence diagrams (checked 19 Nov 2026)

## Short version

Zalo PC has no single "my reaction" field. Every tap is its own +1 for one person and one icon. Each message keeps one JSON blob shaped `{uid: {rType: count}}`, so one person can hold several icons, and tapping the same icon again raises its count ("9k+" once it passes 9000). A removal (`rType:-1`) clears all of that person's icons on the message.

Taps show on screen right away and are sent in batches without waiting for the result, and the screen is never rolled back. Reactions from the server arrive mainly on the control socket (cmds 610/611/612), and also as `chat.reaction` items in the chat message stream. They are de-duplicated, added into an in-memory cache and drawn. They reach SQLite only through a lazy flush; localStorage is the real persistence layer. There is no API that fetches reactions.

Source: the real Zalo for macOS 26.11.10 code, re-extracted from `/Applications/Zalo.app` on 19 Nov 2026 and checked claim by claim. That check confirmed 76 of 95 claims; this version fixes the rest. References are `module:line` in that pretty-printed copy, kept outside the repo. Nothing was run. Companion page: "Zalo PC reactions: multi-device sync, races and local saving (checked 19 Nov 2026)".

## 1. Where reactions are stored

### SQLite `<user>/Reaction` (web IndexedDB: `r_db`) — pRxM:157, 161

| Table | Primary key | One row means | Written by |
|---|---|---|---|
| **reaction** | `rMsgId` (target message id) | **One row per reacted message**, not per member and not per emoji. `reactions` = `{uid:{rType:count or "9k+"}}`; your own user id is always `"0"`. Also `idTo`, `msgType` (always "chat.reaction"), `rClientMsgId`, `rMsgType`, `currentIcon`, `lastSender`, `lastUpdate`, `lastReceiveReactId`, `lastReactIcon`, `ts` (pRxM:44-72) | `ofhN` → `d/7P.updateMsgReaction` = `insertMulti({replace:true})` (d_7P:214-235). `deleteReactions` = `deleteMulti` for rows whose `reactions` is null (d_7P:192-212). `retryGetReaction` rewrites old rows that used number keys (d_7P:107-128) |
| **unread_react** | `conversationId` | One row per chat: the newest reaction someone else put on *your* message (pRxM:135-152) | `ofhN.callNotify` → `updateUnreadReact`, not awaited. It fires only for your own message, a non-hidden chat, a sender other than `"0"` and a newer id (ofhN:250-266, WK05:762-770) |
| **live_emoji** | `rType` | Icon code → icon string. Seeded with **82** rows, only when the table is empty (d_7P:10-93, 248) | `checkIcon` when an unknown `rType` is received; never on send (ofhN:950-958, WK05:375) |
| **effect_res** | `icon` | A generated or downloaded reaction effect (pRxM:12-27) | `updateEffect` from `zq+o.genReactEffectResource` (d_7P:258-262) |

Field details:
- **`currentIcon`:** your last pick. Its default is the config `default_reaction` rType 3 (ofhN:38, NDmK:2776-2777). It is set only for your own reactions that aren't removals, and is never cleared (ofhN:1089, 1115, WK05:400-402). It is set without a time check, so an older reaction of yours from another device that arrives late can roll it back.
- **`lastReceiveReactId`:** stays `"0"` for your own taps (ofhN:1087).
- **When a removal empties a message:** `reactions` becomes `{}`, not null, so the row is **saved with an empty map and not deleted** (ofhN:476-489, 627, 1091-1112).
- **Corrupt database:** Reaction.db is flagged `corruptionImpact: IMPACT_FULL` (pRxM:171). The wipe routine itself was not re-read.

Related columns in Core:
- `Core.message.hasReact` exists only in the schema and UI props. Nothing writes it.
- `Core.unread_conv.lastSeenReactId` only moves forward and is written without waiting (XS0u:4618-4636).

### localStorage

- **`react`**: a snapshot of the whole reaction cache, written 60 s after a change and on `beforeunload` (ofhN:26, 665-695). The guard meant to merge these never works (`window.addEventListener` returns undefined), so every change adds its own 60 s timer and its own `beforeunload` listener (ofhN:684-694).
- **`l_r_msg`**: the ids of the latest-reacted messages, in their own key (ofhN:684).
- **`r_l_b`**: a lower-bound id used to re-read old rows that used number keys (ofhN:794-801, d_7P:107-177).
- **`rcdk`**: the duplicate filter for incoming reactions (4SuC:6-65).
  - The key is `${cliMsgId}_${idTo}_${uidFrom}`, with at most 1000 entries (oldest out first).
  - A lookup never checks age. Entries older than 5 min are removed only when the store is saved, 2 s after a change.
- **`cl_u_r`**: the queue of pending clear-unread / react_seen requests (ofhN:795, 1186-1193).
- **Logout** leaves `l_r_msg`, `rcdk` and `r_l_b` in place.

### In memory only (lost on a crash) — WK05:28-38

- The send batches in `sendQueue`.
- `waitForMsgId`, which hides your own echoes. Entries never expire.
- `mapCliID`, an LRU of 900.
- `waitForMessage`, for reactions whose message hasn't arrived yet. Entries past 3 checks are never removed.
- `lastReactionId[conv]` and the delivered-receipt buffer.
- Whether each row is clean (1) or changed (2) (ofhN:30-31).

## 2. Sequence: you tap a reaction, including several quick taps

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant F as jW2l.send
  participant M as ofhN cache (memory)
  participant Q as WK05.sendQueue
  participant S as Zalo server
  participant LS as localStorage "react"
  participant DB as Reaction.db

  U->>F: tap heart (rType 5)
  F->>F: new clientId per tap (jW2l:44)
  F->>Q: queue it: last batch only, same chat, not sending, under 300 ms old, at most 10 (the 11th is DROPPED but still drawn)
  F->>M: "0".5 += 1, lastUpdate = getTimeNow() (server-corrected clock)
  M-->>U: redraw: at once if the row is cached, after a serial DB read if not
  U->>F: heart again + like, within 300 ms
  F->>M: "0":{5:2, 3:1} redrawn
  F->>Q: same batch, now 3 items
  Q->>S: after 300 ms: POST /api/message/reaction (12410) or /api/group/reaction (12411) {react_list:[...3]}
  S-->>Q: reply: only checked for an error, the body is thrown away
  alt error 112 / timeout / offline
    Q->>Q: one retry for the whole batch (1 s / 2 s / when back online)
  else -69 or any other error
    Q->>Q: whole batch dropped, the screen is NEVER rolled back
  end
  S-->>Q: your own echo on the control socket (same cliMsgId) → skipped (waitForMsgId)
  M->>LS: snapshot 60 s later (one timer per change)
  M->>DB: later: only when the 5-min timer, 300 rows or logout fires
```

Code: jW2l:44, 64-79; WK05:583-598, 618-664, 680-738; ofhN:1076-1128.

- **Reliability.** A tap can be lost without notice four ways:
  - it is the 11th tap in a full batch;
  - the batch gets any error other than 112, a timeout or no network (those three get one retry);
  - you quit while it is still queued (the queue is only in memory);
  - the app crashes before the snapshot.

  The screen keeps showing the reaction, and nothing corrects it later.
- **Reliability: retry after reconnect.** Neighbouring unsent batches for the same chat are merged, up to 50 items. The failed batch is still marked as sending, so it is resent alone first (WK05:599-617, 640-651).
- **Reliability: lost reaction batch.** A -69 error on a `react_seen` request runs `onSendDone()`, which drops the head of the **reaction** send queue (WK05:798-811).
- **Time.** `getTimeNow()` is `Date.now()` plus an offset from the server once the time sync is active (bUXd). So a wrong PC clock affects `last*` only before that sync. Incoming reactions use the server `ts`. The `last*` fields move only when `lastUpdate` is not older and the event isn't a removal (ofhN:1116-1121).
- **Concurrency.** The tap itself has no debounce. The only throttle is the send batch: 300 ms, 10 items, and 300 ms between batches. Rows not in the cache go through a FIFO read → merge → mark-changed queue (ofhN:696-719, 1054-1074).

## 3. Sequence: a reaction arrives from the server

```mermaid
sequenceDiagram
  autonumber
  participant S as Server
  participant WS as 8RMw control handler
  participant D as dThN work queue
  participant W as WK05.processReactionMessages
  participant DD as Duplicate filter (rcdk)
  participant M as ofhN cache
  participant UI as Chat box
  participant DB as Reaction.db

  S->>WS: cmd 612 push (or 610/611 offline pull) {reacts, reactGroups}
  Note over S,W: also: chat.reaction items in the chat message stream → same function
  WS->>D: compute lastActionId; join reacts + reactGroups ("g" prefix; only group entries need idTo)
  D->>D: saveCtrlData: lastActionId written to localStorage BEFORE the reactions are processed
  D->>W: processReactionMessages (async, not awaited)
  W->>DD: drop duplicates (cliMsgId_idTo_uidFrom)
  W->>W: drop your own echo, check rIcon length and rType, unknown icon → live_emoji, combine events per message (tap order kept)
  W->>W: find the target message: server id → mapCliID → DB → else park in waitForMessage
  W->>M: add the counts; -1 deletes that person's icons first
  M-->>UI: redraw counts and "who reacted" (3 names + top 3 icons + total)
  M->>DB: if the reaction is on MY message: upsert unread_react (not awaited, throttled)
  Note over M,DB: the reaction row itself is saved only by the lazy flush
  W->>S: "delivered" receipts sent every 30 min (own echoes included)
```

Code: Qtro:144-148; 8RMw:126-147, 175-190; dThN:5547-5568, 6688-6690, 6727-6742, 8352; WK05:284-311, 335-349, 376-496, 739-754; ofhN:169-185, 250-305.

- **Reliability: crash after the read position moves.** `lastActionId` is saved before the reactions reach any store. A crash before the snapshot loses them for good, because the server won't resend them.
- **Reliability: parked reactions.**
  - The 10 s × 3 database re-check is set up only once, after the first message sync.
  - After that, a parked reaction is applied only if its message arrives later in the session (`pushNewMessageToMap → checkWaitForMessage`).
  - It is lost on restart (WK05:67-74, 90-115, 143-213).
- **Reliability: duplicates.** Counts are added. A duplicate that arrives after its `rcdk` entry has been dropped raises the count permanently.
- **Reliability: own echo after a restart.** `waitForMsgId` is memory only, so after a restart your own echo is added on top of the +1 already in the snapshot (WK05:345, 757).
- **Time and order.**
  - Within one incoming batch, tap order is kept. `_pushToResultData` replaces the user's map with `{"-1":1}` on a removal. Adds after it build up beside it, and `updateReaction` applies "delete, then add" (WK05:286-294, ofhN:1100-1110).
  - Across batches, a late `-1` wipes newer adds, because it has no time check.
- **Concurrency.**
  - The `dThN` queue is ordered (100 ms between items).
  - `processReactionMessages` is async and not awaited, so two batches can interleave at the DB lookups (dThN:6742, 6830-6850).
  - A change to a cached row is synchronous. Rows not in the cache go through the FIFO.

## 4. Sequence: restart and offline

```mermaid
sequenceDiagram
  autonumber
  participant App as App start
  participant M as ofhN.init
  participant LS as localStorage react / l_r_msg / cl_u_r
  participant DB as Reaction.db
  participant WS as Control socket
  participant S as Server
  participant CB as Chat box (history load)

  App->>M: init (skipped if off_message_reaction)
  M->>LS: load the snapshot (fallback: SecureLocalstorage <uid>_react) → mark EVERY row as changed
  M->>DB: load unread_react, live_emoji (seed if empty); cl_u_r queue
  App->>WS: login → signalGetOffline()
  WS->>S: pull missed control commands from lastActionId
  S-->>WS: 610 / 611 frames → same path as section 3
  WS->>App: syncReactStatus: cmd 614 (fallback GET /api/react/gLastSn, 12450) → SEEN state only
  CB->>M: messages on screen → ofhN.get(ids) (cache → DB) → mergeReactions
  Note over CB,S: no API returns reactions: on a new device or after losing the DB, old messages show none
  App->>DB: logout → forceClearCacheAndSaveToDb (write every changed row)
```

Code: ofhN:220-237, 791, 797-820, 899-932, 1006-1049; 8RMw:77-97; 4f+N:69-77, 116-252; 675T:1040-1046.

- **Reliability: what really persists.**
  - localStorage, not SQLite, is the real store. Every loaded row is marked as changed, so the next flush rewrites all of them.
  - Changing a row already in the cache doesn't start the 5-minute timer. Loading any row that isn't cached does, and that timer then flushes every changed row (ofhN:571-593, 508, 1022).
  - Unchanged rows past 300 are never evicted, so the snapshot keeps growing (ofhN:594-615).
- **Reliability: offline taps.** A tap made offline waits in memory until the app reconnects. If you quit first, the server never gets it, but the snapshot still shows it.
- **Reliability: flush bugs.**
  - Rows with reactions are pushed twice. Rows with null reactions are both upserted and deleted (ofhN:627).
  - Rows are marked "saved" after the await, so a change made during the write never reaches SQLite (ofhN:617-640).
  - `_commitingData` is thrown away. The impact is small, because reads check the memory cache first (d_7P:133-150).
  - The flush never uses a transaction. The client treats it as per-row success or failure.
- **Time.** `react_seen` is batched every 100 ms (NDmK:2787, WK05:845-854). Delivered receipts go every 30 min and are lost if the app quits first.

## 5. Checked against the code

**Confirmed:**
- The `{uid:{rType:count}}` counting model, `-1` removal and "9k+".
- Batching: 300 ms / 10 items with the 11th dropped / up to 50 when merged, and 300 ms between batches.
- The payload and endpoints 12410 / 12411.
- One retry for 112 / timeout / offline only, and no rollback.
- Echo suppression and the duplicate-filter key.
- Control commands 610-614 (611 = `CTRL_PULL_REACT_BIG_GR`).
- The cache timings: 60 s localStorage, 5-minute SQLite, 300 rows.
- The four tables, their keys and who writes each.
- The `unread_react` / `lastSeenReactId` flow.
- No API that returns reactions.
- Both flush bugs.

**Corrected in this version:**
- `live_emoji` is seeded with 82 rows, not 90.
- The latest-reacted ids are in their own key, `l_r_msg`.
- Your own taps use a server-corrected clock.
- Reactions also arrive in the chat message stream.
- A removal that empties a message leaves an empty row.
- Parked reactions are not dropped after 3 checks.
- Only some errors are retried.
- The reconnect merge skips the failed batch.
- Incoming batches can interleave at DB lookups.
- `lastActionId` is saved in `dThN`, not `8RMw`.

**Still inferred:**
- That client and server can drift apart without anyone noticing.
- That a removal and an add give different results depending on arrival order across batches.
- That 611 exists to keep big-group traffic separate.
- That reactions are not end-to-end encrypted (the payload is plain JSON inside transport AES).

## 6. Still unknown

- What the server sends back, and whether the server limits taps or keeps counts.
- What `source:6` means to the server. It is a constant default on the client (WK05:680).
- Whether the native SQLite layer wraps `insertMulti` in a transaction.
- Whether phone-sync data carries reactions.
- Anything specific to the web (IndexedDB) build.
- Any runtime measurement.
- subCmd 0 vs 1 on 610-613: the client only logs it and otherwise ignores it (8RMw:126-157).
