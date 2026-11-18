# Zalo PC: every queue in the code and what each one guarantees (checked 17 Nov 2026)

Notion: https://app.notion.com/p/41bc53c1d44c8155a20cc9feb719cce1

> Checked on 17 Nov 2026 against Zalo for macOS 26.11.10 by reading the shipped app code (`app.asar`, split into 5182 webpack modules). Nothing was run, no traffic was captured, no database, message or key was opened. Every default below is the **shipped** value; the server can override most of them at login, and the live values were not seen. Tags: **[observed]** read in code, **[inferred]** our reading, **[unresolved]** not settled. Repo copy: `research_notes/2026-11-17-zalo-queues.md`.

## Short version

- **Zalo has no single message queue.** It has about 40 small queues, almost all hand-written arrays with a "running" flag, held in memory and lost on reload. Only a handful are saved: the send in-flight list `sm_tl`, the receive cursors, the verify queue, the "modified messages" queue `muq`, the missing-range table, and a few cloud/backup checkpoints.
- **Sending:** with shipped defaults a plain message goes through **no shared send queue**. It is one direct HTTP POST. The per-domain queue (13 at once, retries, 30 min window) only runs if the server turns on `retryConfig.setting_feature` (shipped 0). The only automatic retry is one retry after 30 s on error 112. What makes sends survive a crash is the **`sm_tl` in-flight list** in localStorage: at startup it resends with the same client id.
- **Receiving:** the server keeps **one queue per stream** (`510_0` 1-1, `511_0` group, `603_0` control, E2EE 513-519 …). The client keeps a **cursor** per queue (`lastId` + up to 10 `preIds`) in localStorage. There is **no per-message ack**: the cursor is saved **after** the DB insert (or after giving up on it), and the next pull carries it. That is the ack.
- **Delivered receipts go out before the row is saved.** If the insert then fails 3 times, the batch is dropped and the cursor still moves: the message is lost silently.
- **Overflow:** when the server says a queue was evicted (`evict == 1`), the client writes a `missing_message_range` row (reason `overflow_queue`) **only if it is seen on the first page of the login offline pull**. It is filled later from the **phone**, through an in-memory priority queue that runs 4 ranges at a time.
- **Database:** every SQLite statement ends in one utility process with **one connection per DB file** (`Message/<convId>.db`, `Index.db`, `MsgInfo.db` …). Statements on one file run one at a time, in arrival order. Reads wait behind writes (no reader connections). **But calls are not kept in order on the way there**: the renderer awaits a per-row conversion before posting, so two calls nobody awaited can arrive swapped.
- **Bugs found by reading:** a reaction batcher that drops above 10 per 300 ms, a Group write-behind that can stall for the session, a shared 500 ms localStorage flush that can drop a `muq` write, dedupe checks comparing the wrong id. Listed in "Bugs".

## The map: how the queues connect

```mermaid
flowchart TB
  subgraph SEND["Send (renderer)"]
    S1["Em8I: build msg, draw bubble"] --> S2["FQUQ sm_tl in-flight list (localStorage)"]
    S1 --> S3["ne chain: wait link preview"]
    S3 --> S4{"1-1 E2EE and no session yet?"}
    S4 -- yes --> S5["GpwQ _messagePendingQueue (5 s) / _sendingMsgQueue (network)"]
    S4 -- no --> S6
    S5 --> S6["dThN.sendMsgObject"]
    S6 --> S7{"setting_feature on?"}
    S7 -- "no (shipped)" --> S8["one HTTP POST"]
    S7 -- yes --> S9["3AlX per-domain queue (13 at once)"]
    S9 --> S8
  end
  subgraph RECV["Receive"]
    R0["Server queues 510_0, 511_0, 603_0 ... (cursor = ack)"] --> R1["BuY5 offline drain at login / socket push"]
    R1 --> R2["1iR4 cursor store (batch id)"]
    R1 --> R3["utBP verify queue (localStorage)"]
    R1 --> R4["dThN ingest pump, 100 ms"]
    R4 --> R5["XS0u __queueAddMessages, 10 ms"]
    R4 --> R6["wYG4 delivered receipts, 150 ms"]
    R5 --> R7["cursor saved after insert"]
    R1 -- "evict on first page" --> R8["missing_message_range (overflow_queue)"]
    R8 --> R9["gJ9g sync priority queue, 4 at once, from phone"]
  end
  subgraph DB["Storage"]
    D1["hRcX/DwEK dispatch (FIFO out, not serial)"] --> D2["drXQ adapter: await toDB per row"]
    D2 --> D3["MessagePort (FIFO per port)"]
    D3 --> D4["utility process: pause queue, lock, generic-pool max 1 per DB file"]
  end
  S1 -. temp row .-> D1
  R5 -. insertMulti .-> D1
  R9 -. insertMulti replace:false .-> D1
```

## Part 1. Send

### 1.1 Per-domain HTTP send queue (`3AlX`)

**Off by default.** Only used when the server turns on `retryConfig.setting_feature` (shipped `0`). With it off, `fBUP` sends one direct request and does not retry, and **none of the bullets below apply**. They describe what happens only if the server switches the queue on; whether it does is not visible in the code.

**When the server can switch it on** (added 18 Nov 2026): every time the app fetches its settings from `<authDomain>/getserverinfo` (`MjbT`). That happens at app start (`init()`), then **every hour** after a success (`_setTimerRequest(ONE_HOUR)`), with backoff after a failure, and early on `forceRequest()`. If the reply has `setttings.features.retry_config`, each field is checked (`setting_feature` must be 0 or 1, times ≥ 1 s, retries 0-100) and replaces the shipped value in memory. `fBUP` reads `setting_feature` on every send, so the next message after a refresh uses the queue, or stops using it, with no restart. Whether the last value is cached for the next start is not checked.

