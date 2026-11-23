# Zalo PC reactions: multi-device sync, races and local saving (checked 19 Nov 2026)

## Short version

Zalo doesn't sync reaction counts between devices. It forwards events. Every tap becomes one "+1 from user U, icon X" event. Each device adds up the events it receives, and the client never receives a total from the server. Devices agree only if each one gets every event exactly once, in a matching order.

Zalo avoids most race conditions instead of fixing them. Adding gives the same result in any order, so concurrent reactions never conflict. Every change to a row runs one at a time on one JS thread or queue. A removal is the exception: it wipes the user's icons, so its position relative to adds matters.

When you tap, nothing is written to the local DB. The tap lives in memory and is copied to localStorage about 60 s later. It reaches SQLite only when another row is loaded into the cache (which starts a 5-minute timer), when the cache passes 300 rows, or at logout.

What it costs:
- Counts can be wrong forever on one device: a late duplicate, a lost event, or add vs removal arriving in different orders.
- A new device shows no reactions.
- A crash can lose taps that the screen showed.

Source: the real Zalo for macOS 26.11.10 code, re-extracted from `/Applications/Zalo.app` on 19 Nov 2026 and checked claim by claim. References are `module:line` in that pretty-printed copy, kept outside the repo. Nothing was run. Things the client code can't show (what the server does, the phone app) are marked as such. Companion page: "Zalo PC multi-reaction: DB and sequence diagrams (checked 19 Nov 2026)".

## 1. How a reaction reaches your other devices and other people

- **Your own echo.** The device that taps remembers the reaction's `clientId` (`waitForMsgId`) and skips the echo when it comes back on the control socket (WK05:682, 756-758, 345-349). This list lives only in memory.
- **Your other devices.** Their code applies an event from user `"0"` as your own: it sets `currentIcon`, and the unread logic skips it (WK05:400-402, 763-764). The client code can't show whether the server actually delivers your tap to your other PCs and your phone. The code is written for it, but that part is unverified.
- **Other members.** Every received event becomes `{[uidFrom]:{[rType]:1}}`, and the client adds them up (WK05:387-399, ofhN:1091-1112). "Who reacted" and the totals are computed locally (vhlx:138-145). There is no evidence that the server ever sends a total.
- **Offline devices.** Reactions come on the **control** queue: cmd 612 push and 610/611 pull, as `reacts` (1:1) and `reactGroups`. That queue has its own `lastActionId`, separate from the chat message queue. On reconnect the device pulls what it missed (8RMw:46-52, 76-99, 133-137, 160-185). An older path also carries `chat.reaction` inside the chat stream (dThN:6698-6730, WK05:563-582).
- **New device or lost DB.** The REACTION API has only 7 entries:

  | Entry | Codes |
  |---|---|
  | send | 12410 / 12411 |
  | delivered | 12423 / 12424 |
  | seen | 12448 / 12449 |
  | `gLastSn` | 12450 |

  None returns reactions (675T:1040-1046), so old messages show none.
- **Phone.** Unknown from this code.

### Worked example: one heart in a 50-person group

Setup: group G has 50 members. Message M was sent by B. A has a phone and a PC.

1. A taps heart 3 times on the PC. The screen shows +3 at once. The 3 taps go into one send batch as **3 separate items** (WK05:710-725).
2. The server sends the events to the other members. The client code can't show the fan-out, but each tap arrives as one event, so it is at least one event per tap per device: about 50 × 2–3 devices.
3. Each device adds +1 three times, so heart = 3. A's PC skips its own echo.
4. C reacts at the same moment. It's another +1, and adding doesn't care about order, so everyone ends up at heart = 4.
5. D was offline. On reconnect it pulls the control queue from its `lastActionId` and gets all 4 events, so heart = 4.
6. If one of A's events reaches D again after its duplicate-filter entry was dropped, D shows heart = 5 forever.

```mermaid
sequenceDiagram
  participant A2 as A's PC
  participant A1 as A's phone
  participant S as Zalo server
  participant B as B's devices
  participant X as Other members' devices
  participant D as D (offline)

  A2->>A2: tap ♥ ×3 → draw +3 now (memory only)
  A2->>S: after 300 ms: POST reaction {react_list: 3 items}
  S->>A2: echo → skipped (waitForMsgId)
  S->>A1: 612 push (server side unverified) → "0".♥ += 1 each
  S->>B: 612 push → A.♥ += 1 each
  S->>X: 612 push
  S->>D: kept in D's control queue
  D->>S: reconnect, pull 610/611 from the control lastActionId
  S-->>D: missed events → add them up
```