- **Holds:** `{config (axios, id = clientId), retryConfig {count, timeout 1|2, timestamp, lowPriority}, resolve, reject}`. In memory only.
- **Lists:** `_queue` (normal), `_lowPriorityQueue` (retries and resends), `_running`, `_waitingToRun` (backoff), `_pendingNetworkCheck`.
- **One queue per server domain** (the hostname of the request URL, so the 1-1 and group send APIs get separate queues), made the first time something is sent there. It is created with a limit of 12, but the start loop checks `running <= 12` instead of `< 12`, so up to **13** requests run at once per domain (an off-by-one).
- **Order:** FIFO in each list; normal always before low priority. A retry re-joins as low priority, **behind newer messages**: this is where order breaks.
- **Timers:** low-priority starts are spaced `300 ms × (running − 1)` plus `requestIdleCallback`. Retry window 30 min (`time_retry_default`) or 24 h for old messages (`time_retry_long`), timed from first enqueue. Timeout retry waits 30 s × attempt + 100-1000 ms random.
- **No network:** while the state is CHECKING, items park in `_pendingNetworkCheck` (popped LIFO when the state settles; rejected after 50 s). On DISCONNECT they re-join as low priority.
- **Cancel:** when your own message comes back on the socket first, `XS0u` cancels the entry by client id (`MsgArrivedBeforeAPIResponse`).
- **Limits:** no size limit. Retries `max_retry_count: 2` (99 for network errors if `enable_add_missing_retry`). The `retried` map is never cleared.

<details>
<summary>Evidence</summary>

- `3AlX` pretty L269: `for (; this._running.length <= this.maxConcurrent;) {`; L379: `new u(12, …)`
- `fBUP` L263: `n && r.default.retryConfig && r.default.retryConfig.setting_feature`; L608: `n.id = r` (clientId)
- `NDmK` L2439-2455: `setting_feature: 0, time_retry_default: 18e5, time_retry_long: 864e5, max_retry_count: 2`
- Retry delays `hKna` L46-54; overrides from login settings in `MjbT`
</details>

### 1.2 Per-message chain (`Em8I` `ne`)

**Not a queue.** Each message gets its own `ne = Promise.resolve(n)`; sending waits for link-preview parsing or a thumbnail upload, capped by `max_delay_send_message`, then calls the sender. Nothing orders one message against another.

<details>
<summary>Evidence</summary>

- `Em8I` L7181: `let ne = Promise.resolve(n);` L7341: `ne.then((e) => O(e).then(C).catch(w))`
</details>

### 1.3 In-flight list and restart resend (`FQUQ`, localStorage `sm_tl`)

**The only send queue that survives a crash.** [observed]

- **Holds:** `{toUid, cliMsgId, sendDttm}` keyed by client id, **no message body**. The body lives only in the SQLite temp row; this list only says which client ids to look for there.
- **Where:** plain browser `window.localStorage`, key `<userPrefix>_sm_tl`, one JSON array. The class is called "SecureLocalStorage" but this call writes plain `globalThis.localStorage`; the only change is the per-user prefix.
- **When written:** every add or remove restarts a 400 ms timer; when it fires, and only if the set of ids changed, the whole list is written in one `setItem`. A crash in the first 400 ms after pressing send loses the marker.
- **Add:** right after the local bubble is drawn. **Remove:** on success (when the server row replaces the local one) and on failure.
- **Limit:** `limit_sending_msg` 1000; above that the oldest are dropped silently.
- **At startup** (2 s after the chat view mounts, `_retryOldMessages`): keep entries younger than 24 h (`limit_sending_time`); look each up by client id in the DB; if a finished row exists, delete the leftover local row and skip; otherwise **resend with the same client id**, low priority.
- **The startup check** (`doubleCheckDBMsg`) reads at most 2 rows from `Message/<toUid>.db` by `cliMsgIdIndex`:
  - **No row at all** → dropped from the list, **not resent** (there is no body to resend from).
  - **Only the local row** (status `10`, which we read as "local/sending" [inferred]) → resent with the same client id.
  - **A sent row from me already exists** → the leftover local row and its media are deleted, not resent.
- **Gap:** a message whose temp save failed, or whose chat file was lost (see 3.1b), is not covered.
- A first-run flag `sm_v` chooses between reading this list and rebuilding it from the DB (one-time migration).

<details>
<summary>Evidence</summary>

- `FQUQ` L13-25 (map), L43-57 (debounced save), L51: `this.sendingMap.size - r.default.retryConfig.limit_sending_msg`
- `Em8I` L6395 `onSendMessage`; L1225 `_retryOldMessages`; L1342-1377 resend with `lowPriority=true`
- `iKSP` calls `_retryOldMessages` 2 s after mount
</details>

### 1.4 Retry paths that are not queues (`dThN.sendMsgObject`, retry controllers)

- **Error 112:** one retry after 30 s, low priority, for text/photo/sticker/link, when `retry_err_unknown_exception` (shipped true). [observed]
- **Error 804:** chat locked, rejected.
- **`RetrySocketController`** (DI, in `3OF5`): `waitingSocketOpenQueue` of closures for E2EE sends that failed with socket closed / no network. Flushed when the socket is open **and** offline sync is done, staggered 100-1000 ms. **Off by default** (`enable_add_missing_retry: 0`).
- **`ConnectionPendingController`:** `waitingNetworkQueue` / `waitingCheckStatusQueue`, up to 60 s. Only caller found: checking a media URL before forwarding a photo.

<details>
<summary>Evidence</summary>

- `dThN` L5600-5606 retry config, L5617-5633 error 112, L5642-5662 E2EE path
- `3OF5` L71840-71995 `RetrySocketController`, L71983: `void this.waitingSocketOpenQueue.push(t)`; L72006-72063 `ConnectionPendingController`
</details>

### 1.5 E2EE send gates (`GpwQ` send-message manager)

**Not on the normal path.** For each 1-1 E2EE message, `GpwQ` first runs `checkSessionThenInit(uid)`, then looks for the session in memory (`_sessionUserMap`) or storage (`_getSession`). **If a session is found (the usual case) the message is sent at once, with no queue.** The two queues below only fill for the first message to a new contact or device, or when the network fails during session setup. If no session is found and no setup is running, the send fails at once. Group E2EE skips all of this. All in memory.

- **`_messagePendingQueue`:** userId → `[{msgId, callback}]`. Messages wait while the Signal session for that peer is being set up; released FIFO when it is done. **Each waits at most 5 s**, then fails "Wait for bundle key too long".
- **`_sendingMsgQueue`:** `{msgId, callback, userId, resolve, reject}`. Filled when session setup times out or the network is down. Drained on any network change that is not DISCONNECT, **all at once** (not awaited one by one). No timeout, no limit.
- **On other failures:** downgrade or send unencrypted (`allow_downgrade`, `allow_unencrypted_msg`, both true), or retry setup up to `max_retry_reinit` 3.
- **`E2eeMessageResender`:** when a peer device asks for a resend; a map keyed by client id (dedupe), run one at a time through a serial task queue.

<details>
<summary>Evidence</summary>

- `GpwQ` L2307-2317 (5 s timeout), L2331-2370 `_executeQueue`, L2384-2404 push, L2399: `this._sendingMsgQueue.push({`, L2467 group path, L1117-1150 resender
</details>

### 1.6 File upload chain (`UYGI` → `paGL` → `ie40`)

- **`UYGI._callSendQueues`:** holding list of upload jobs. Admits a job only if bytes in flight + the new file ≤ max(20 MB, 100 MB); otherwise it goes back to the front. Small files (< 100 MB) first; FIFO by default (`upload_fifo: true`).
- **`paGL` base:** priority order (SEND_FILE 10, CHUNK_BIG_FILE 20 …), ties by size, session, chunk. **1 slot**, 120 s per task, 16 ms between tasks. Each retry lowers the priority by 1. Drops to 2 slots on errors and doubles back after successes.
- **`ie40` chunk sender:** **12 slots**. Retries jump ahead (priority 25 vs 10). Server error 112 or abort: retry after 10 s while an error budget lasts (≤ 70: +5 per error, −2 per success). Timeout and no-network retries depend on flags that are **not in the shipped defaults** (so off).
- **`R+Bz uploadQueue`:** only a progress list for the UI.

<details>
<summary>Evidence</summary>

- `UYGI` L311-375, L70-90 priorities, L126 `new O.d(12)`; `paGL` L47-62, L84-88, L1162 `new ie(1)`; `ie40` L44-51, L175 `c.default.enable_retry_no_network`, L262-383
</details>

### 1.7 Reaction send batcher (`WK05.sendQueue`)

- **Holds:** `{toUid, isGroup, messages: [{message, clientId}], sending, retryCount, createTime}`.
- **Batching:** a new reaction joins the last batch if same chat and the batch is < 300 ms old (`batch_time`). **If that batch already has 10 (`batch_size`), the reaction is dropped** ("[reaction] drop reaction").
- **Sending:** one batch at a time, FIFO, 300 ms apart. 112 → retry after 1 s; timeout → 2 s; no network → wait for CONNECTED, then merge neighbouring batches up to 50. At most 1 retry; anything else is dropped. Memory only, no client-id dedupe.

<details>
<summary>Evidence</summary>

- `WK05` L583-736, L710-724 drop, L616-665 errors
</details>

### 1.8 Persistent retry for sync deletes (`dThN` "zretry")

Not message send, but the only send-side queue besides `sm_tl` that is saved: used by `syncDeleteConversation` / `syncDeleteMessage`. localStorage `z_retry_<cmdId>_<idReq>`, replayed 5 s after login if < 24 h old; 6 retries, Fibonacci backoff; no-network items drain 12 at a time.

<details>
<summary>Evidence</summary>

- `dThN` L240-470, callers L13109, L13236
</details>

### 1.9 Send pipeline, in order (shipped defaults)

1. `Em8I` builds the message, draws the bubble, adds it to `sm_tl` (saved after 400 ms).
2. Temp row INSERT starts (`XS0u.addLocalMessage`, not awaited) — see Part 3.
3. `ne` chain waits for the link preview.
4. 1-1 E2EE only: `GpwQ` gates (≤ 5 s, or until the network changes).
5. Files: upload chain first (exact hand-off to the send is [unresolved]).
6. `dThN.sendMsgObject` → `fBUP` → **one HTTP POST** (or `3AlX` if the server enabled it).
7. Error: 112 → one retry in 30 s; otherwise failed row + Retry in the UI.
8. Success, or your own message arrives on the socket first: the local row is replaced, `sm_tl` entry removed.
9. After a crash: `sm_tl` → DB check by client id → resend with the same client id.

## Part 2. Receive and the server's queues

### 2.1 Server queues as the client sees them, and the cursor (`1iR4`)

- **One server queue per stream.** On the socket a queue is named `cmd_subCmd`; on long-polling (LP) it has a number; `queue_actionid_map` maps them so both share one cursor. [observed]
  - Chat: `510_0`/`510_1` (1-1 old/new), `511_0`/`511_1` (group), `7xx` variants.
  - E2EE: `513/713/515/715` (1-1), `514` (group), `516/517` (sessions), `518/519` (delivery acks, no ids).
  - Control: `603_0` (control), `610_0`/`611_0` (reactions).
- **Client cursor per queue:** `{lastId, preIds (last ≤ 10 ids)}`, four stores (LP chat, socket chat, LP control, socket control), saved in localStorage (`sock_msg`, `sock_ctrl`, `acv2` …). Survives restart.
- **Each response** carries `queueStatus {q: {lastId, ids[], evict}}`. Every batch gets a batch id; a snapshot of the cursor goes into an LRU of 1000.
- **Commit:** the cursor for a batch is saved only when (a) every conversation in the batch has finished its DB write (or given up), and (b) it is the **lowest batch still pending** (`enableWaitSaveId`, on for chat, off for control). If the lowest gets stuck, a reset forces a save when the gap passes `reset_max_diff` 1000.
- **The ack is implicit** [inferred]: the next `GET_OFFLINE` / poll carries the saved `lastId` + `preIds`; the server sends what comes after it and uses `preIds` to spot holes. There is no per-item delete for 510/511/603.
- **Loop guards:** same poll params 3 times → stop sending `preIds` for 20 polls; same response 3 times → `__avoidLoop`. The server can force a cursor (`resetLastActionId`).