## 2. Race conditions: what Zalo does

| Race | What Zalo does | Fixed? | Code |
|---|---|---|---|
| Many people react at the same moment | Each event is "+1 for (uid, icon)". Adding gives the same result in any order, so the client locks nothing | ✅ by design | WK05:387-399, ofhN:1091-1112 |
| Your tap and an incoming event change the same row | One JS thread. A change to a cached row is synchronous. A row not in the cache goes through a FIFO `requestQueue` (read → merge → mark changed). Incoming batches are not awaited, so two batches can interleave at their DB lookups, but each row change still happens one at a time | ✅ one at a time per row | ofhN:696-711, 1050-1075; dThN:6742 |
| Your own reaction from another device arrives late | `currentIcon` is set without a time check, so an older pick can overwrite a newer one | ❌ can go backwards | ofhN:1115 |
| Add and removal for one user in the same incoming batch | `_pushToResultData` replaces the user's folded map with `{"-1":1}` on a removal, which drops the adds before it. Adds after it build up beside it. `updateReaction` then deletes the user's entry and applies the rest. Result = applying the events one by one in arrival order | ✅ order kept | WK05:284-294, ofhN:1099-1111 |
| Add vs removal arriving in different orders on different devices | Each device follows its own arrival order. There is no version per user to settle it | ❌ devices can disagree if the order differs (inferred) | — |
| Reaction arrives before its message | Parked in `waitForMessage`. It is re-checked 3× every 10 s, but **only once**, after the first message sync. It is **not** dropped after that: it stays in memory and is applied if the message arrives later. It is lost only on restart | ⚠️ partly | WK05:63-75, 143-213, 272-274 |
| Same event delivered twice | Duplicate filter `rcdk`, key `cliMsgId_idTo_uidFrom`, kept in localStorage. A lookup never checks age. Entries older than 5 min are removed only when the store is saved, 2 s after a new event. The oldest is evicted at 1000 entries | ⚠️ protects only while the entry is still kept | 4SuC:17-56 |
| Your own echo arrives after a restart | `waitForMsgId` is memory only, so after a restart the echo is added again as `"0"`, on top of the tap already in the snapshot | ❌ counted twice on your own device | WK05:32-33, 756-761 |
| Flush to SQLite while new changes arrive | Rows are marked "saved" after the await, so a change made during the write is marked saved without reaching SQLite. Rows with reactions are pushed twice. `_commitingData` is thrown away, but the effect is small because reads check the memory cache first | ❌ bugs | ofhN:617-640, d_7P:135-149 |
| Read position saved before the reaction is on disk | `saveCtrlData` writes `lastActionId` to localStorage **before** the reactions are processed. A crash before the ~60 s snapshot loses them, and the server won't resend them | ❌ | dThN:8352, 1iR4:411-436, dThN:6736-6742 |

## 3. Why Zalo doesn't save at send time

| Store | Written at tap? |
|---|---|
| In-memory cache (`ofhN`) and screen | ✅ at once (jW2l:64-79) |
| Send queue (`WK05.sendQueue`) | ✅ memory only, lost on exit |
| localStorage `react` snapshot | ⏳ 60 s after a change, or on `beforeunload` (ofhN:665-695) |
| SQLite `Reaction.reaction` | ⏳ see below |
| `live_emoji`, `Core.message.hasReact`, conversation | ❌ never on send |

When a row reaches SQLite (ofhN:491-510, 571-593, 653-664):
- The 5-minute timer starts only when a row is **newly loaded** into the cache.
- Changing a row that is already cached schedules the localStorage save only.
- So a change can wait longer than 5 minutes: until another row is loaded, the cache passes 300 rows (ofhN:502-509), or logout (`forceClearCacheAndSaveToDb`, ofhN:1042).

Why, inferred:
- **Fast taps:** 10 quick hearts would be 10 DB writes. Batching in memory makes them one write later.
- **No waiting:** the screen is instant and there are few HTTP calls, because nothing waits on disk or the server.
- **Low value:** losing a heart is cheap compared with losing a message.