<details>
<summary>Evidence</summary>

- `1iR4` L382-394 save only the lowest id, L722-724: `n && 1 == n.evict && (a.control.onOverflowQueue(r), this.__triggerOverflow(o))`
- Keys in `ZcVI`; LRU in `NzUN` (`new h.a(1e3)`); config `polling_conf {retry_set_message: 3, reset_max_diff: 1000}` (`NDmK` L3153)
</details>

### 2.2 Offline drain at login (`BuY5`, used by `fdn9` chat and `8RMw` control)

- After the socket authenticates, the client pulls **every** queue in `qCmds` / `ctrl_qCmds` **in parallel**; pages inside one queue are sequential. For queues with ids, the next page is requested before the current one is processed.
- **Online pushes are held** in `pendingOnlineEvts` (per queue) while that queue is still draining, then replayed. Online E2EE events wait in `fdn9.pendingOnlineE2eeEvents`, except `RECEIVE_ONEONE`.
- **Timeout:** 480 s (`offline_timeout`) → error 5014/5017 → the socket reconnects.
- **Backup ("BU") queue swap:** the login reply may map a queue to a backup one (`bk_cmds`). If the client has no cursor on the primary but has one on the backup, it pulls the backup instead. What `bk_cmds` holds is [unresolved].
- **LP ↔ socket swap** keeps the shared cursor; batch ids still pending are dropped, so their data is pulled again [inferred].

<details>
<summary>Evidence</summary>

- `BuY5` L186-190 hold, L245-248 `getLastActionIdsForSocket`, L131-136 BU swap, L276-280 page order
- `NDmK` L236-241: `decouple_queue_chat: true, offline_timeout: 48e4, none_ids_queue: ["518","519"]`
- `UkBb` L231 swap to LP
</details>

### 2.3 E2EE offline queues (`JKtD`, `fdn9`, `oQzU`)

- **518/519 (delivery acks):** acked explicitly with `DELETE_QUEUE_ACK` (557/558), in chunks of 5, **before** the page is processed. If processing then fails, the server copy is already gone. [observed]
- **516/517 (sessions):** acked explicitly with `DONE_PROCESS_SESSION` (545) after processing.
- **`E2eeQueueOfflineController`:** holds sessions and acks until every E2EE queue is fully pulled and Signal is ready; sessions replay before acks.
- **Offline 1-1 decrypt batching:** pages decrypted one at a time, merged per sender address (≤ 50); pauses when an address passes 3000 ciphers until its session is saved. Optional split into portions (off) rewrites the cursor per portion.

<details>
<summary>Evidence</summary>

- `fdn9` L1288-1295: `ackOfflineQueue(i, { delivereds: a.splice(0, o.i.MAX_CHUNK_WS) })` … `await Promise.all(r)`
- `JKtD` L930-933, L995, L1294-1315, L331-332, L1464
</details>

### 2.4 "Has message" fetch queue (`fdn9._getMsgQueue`)

The server can push a light `HAS_MSG` (533) with `{queueId, ids: [{actionId, msgId}]}`. The client fetches bodies with `GET_MSG` (570): coalesced per queue after 10 ms, ≤ 20 ids per request, retried every 3 s up to 4 sends, then given up silently. Memory only.

<details>
<summary>Evidence</summary>

- `fdn9` L1501-1503 chunking by `max_msg_get || 20`, L1543 `return e <= 3 ? 3e3 : null;`
</details>

### 2.5 Message verifier (`utBP.MsgVerifier`)

- **Purpose:** check afterwards that no action id was skipped. Per socket queue, a sorted list of `{actionId, offlineMsg}`.
- **Fires** when the list reaches 22 ids, or every 30 s; ≤ 20 ids per `VERIFY_MSG` (532); one verify per queue at a time; starts only after the offline drain.
- **Gap:** the server pushes `PUSH_MISS_MSG` (534) into the normal path; if nothing comes in 30 s, verify again.
- **Saved** to localStorage (last 200 per queue), so it survives restart. Independent of the cursor.
- **Risk:** a failed send is only logged and can leave the queue marked "verifying" [inferred].

<details>
<summary>Evidence</summary>

- `utBP` L263-264: `this._queues[e].length >= i.default.socket.max_msg_verify + 2 ? … this._doVerify(e, a, n)`; L214-216 save last 200
- `NDmK` L336-351
</details>

### 2.6 Ingest pump (`dThN.poll`)

One line for all chat and control batches, from socket or LP. Takes one item, **merges all following items of the same type** (and merges their batch ids), hands them on, and moves to the next **100 ms later without waiting for the DB**. No limit. On logout it is emptied; items still in it have unsaved cursors, so they are pulled again [inferred].

<details>
<summary>Evidence</summary>

- `dThN` L6848-6860: `setTimeout(() => { … m(); }, 100)`; L6772-6776 `mergeChatBatch`
</details>

### 2.7 Save queue (`XS0u.__queueAddMessages`)

- **One global line** (not per chat): `{conversationId, msgData, dataId, resolve, reject}`, one batch at a time, **10 ms** after the previous one finishes.
- **The insert is not awaited** by the queue: `_addMessages` resolves after the conversation and unread updates; `Core.Message.insertMulti({replace: true})` runs on its own.
- **Insert retry:** up to 3 attempts, 1 s apart. **After the last failure the batch is dropped and the cursor is still saved** (`_successWriteData`). [observed]
- Group events use a per-chat lock (`3EqI`, key `addGroupEventMessages_<convId>`).

<details>
<summary>Evidence</summary>

- `XS0u` L3066-3098 wake loop; L3519-3560 insert not awaited; L3963-3978: `u < c ? setTimeout(() => { d(u + 1); }, 1e3) : (… "setMessage discard list msg" …, this._successWriteData(a), s(e))`; L3938-3940 cursor after success
</details>

### 2.8 Delivered receipts (`wYG4`)

Queued in the same step as the save, so **the receipt goes out before the row is written**. FIFO, one request in flight, 150 ms apart, ≤ 50 per request. A failure is logged and **not retried**. Memory only. (`ack_seen {queue_enable: true, queue_delay: 150, from_me: true}`.)

<details>
<summary>Evidence</summary>

- `wYG4` L108-110 chunks of 50; `dThN` L7672-7674 and L7761-7773 save and receipt queued together; `NDmK` L2864-2870
</details>

### 2.9 Incoming status hold (`RZHG._pendingAckFromQueue`)

Other people's delivered/seen marks on your messages are held until the offline pull is done, then merged and written to `MsgInfo.ConvMsgStatus` (whole object per chat, not awaited). On overflow, chats whose last check is older than the overflow time are re-fetched (575/576). On the socket this "overflow" re-check runs on **every** done-offline, evicted or not [observed; intended or not is unresolved].

<details>
<summary>Evidence</summary>

- `RZHG` L200-206: `.subcribe(M.b.ON_DONE_OFFLINE, … this.onDoneOffline(), this.onQueueOverFlow())`; L384-386 hold
</details>

### 2.10 Overflow: what really happens when a server queue is evicted

There are three paths; only one writes a missing range.

| Path | When | What it does |
| --- | --- | --- |
| **Login check** (`BuY5.checkQueueOverflow` → `DONE_CHECK_OVERFLOW` → `3OF5.onDoneCheckOverflow`) | `evict == 1` on the **first page** of a queue during the login offline pull | Writes `missing_message_range {convId: all_conversations, fromTs: last online of previous session, toTs: now, reason: overflow_queue}` → later filled from the phone (Part 4.1) |
| **Broadcast** (`1iR4.__triggerOverflow` → `CHECK_OVERFLOW_QUEUE_BY_FLAG`) | `evict == 1` on any response, for queues in `evict_broadcast_queues` | Sets localStorage `last_dttm_overflow_queue` (cloud queues); sync machine event `HAVE_MISSING_MESSAGE_EVENTS`; "sync from phone" **suggestion** for queues in `msg_sync.overflow_queue` |
| **`QUEUE_OVERFLOW` event** (`fdn9`) | `evict == 1` | Emitted, **but nothing listens to it** |

- Control queues: a burst heuristic (≥ 700 control events in 120 s) counts as overflow even without `evict`, and triggers a friends re-pull.
- Cloud "over-queue" load when opening a chat is off by default (`cloud.enable: false`).

<details>
<summary>Evidence</summary>

- `BuY5` L294-297: `i = 1 == n.data.queueStatus[a].evict; … this.overflowTracker[a] = i`
- `3OF5` L149286-149293: `reason: lde.b.OVERFLOW_QUEUE`
- `1iR4` L641-651 broadcast; `hLuk` L23-35; `3OF5` L43370-43391 suggestion
- `QUEUE_OVERFLOW` appears only in `fdn9` (emit) and `Qtro` (enum) across all 5182 modules
- `7ND0` L51-52 control heuristic
</details>

### 2.11 Receive pipeline, in order

1. Login: queue list + backup map; verifier lists reloaded from localStorage.
2. Offline drain per queue, in parallel; online pushes held; first page checked for evict → missing range.
3. Each page or push: cursor batch id allocated; verifier list; `ON_DONE_OFFLINE` on the last page.
4. Ingest pump (100 ms), then per chat: **save queue and delivered receipt at the same time**.
5. Row written → cursor saved once the whole batch is done and it is the lowest pending → the next pull acks it.
6. Every 30 s or 22 ids: verify; gaps come back as missed-message pushes.

## Part 3. Storage

### 3.1 SQLite utility process: one writer per file

- **Pool per DB file** (key = full file name + pool type). Default pools: **1 connection** (`writeQueueSize = 1`), **no readers** (`readQueueSize = 0`), so reads use the writer connection too.
- **Waiting list:** `generic-pool` `_waitingClientsQueue`, FIFO, unbounded (`maxWaitingClients: null`, no acquire timeout). One statement (or one whole transaction) holds the slot.
- **Who has their own writer:** each `Core/Message/<convId>.db`; `Core/Index.db` (all non-partitioned Core tables: conversation, friend, group …); `MsgInfo.db`, `Reaction.db`, `Media.db`, `Res.db`, `Sync.db`, `E2ee.db`; shared `Storage.db`, `Qos.db`, `SecureLocalstorage.db`.
- **Retries inside the slot:** `SQLITE_BUSY` once after 5 s; corruption repair then up to 2 retries.
- **Gates before the pool:** a pause queue while a backup runs (`pendingIfNeeded`), a per-pool lock during schema migration or corruption repair, and an exclusive state while the file is swapped for its encrypted copy.
- **Idle sleeper:** above 45 open connections, closes those idle for 15 s; reopened before the next statement.
- **Message insert and conversation update are on different files**, so they are never atomic; a transaction across files is refused ("Mixed table/partition statements are not supported").

<details>
<summary>Evidence</summary>

- `main-dist/utility-process-sqlite.js`: `this.writeQueueSize=1,this.readQueueSize=null!=i?i:0`; `createWritePool … max:this.writeQueueSize`; `this.run=this.queueWrap(s.wrap(this.rawRun.bind(this)))`; `setTimeout((()=>{s.execute({isRetry:!0})}),5e3)`
- `getPool` keyed by `${fullname}${poolType}`; `maxReaderConnection: 0` for default pools
</details>

### 3.1a Who runs that queue: the library or Zalo's code (added 18 Nov 2026)

Both. The waiting list itself comes from the open-source npm library `generic-pool`, bundled into Zalo. Zalo does not manage the list: it sets the pool to one connection and wraps every statement in `pool.use()`; the library makes each request wait until that connection is free. Zalo adds gates before the pool and retries inside it.