A tap is lost without notice if:
- the app crashes before the snapshot;
- you quit while it is queued;
- it is the 11th in a full batch;
- the batch fails with any error except 112, timeout or no network. Those three are retried once; everything else, including -69, drops the whole batch at once.

The screen never rolls back.

## 4. What one send batch looks like

Every tap becomes one item in a `react_list` array. Taps in the **same chat** within 300 ms go out in **one** request, up to 10 items. Items are not merged: 3 hearts are 3 items. The batch is per chat, not per message.

Example: you tap heart, heart, then like on message M within 300 ms. The id values and the `rIcon` strings are made up. The field names and types come from the code (WK05:680-707, fBUP:2919-2948).

```json
POST /api/group/reaction      (12411; 1:1 chats use /api/message/reaction, 12410)
{
  "grid": "123456",
  "imei": "...",
  "react_list": [
    { "clientId": 1763531234567, "message": "{\"rMsg\":[{\"gMsgID\":\"7012345678901234567\",\"cMsgID\":1763531200000,\"msgType\":1}],\"rIcon\":\"/-heart\",\"rType\":5,\"source\":6}" },
    { "clientId": 1763531234568, "message": "{\"rMsg\":[{\"gMsgID\":\"7012345678901234567\",\"cMsgID\":1763531200000,\"msgType\":1}],\"rIcon\":\"/-heart\",\"rType\":5,\"source\":6}" },
    { "clientId": 1763531234569, "message": "{\"rMsg\":[{\"gMsgID\":\"7012345678901234567\",\"cMsgID\":1763531200000,\"msgType\":1}],\"rIcon\":\"/-strong\",\"rType\":3,\"source\":6}" }
  ]
}
```

- `message` is a JSON **string** inside each item.
- `cMsgID` is a number (`parseInt(cliMsgId)`).
- `clientId` is a number that only goes up, made from server time in milliseconds (`NMlV.next()`).
- `source` is a hard-coded default of 6. Its meaning is unknown.
- A 1:1 chat uses `toid` instead of `grid` and `imei`.
- The whole body is AES-encrypted into `params=`.
- `gMsgID` is left blank while the target message still has a local id.
- A removal is an item with `"rType": -1, "rIcon": ""`.
- One tap on a group of photos sends one item with one `rMsg` entry per photo (WK05:683-693, jW2l:46-59).

Batching rules (defaults `batch_time 300`, `batch_size 10`, `max_react_list_length 50`; NDmK:2785-2790):
- **Join the open batch:** a tap joins only the **last** batch, and only if it is the same chat, not being sent yet and under 300 ms old. Otherwise a new batch starts.
- **Batch full:** at 10 items the next tap is **dropped**, with only a log line (WK05:710-725).
- **Spacing:** batches go out 300 ms apart (WK05:596-598, 664-679).
- **Errors:** only 112 (after 1 s), timeout (after 2 s) and no network (wait for reconnect) are retried, once per **batch**. Every other error drops the whole batch at once. The reply body is ignored (WK05:583-595, 618-663).
- **After reconnecting:** neighbouring batches for the same chat that are not being sent are merged, up to 50 items. The failed batch is still marked as sending, so it is resent alone first (WK05:599-617, 640-653).
- **1:1 send lock:** in a 1:1 chat with `lockSendMsg`, the tap only shows a toast; nothing is drawn or sent (jW2l:29-42).

The batch only saves HTTP requests from your device. Each item still arrives at the other devices as one event.

## 5. Removing a reaction

Zalo has one kind of removal: **"remove all my reactions on this message."** You can't remove just one icon or lower a count.

1. **Tap remove:** the same `jW2l.send` path, with `{rType:-1, rIcon:""}` (r7Y6:163, vhlx:270). It goes into the same 300 ms batch and is never rolled back.
2. **Your device:** `updateReaction` deletes your whole entry on that message (ofhN:1100).
   - `currentIcon` is **not** cleared (ofhN:1115). The quick-react button uses `currentIcon`, so your next quick tap re-sends your last icon (vhlx:294-326).
   - The `last*` fields ignore removals (ofhN:1116-1121).