| Part | Owner | What it does |
| --- | --- | --- |
| Waiting list `_waitingClientsQueue`, handing the connection to the next request | **`generic-pool` library** | `acquire()`: if the connection is busy, wait in the list; `release()`: the next one in line gets it |
| `max: 1`, `priorityRange: 1` (one FIFO list), no size limit, no timeout | **Zalo config** | `createWritePool … max: this.writeQueueSize`, `writeQueueSize = 1` |
| `queueWrap` → `use()` around every `run`, `all`, `get`, `serialize` | **Zalo code** | Every statement takes the connection, runs, gives it back |
| Backup pause, migration / corruption lock, encryption swap | **Zalo code** | Waits before joining the pool's list |
| `SQLITE_BUSY` retry after 5 s; corruption repair + 2 retries | **Zalo code** | Runs while still holding the connection |
| Running the SQL | **SQLite (node-sqlite3)** | Executes on the one connection |

```js
// Zalo: every statement goes through this
this.run = this.queueWrap(s.wrap(this.rawRun.bind(this)));
// Zalo: use() → after its own gates, hands the job to the pool
return this.locker.getLockPromise().then(() => writerQueue.use(job));
// generic-pool (library): use = acquire → run job → release
// acquire() parks the request in _waitingClientsQueue while the 1 connection is busy
```

- **Not "1 writer + many readers".** Reads use the same single connection (`readQueueSize = 0`), so every statement for a file, read or write, waits in one line. The files run in WAL mode (the corruption handler deletes `-wal` / `-shm` side files), which would allow readers on other connections, but the default pool never opens one. Only the **backup pool** opens its own connection to the same file; a collision there gives `SQLITE_BUSY`, retried once after 5 s.
- **Many producers, one line:** the renderer, shared worker, sync workers and search worker each post on their own port; for one file they all end in the same single-connection list and interleave by arrival.
- **Trade-off:** no lock fights and no write/write conflicts, but a slow read blocks the writes behind it, and one hung statement stalls that whole chat file.

<details>
<summary>Evidence</summary>

- `main-dist/utility-process-sqlite.js`: `queueWrap(e,t=ge){return async(...n)=>{… return this.use(null==i?void 0:i.mode,(t=>e(t,...n)),t(...n))}}`; `createWritePool(){… Object(ue.createPool)({create…, destroy…},{min:0,max:this.writeQueueSize,autostart:!0})}`
- Bundled `generic-pool`: `this._waitingClientsQueue=new n(this._config.priorityRange)`; exports `{Pool, Deque, PriorityQueue, DefaultEvictor, createPool}`
- `use()`: `this.locker.getLockPromise().then((()=>r.use(i(o))))`; BUSY: `setTimeout((()=>{s.execute({isRetry:!0})}),5e3)`
</details>

### 3.1b The send's own SQLite writes, and what happens if the chat file is lost (added 18 Nov 2026)

**No app-level queue in front of SQLite.** A normal send writes straight to the chat's file; the only ordering is the per-file line above.

- **Temp row** (`XS0u.addLocalMessage`, started at send time, not awaited): `await getConvById`, give a local id, check `abortSignal` (skip if the server already answered), then `runTransactionV2([Core.Message], delete(oldId) on resend + insert(msg))`, status local, partition `toUid`.
- **On the server's success answer** (`bdot.updateMessageSendSuccess`):
  1. Take the message from the in-memory cache `ee[msgId]` (`cacheMessageLocalSend`).
  2. `onSendMessageSettled`: remove the id from `sm_tl`.
  3. `deleteMessageByMsgId(localId)`: delete the temp row; nothing breaks if it is gone. (`_sentMessage` also deletes it in parallel; a second delete is harmless.)
  4. If the cached copy exists, the server returned a `msgId`, the message was not deleted by the user and is not a local duplicate: `addMessage(copy)` with the server `msgId` and `MSG_SENT` (photo/file/GIF/video merge the server URLs first; E2EE also updates the preview and media).
- **The sent row is built from memory, not read from SQLite**, and the DELETE and INSERT are separate calls (not one transaction). They touch different rows (local id vs server id), so their order does not matter. The insert is not awaited by the send and has no retry.

| Situation | Result |
| --- | --- |
| Normal | Temp row deleted, sent row inserted |
| Chat file wiped while the message was in flight, app still running | Delete finds nothing; **sent row inserted into the new file from memory** |
| App crashed before the answer, server accepted it | No answer is handled; the message comes back from the **phone** (`db_corruption` or other gap-sync range) |
| App crashed, server never got it | **Lost**: the `sm_tl` check finds no row and drops the id |
| Your own message arrives on the socket first | HTTP request cancelled; the echo is stored through the receive path (duplicates matched by `cliMsgId_fromUid`) |

**If a SQLite file breaks:** only `SQLITE_CORRUPT` / `SQLITE_NOTADB` count, found on first use. A chat's file is deleted and recreated empty with no dialog, and a `missing_message_range` row (reason `db_corruption`) is written; a core file deletes every important DB and restarts the app. localStorage and SQLite are **not reconciled**: `sm_tl` ids with no row are dropped, and the receive cursors are not rolled back, so messages from the deleted file come back only from the phone. Whether a full corruption also clears `sm_tl` and the cursors is not traced.

<details>
<summary>Evidence</summary>

- `bdot` (pretty) L539-551: `let i = ee[n]; … delete ee[n]`; `P.a.onSendMessageSettled(e), this.messageDBHandler.deleteMessageByMsgId(n, a)`; `if (i && null != t && t.msgId && !o.default.isDeleteMessage(a, i) && !l.default.checkDuplicateLocal(i)) { … s.status = c.MSG_SENT; … return this.messageDBHandler.addMessage(s) }`; L740 `const ee = {};`
- `FQUQ.doubleCheckDBMsg`: `getAll({from: cliMsgId, to: cliMsgId}, {index: "cliMsgIdIndex", limit: 2, partition: e.toUid})`; no rows → `return null`
- Corruption handling: `research_notes/zalo-db-broken-at-startup.md`
</details>


### 3.2 From the renderer to that pool: where order can break

1. `Core.X.op()` → **`hRcX`/`DwEK` scheduler.** Takes queries out FIFO, but its "inactive" flag is never cleared, so every call starts its own loop: **dispatch order, not one-at-a-time**.
2. **`drXQ` adapter** awaits a conversion per row (`await this.toDB(...)`) before posting; `insertMulti` splits into ≤ 999-parameter chunks sent **in parallel**. So two calls the caller did not await can reach the port **in a different order** [inferred from code].
3. **MessagePort:** FIFO per port; each producer (render, shared-worker, sync workers, search) has its own port. Messages buffer while the port is down; in-flight ones are **not resent** after a reconnect (they fail).
4. **Utility process:** gates, then the per-file FIFO above.
5. **Transactions** (`runTransactionV2`): statements are buffered in the renderer and sent as one message, run as one BEGIN…COMMIT in one pool slot.

**What this means for the send race:** the success step's DELETE + INSERT queues behind the temp INSERT only if the temp INSERT reached the port first. The abort guard (`abort("arrived")`) covers a save that has not started; a save that has started but is still inside the adapter can, in theory, arrive after the DELETE and leave a ghost row, which the startup resend then cleans. Earlier pages said the single writer settles this; that was too strong.

<details>
<summary>Evidence</summary>

- `DwEK` (pretty) `run(e) { this._strategy.push(this._data, e), this._inactive && this._run(); }` — `_inactive` set true in constructor and `stop`, never false
- `drXQ` L1482, L1560, L1679, L1698: `await this.toDB(...)`; L1471-1530 chunks with `Promise.all`; L2340-2380 transaction buffer
- Port wrappers `PhUY` / `mWRi` / `UKss`: `pendingQueue`, `ChannelDisconnectedError`
</details>

### 3.3 Renderer write-behind queues

| Queue | Holds / does | Flush | On failure | Saved? |
| --- | --- | --- | --- | --- |
| `gm+A _dbRequestQueue` (group info) | GET/GETALL/UPDATE/ADD; GETs for one group merge | Dirty groups every 30 s or on unload, one `insertMulti` | Dirty marks already cleared → lost until refetch | Dirty set in localStorage → refetched after restart |
| `JWY6` friends | Dirty maps by uid | > 10 dirty at once, else 5 s | Ignored, cleared → lost | No |
| `8apa` groups | Dirty gid sets, ≤ 101 rows | 5 s | No reject handler: a rejected insert can **stall the Group writer for the session** [inferred] | No |
| `f08i` media | Serial add/remove; incomplete items coalesced | 500 ms | Swallowed | `backup()` saves nothing (bug) |
| `ofhN` reactions | Reaction rows, clean/dirty | Every 5 min; above 300 the tail is written | — | localStorage every 60 s and on unload |
| `ej3F` info cache | Dirty keys | 5 s trailing debounce (can starve) | Re-marked dirty, not rescheduled | No |
| `i406` quick messages | Changes during load, merged | After load | If the load rejects, the queue grows | No |

<details>
<summary>Evidence</summary>

- `gm+A` L91-99, L130-141; `JWY6` L46-140; `8apa` L412-470; `f08i` L237-330, L469-477; `ofhN` L27-28, L490-508, L594-694; `ej3F` L62-115; `i406` L90-100, L649
</details>

### 3.4 Other storage queues

- **Search index queue** (`Search.idx_queue` table, `19h1`): an on-disk queue, but **dormant** in this build (`resumeIdx` logs "stop use idx queue!"); live indexing goes to the search worker.
- **Backup import** (`AY7h`): batches of 1000 lines, back-pressure on the file reader from heap size, one batch every 200-300 ms.
- **Resource migration** (`PfcD`, `s/Uj`): producer/consumer per chat, **LIFO**, per-chat cursor saved.
- **IDB → SQLite migration** (`preload-sqlite`): `async.queue` with concurrency 1.

## Part 4. Sync, cloud and background tasks

### 4.1 Gap-sync range queue (`gJ9g`, fed by `missing_message_range`)

- **Source of truth:** table `Sync.missing_message_range {convId, fromTs, toTs, reason, status}`. Reasons: `overflow_queue`, `first_login`, `e2ee_change_device`, `db_corruption`, `first_sync`, `full_resync`.
- **In memory:** a priority queue (HIGH 0, NORMAL 1, LOW 2; FIFO inside a level; push-to-front). Pages of ranges are read newest first.
- **Concurrency:** up to 4 ranges at once (`max_number_of_concurrent_sync_items`). A range with more data stays queued and pages backwards.
- **Opening a chat** during a full sync pushes its ranges to the front at HIGH.
- **Progress is saved on the range** (`toTs` moved back after each page; deleted when done), so it resumes after restart.
- **Retry:** once, at LOW. Import failure keeps the range for the next sync. Stops after too many failed batches (`max_batch_fail` 10).
- Messages come **from the phone** and are inserted with `replace: false`, so live data wins.

<details>
<summary>Evidence</summary>

- `gJ9g` L47-62 task shape, L113-137 paging, L192, L210-230 retry: `r.TaskPriority.LOW, this.retryCount + 1`, L280-291, L369-390, L582: `this.priorityQueue.peekMultiple(t)`
- `C9Sr` L36-52 newest first; defaults in `3OF5` (`max_number_of_concurrent_sync_items: 4, max_batch_fail: 10`)
</details>

### 4.2 "Modified messages" queue (`mE25`, localStorage `muq`)