3. **Other devices:** the event arrives on the control socket (612, or the 610/611 pull). The same rule deletes your entry. When an add and a removal from you come in the same batch, tap order is kept (§2).
4. **Local DB:** the row is **not** deleted. After a removal, `reactions` becomes an empty object `{}`, which counts as true, so the flush saves the row with an empty map (`insertMulti` replace). The delete path runs only for rows where `reactions` is null, and normal updates never produce null. Empty rows stay in SQLite (ofhN:476-489, 627, 1091-1112; d_7P:206, 235).
5. **Unread:** a `-1` removes the pending "someone reacted to you" entry. It clears the unread indicator only if the `handle_unreact` config is on, and it is **off by default** (ofhN:1166-1177, NDmK:2784).

| Case | What happens | Why |
|---|---|---|
| Add on the phone, removal on the PC, at the same time | Devices that receive them in different orders end up different | Arrival order decides, and there is no version (inferred) |
| Add and removal in one incoming batch | Tap order is kept: add → remove = nothing; remove → add = the add stays | WK05:284-294, ofhN:1099-1111 |
| Removal lost (11th in a batch, a non-retried error, a crash before it is sent) | Your screen shows nothing, but everyone else still sees your heart | No rollback and no resync |
| Removal delivered again after its duplicate-filter entry was dropped | Deletes your reactions again, including ones added after the removal | The filter only holds recent keys (§2) |
| New device | Shows no reactions at all | No API that returns reactions |

## 6. Why "forward only" fits Zalo

The client code can't show the reasons, so these are inferred:
- **Scale:** about 2B messages a day. A stored count per message would multiply writes in big groups.
- **No hot row:** a stored count would lock and update one message row for every heart in a busy group. "+1" events avoid that.
- **Same model as messages:** the server holds things in per-device queues until each device pulls them. Reactions use the control queue, with its own `lastActionId`.
- **Price accepted:** a count off by one, or missing on a new device, is cheap compared with the server cost saved.

## 7. Other things the code shows

- **A `react_seen` error can drop a reaction batch:** on -69, `clearUnreadErrorHandler` calls `onSendDone()`, which removes the head of the **reaction** send queue (WK05:799).
- **The localStorage timer guard never works:** `window.addEventListener` returns undefined, so every change adds another 60 s timer and another `beforeunload` listener (ofhN:684-694).
- **Delivered acks:** `react_delivered` acks (12423/12424) are sent every 30 min for every received reaction id, own echoes included. The list is in memory only (WK05:339-344, 739-755).
- **Incoming checks:** events whose `rIcon` is too long or whose `rType` is not a number are skipped. Unknown icons are written to `live_emoji` when received (WK05:312-321, 375).
- **Off switch:** all incoming reactions are ignored when `off_message_reaction` is on (default off) (WK05:498, NDmK:2767).
- **"9k+":** made by the client once a count passes 9000 (z0WU:2240-2246).

## 8. Unknowns

- Whether the server delivers your tap to your other devices, how far it fans out, and whether it keeps any count.
- What the server reply contains (the client decodes it and throws it away).
- What `source:6` means.
- What the phone app does.
- Any runtime measurement.

## 9. Our take (opinion, kept apart from the Zalo facts)

The same no-server-counter model can be kept while closing Zalo's gaps:
- **Per-device totals with `max`:** each device sends "device D of user U: heart = N" instead of "+1". Duplicates and arrival order stop mattering, and 20 quick taps become one event instead of 20.
- **Clears that only move up:** a clear sends `clear{user, seen:{(device, icon): total}}`, listing what the clearing device had seen. Each receiver sets `floor = max(floor, seen)`. A tap from another device that wasn't seen yet has `total > floor` and survives everywhere. A repeated clear changes nothing.
- **Remove one icon** (Zalo can't): the same clear with only that icon's entries.
- **Smaller batches:** one item per `(message, icon)` with the new total, e.g. `[{msg: M, icon: heart, total: 2}, {msg: M, icon: like, total: 1}]`. The 3 taps above become 2 items, 20 hearts become 1, and nothing is dropped when a batch is full.
- **Save before moving the read position:** the local save and the read position move in one transaction, then the server is acked. My own unsent total is saved once per 600 ms window. This also prevents Zalo's double-counted own echo after a restart.

Local table sketch: `react_slots(conv_id, msg_id, user_id, device_id, react_key, total, floor, sent_total)`, shown count = `SUM(max(total − floor, 0))`. This is not decided yet; a proposal page is still to be written.