- **Purpose:** apply recall, delete (incl. delete-for-everyone, delete list), roll and E2EE replace to the local DB, **one at a time**, FIFO.
- **Saved:** the item is written to localStorage `muq` before it runs; at startup all entries are replayed in chunks (2000, 5 s apart). The key acts as an idempotency key.
- **Removed** on success, error or timeout (60 s): so it is retried only if the app dies mid-run.
- **Risk:** the localStorage flush is one shared 500 ms debounce across all keys; a flush for another key can cancel a pending `muq` write [inferred].

<details>
<summary>Evidence</summary>

- `mE25` L238 `shift`, L247-253 timeout, L283-315 replay, L330-370 key, L431: `.addEntryToCacheMapForCurrentUser(t.key, t, "muq")`
- `NDmK` `queue_modified {timeout: 6e4, max_chunk_size: 2e3, delay_chunk_time: 5e3}`
</details>

### 4.3 Task runners and building blocks

| Block | What it is | Used by |
| --- | --- | --- |
| `/h/C` | Priority FIFO (one list per level, push-to-front) | Banners, DB dispatch, worker runner; copy in `gJ9g` |
| `DwEK` | Scheduler with plug-in strategies | DB dispatch, `3OF5` |
| `l5uA` | Worker task runner: micro tasks first and serial, ≤ 5 macro tasks at once | Sync conversations / messages / previews |
| `3EqI` | Per-key promise lock (FIFO per key; a failure doesn't block the next) | Group events, E2EE, `3OF5` |
| `ILT/` + `dKg8` | Saved task manager | Only `conversation-operation` (delete chat/message); backups **not replayed** (`enable_restore_task: false`) |
| `zbf3` | Shared worker pool, 2 at once, 10 s timeout | `3OF5` and others |
| `cLOQ` | Boot sequence, then 10 deferred jobs, 5 every 2 s | App start |
| Third-party | `async`, `p-queue`, `generic-pool` | Search, media migration, SQLite |

### 4.4 Cloud, backup and media queues (summary)

| Queue | Notes | Saved? |
| --- | --- | --- |
| Backup scope (`gKKG`) | Partitions to export; continuation pushed to the front; checkpoint writes serialized | Yes (SecureLocalstorage), resumes |
| Cloud upload (`yZws`) | In-view items before background; one at a time, 1 s apart; rescans every 5 min; **off by default** | Yes (`Core.ZCloudUpload`) |
| Cloud DB task queue (`+4BK`) | One at a time; **500 cap**, then "Queue is full" | No |
| Cloud group download (`/KpI`) | Batches; 3 retries per item | Yes (localStorage checkpoint) |
| Media gallery (`dEOl`) | Preview queue **LIFO**, 6, oldest aborted | No |
| Image codecs (`X2DH`) | JXL/JPEG; 1 at a time per kind | No |
| Thumbnails / downloads (`wcvy`, `Dprd`, `yReG`, `dVU6`) | Small pools; no durable state | No |

## Bugs found by reading (not confirmed at runtime)

- **Reactions dropped:** more than 10 reactions in one 300 ms batch are dropped (`WK05`).
- **Group writer stall:** `8apa` has no failure path for `insertMulti`; a rejection leaves `_saving` true for the session [inferred].
- **`muq` write can be lost:** the shared 500 ms localStorage debounce [inferred].
- **Silent loss on insert failure:** after 3 failed inserts the batch is dropped and the cursor still moves (`XS0u`).
- **Dedupe never matches:** `zbf3` compares the wrong id; `wcvy` uses `pkey` vs `pKey`, so its concurrency cap and list cleanup never work.
- **Upload retry priority undefined:** `ie40` L284 reads the priority from the chunk data.
- **Over-queue "verifying" shortcut never fires:** `RYQE.isOverQueueVerifying` returns nothing.
- **Reaction cache:** dirty rows pushed twice (`ofhN`); `reactionEffectQueue` is pushed but never read.
- **Cloud task manager** can run two tasks at once (`running` cleared in `finally`).

## Opinion: what this means for our chat app (not a finding)

- **Their "queue" for durability is a cursor, not a list.** The server keeps the queue; the client keeps how far it got and saves that only after the write. We do the same with `seq` + cursor + SYNC; keep it.
- **Don't copy:** receipts before the write, dropping a batch and still moving the cursor, the 10-per-300 ms reaction drop, unbounded in-memory waiting lists.
- **Copy:** the saved in-flight list with resend by client id (our outbox does this), the per-file single writer, holding online pushes until the offline drain is done, recording a missing range on overflow instead of guessing.
- **Their single writer only orders what reaches it.** Our `writes` chain is added to in the same tick as the action, so it does not have the adapter reordering gap.

## Still unknown

- Live server values of `setting_feature`, `enable_add_missing_retry`, `retry_upload_file_configs`, `queue_modified`, sync-v2 keys, cloud flags.
- Server capacity or age limit behind `evict`; whether the server deletes items on cursor advance or by age; what `bk_cmds` and LP queues 2, 3, 7, 8, 14 hold.
- Whether `HAVE_MISSING_MESSAGE_EVENTS` (online evict) also writes a missing range.
- Whether the over-queue re-checks on every socket done-offline are intended.
- What DB status `10` means in the `sm_tl` startup check (read as "local/sending", not confirmed).
- Whether the last `retry_config` from the server is cached and used at the next start before the first settings fetch returns.
- Whether `drXQ.toDB` really yields per row in practice (drives the reordering claim), and whether `insertMulti` ever rejects (drives the `8apa` / `i406` stalls).
- Whether `migrateFullyDone` is always true now (whether the old `preload-sqlite` host is still used).

## Corrections to earlier pages

- `research_notes/zalo-send-verification.md` / Notion "Zalo PC send flow" section 5 (added today) says the single writer makes the success DELETE wait behind a started temp INSERT. Too strong: the order is kept only once both reach the SQLite process; before that the adapter can swap them (3.2).
- `zalo-receive-verification.md` and `zalo-reliability.md` say `QUEUE_OVERFLOW` starts the phone gap sync. Nothing listens to that event; the missing range comes from the login overflow check (2.10).
- Earlier notes said the `addMessages` queue "serializes per conversation". It is one global line for all conversations.
