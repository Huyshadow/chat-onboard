<callout icon="🔎" color="gray_bg">
Checked on 13 Nov 2026 against Zalo for macOS 26.11.10 (installed app and <code>package.json</code> both say 26.11.10; every module hash matches <code>zalo-tools/desktop-continuation-manifest.json</code>). Method: reading the shipped app code. Nothing was run and no traffic was captured. rea 6.8.0 (<code>45cc93596</code>) was run over the 11 receive modules (evidence <code>ev_f150b64b87bd1e68f79e2273665c7f8ee41abfa77e5a2956358a126cbc5eaa33</code>, parent <code>ev_d217cf7016d844fa7a072b0e6f7e341c3667ddaea3ad30007ae66e6f0a601783</code>). Its summary view does not resolve these minified call chains, so every verdict below comes from reading the source. No database, message or key was opened. Repo copy: <code>research_notes/zalo-receive-verification.md</code>.
</callout>

<table-of-contents />

## The short version

- **"Written one batch at a time" covers the preparation, not the database write.** The storage line (`XS0u`) handles one conversation batch at a time, but it starts the INSERT and does not wait for it. The sidebar, the media rows, the mentions and the "new messages" event to the UI all go out before the INSERT lands.
- **"Delivered" is sent before the message is saved.** The chat processor (`dThN`) sends the delivered receipt as soon as it hands the batch to storage. If all three write attempts then fail, the sender sees "delivered" but this PC never stored the message.
- **A failed write still moves the cursor past the message.** The cursor (the "last message I have" marker sent to the server) waits until every conversation in a batch is done. But "done" includes "gave up after 3 tries", so those messages are not fetched again.
- **The cursor does keep batches in order, with one escape hatch.** It only moves past the oldest unfinished batch. If one batch is stuck while more than 1,000 newer ones have finished, it gives up on the stuck one and jumps ahead.
- **Encrypted group messages wait for offline sync. Encrypted 1:1 messages do not.** A push for an encrypted group (552) or a missed encrypted message (535) is parked until offline sync finishes. A 1:1 push (551) is decrypted straight away. A message that fails to decrypt is only logged.
- **Most of the existing diagram holds.** Command numbers, frame format, the de-duplication rule, INSERT OR REPLACE, the e2ee clean-up and the cursor-on-discard behaviour are all confirmed. The corrections are about *when* things happen, not *what* happens.

## How a receive works, in plain words

Zalo's server pushes a binary frame over the WebSocket. The first 4 bytes say which command it is. The rest is JSON whose `data` field is usually AES-GCM encrypted with a key the server handed out at login, then zlib-compressed. The socket client (`0/DH`, with the app-specific subclass in `8RMw`) decrypts and inflates it. Each frame does this in its own promise. It then picks a handler by command number: chat commands go to the chat handler (`fdn9`).

The chat handler tags every message with the conversation it belongs to: the sender's id for 1:1, `g` plus the group id for groups. It marks where the message came from (`SOCKET`, or `MISS_MSG` for a re-fetch) and passes the batch on. Encrypted messages are decrypted with the Signal library first.

The chat processor (`dThN`) keeps a small in-memory line. Every 100 ms it takes the next item and merges any chat batches queued right behind it. It splits the messages by conversation. For each conversation it does two things at once:

1. **Hands the messages to storage** (`XS0u.addMessages`).
2. **Sends a "delivered" receipt** to the server over HTTP.

Storage has one line for all conversations. For each batch it drops duplicates, sorts by time, and starts the INSERT into that conversation's message file. Without waiting for the INSERT, it also:
- saves image, file and link rows
- saves mentions of you
- updates the sidebar row
- tells the UI new messages arrived
- updates the unread counter

Then it moves to the next batch.

When the INSERT finishes, or fails for the third time, storage tells the cursor tracker (`1iR4`) that this conversation is done. When all conversations in a batch are done and no older batch is still waiting, the cursor is saved to `localStorage`. The next time the app asks the server for missed messages, it starts from there.

### Why each box in the receive diagram exists

The diagram is on <mention url="https://app.notion.com/p/417c53c1d44c81529982f90fb452be6a">Zalo PC: Message Sequence Flows</mention>.

| Box | What it does | Why it is a separate box |
| --- | --- | --- |
| WebSocket (`8RMw` on top of `0/DH`) | Reads frames, decrypts and inflates them, picks a handler by command | One socket carries chat, reactions, control pushes and API replies. Routing by command keeps them apart |
| Chat handler (`fdn9`) | Tags each message with its conversation and source, decrypts E2EE, tracks missed-message requests | Encrypted and plain messages, live pushes and offline queues all arrive here, so one place normalises them |
| Chat processor (`dThN`) | Buffers pushes, splits them by conversation, sends delivered receipts | Socket and HTTP long-polling both feed it, so receipts and splitting happen once |
| Storage (`XS0u`) | De-duplicates, sorts, writes, and starts the side writes | Same app code runs on web (IndexedDB) and desktop (SQLite). This layer hides which one |
| Cursor tracker (`1iR4`) | Remembers the last batch that is fully handled | The server re-sends from this point after a reconnect, so it must not skip ahead of unfinished work |
| Message file per conversation | Stores the messages | One file per conversation, as on the send side |

## What we checked

### 1. Frame format and command numbers

**Verdict: Confirmed.**

- **What we thought:** a 4-byte header (version, cmd, subCmd), then JSON. Plain messages are 501 / 521 / 534 / 570, encrypted ones 551 / 552 / 535.
- **What the code does:** exactly that. The header is read as 1 byte, 2 bytes, 1 byte. The JSON `encrypt` field picks one of 4 modes: plain, base64 only, AES-GCM plus zlib, or AES-GCM without compression. The transport AES key comes in the login reply.
- **Small naming fix:** `8RMw` is the app's subclass of the generic socket client `0/DH`. The decrypt and inflate steps live in `0/DH`. Routing to the chat handler is `_getDataHanlder` in `8RMw`, then `fdn9.onData` → `onOnlineData`.

<toggle heading="h4">
Evidence

- `0/DH._getHeader`: `[t.getUint8(0, W), t.getUint16(1, W), t.getUint8(3, W)]` for a 4-byte header.
- `0/DH` constants `H = 0` (plain), `V = 1` (base64), `j = 2` (AES + inflate), `G = 3` (AES, no inflate). `_decrypt` uses `AES-GCM`, iv = first 16 bytes, additional data = next 16, `tagLength: 128`, key `this._cipherKey` set from the `AUTHEN` reply.
- `8RMw._getDataHanlder`: API command → API handler, `I.a.isChatCommand(e)` → `fdn9`, otherwise the control handler.
- `Qtro`: `PUSH_MSG_1_1: 501`, `PUSH_MSG_GROUP: 521`, `HAS_MSG: 533`, `PUSH_MISS_MSG: 534`, `GET_MSG: 570`. `A9FD`: `RECEIVE_ONEONE: 551, RECEIVE_GROUP: 552, PUSH_MISS: 535`.
- `fdn9` set `H` (plain path) also includes status pushes 502 / 522 and clear-unread 504 / 524.
</toggle>

### 2. Encrypted messages

**Verdict: Partly true.** The decrypt step and its single transaction are confirmed. The "wait" step is different for 1:1 and group, and failures are dropped.

- **What we thought:** every encrypted message waits for Signal init and the offline E2EE queue, then is decrypted.
- **What the code does:**
  - Before offline sync finishes, only 1:1 pushes (551) go ahead. Group pushes (552) and missed encrypted messages (535) are parked in `pendingOnlineE2eeEvents` until offline sync is done.
  - The ones that go ahead wait for Signal init and for the offline E2EE queue to drain, then decrypt.
  - Decrypting writes the session and a backup copy of the plain text in one transaction (already in the writer map).
  - **If decrypting fails, the error is only logged.** The message does not continue down the receive path.
- **Why it matters:** a decrypt failure shows up as a missing message, not an error row. We did not trace whether another path recovers it.

<toggle heading="h4">
Evidence

- `fdn9.processOnlineE2ee`: `if (this.isDoneOffline) … else if (e === RECEIVE_ONEONE) this.processOnlineE2eeMsg(...) else this.pendingOnlineE2eeEvents.push(...)`.
- `fdn9.processOnlineE2eeMsg`: `await this._waitInitSignal`, then `await waitProcessAllOffline()`, then `_decryptMsgE2ee(n.data).then(... _processMessage ...).catch(e => logger.zsymb(0, "q6YWQy", "error on decrypt e2ee message", e))`.
- Session and deciphered transaction: `zalo-pc-db-writers.md`, row `e2ee_deciphered` (`runTransactionV2 [E2eeSession, E2eeDeciphered]`, observed).
</toggle>

### 3. Tagging and handing on

**Verdict: Confirmed.**

- The conversation key is the sender's id for 1:1 and `g` + group id for groups. A message from yourself on another device (`idTo` and `uidFrom` both `"0"`) gets your own id as `idTo`.
- Each message gets `src = MISS_MSG` for a re-fetch, otherwise `SOCKET`.
- If the server says a queue was evicted (`queueStatus[...].evict == 1`), the handler raises `QUEUE_OVERFLOW`, which starts gap sync from the phone.

<toggle heading="h4">
Evidence

- `fdn9.preProcessChatMsgs`: `e.msgKey = e.uidFrom` for `msgs`, `e.msgKey = GROUPID_PREFIX + e.idTo` for `groupMsgs`.
- `fdn9.__gotData`: `e.src = a ? MSG_SRC.MISS_MSG : MSG_SRC.SOCKET`; `1 == e.queueStatus[o].evict` → `emit(QUEUE_OVERFLOW, o)`; then `this.onMessage(r, null)`.
</toggle>

### 4. The chat processor's line

**Verdict: Not in the diagram.** There is an extra buffer between the handler and storage.

- **What the code does:** pushes go into an in-memory list. A pump takes the next item every 100 ms, merges any chat batches queued right behind it into one, and starts processing it. **It does not wait for storage to finish** before taking the next one. Polls (`group.poll`), to-dos and reactions are pulled out here and handled separately.
- **Why it matters:** the one-at-a-time rule is not here. It comes from storage's own line (next section).

<toggle heading="h4">
Evidence

- `dThN.poll`: `f = (e, t) => { o.push({ t: 1, data: e }); p(); }`; pump `m()` does `o.shift()`, merges while `o[0].t == n` (`mergeChatBatch`), calls `A(t.data)`, then `finally { s = setTimeout(() => { ... m(); }, 100) }`.
- `A`: `this._processChatMessages(e, t, n).then(...)`, not awaited by the pump.
- Filter: `"group.poll"`, `"chat.todo"`, `"chat.reaction"` are split out before `_processChatMessages`.
</toggle>

### 5. When the delivered receipt goes out

**Verdict: Confirmed, and it is earlier than the diagram suggests.**

- **What we thought:** the receipt is "not tied to the write".
- **What the code does:** for each conversation, the processor calls `storage.addMessages(...)` and then immediately `sendDelivered(...)`, in the same synchronous step. The receipt is sent before the write is even queued for the database.
- **Example:** a message arrives, the receipt goes out, the sender's phone shows "Delivered". The INSERT then fails 3 times (disk full, a corrupt conversation file). This PC never shows the message after a restart, and the cursor has already moved past it (section 7).
- **Which messages get a receipt:** not from you, not already delivered or seen, a valid server id, not a failed or pending E2EE message, and from the socket or polling.

<toggle heading="h4">
Evidence

- `dThN._processChatMessages`: inside `for (let n in p)`, `_.push(this.storage.addMessages(n, i, e.saveActionId).then(...))`, then right after `!a && Object.keys(r).length > 0 && this.sendDelivered(r, o, ...)`.
- Candidate filter: `0 !== parseInt(e.uidFrom)`, `e.status != MSG_DELIVERED && != MSG_SEEN`, `isValidMsgId`, `e2eeStatus !== MSG_E2EE_FAILED / MSG_E2EE_PENDING`, `(e.fromPolling || e.src === MSG_SRC.SOCKET)`.
</toggle>

### 6. Storage: de-duplicate, sort, write

**Verdict: Partly true.** De-duplication, sorting and INSERT OR REPLACE are confirmed. "One batch at a time" covers the preparation only. The side writes start at the same time as the INSERT, not after it.

- **What we thought:** storage writes one batch at a time, retries the INSERT until it succeeds or hits a limit, and then does the side writes.
- **What the code does:**
  - **One line for all conversations.** `addMessages` queues the batch. The next batch starts 10 ms after the previous `_addMessages` resolves.
  - **De-duplication.** The key is sender + client id. If the same message is already known under another server id, the smaller id wins and the stored row is renamed with `updateMsgId`. A row deleted locally (conversation cleared) is not re-added.
  - **Your own echo.** A message with `uidFrom "0"` cancels the matching HTTP send request with `MsgArrivedBeforeAPIResponse`. Its time is paired with the local send time if the two are within 2 minutes.
  - **Sort.** By timestamp, then by message id.
  - **The INSERT is started, not awaited.** `_addMessages` calls `setMessage(...)` and keeps going. The media rows, mentions, important-message hook, sidebar update, UI event and unread update all start straight away. `_addMessages` resolves after the sidebar and unread updates. So the next batch can start while this one's INSERT is still running.
  - **Retries.** 3 tries, 1 second apart (`polling_conf.retry_set_message`, shipped default 3). If even one row fails, the whole batch counts as failed and is retried. That is safe because the INSERT uses `replace: true`. Before each retry, rows deleted in the meantime are filtered out.
  - **On success:** clear the E2EE backup copies, tell the cursor tracker, publish the "added to DB" event.
  - **On the 3rd failure:** log "discard list msg", tell the cursor tracker anyway, reject.
- **Why it matters:** the UI and the sidebar can show a message that never made it to disk. On restart it is gone.

<toggle heading="h4">
Evidence

- `XS0u.addMessages`: pushes `{conversationId, msgData, dataId, resolve, reject}` onto `__queueAddMessages`. `_wakeAddMessagesQueue` shifts one, `.finally(() => this._callWakeAddMessagesQueue())`, which waits 10 ms (`setTimeout(..., 10)`).
- De-dupe: `let o = n.uidFrom + "_" + n.cliMsgId; const r = q.default.checkDuplicate(t, n)`; smaller id: `lessThan(a, c)` → `h[o] = { newMsg: n, oldMsgId: c }`, later `this.updateMsgId(n, a, t)`.
- Echo: `"0" == e.uidFrom && f.b.cancel(+e.cliMsgId, { code: MsgArrivedBeforeAPIResponse, ... })`; pairing `Math.abs(Number(e.ts) - n) <= 12e4`.
- Sort: `n.sort((e, t) => e.ts != t.ts ? Number(e.ts) - Number(t.ts) : MessageIdComparator.compare(e.msgId, t.msgId))`.
- Not awaited: `let ee = this.setMessage(t, S, Z, a); ee && ee.then(...).catch(...), ..., receiveMediaFromMessage(t, _, T, I), R.length > 0 && this.addNotifications(b), ...; this.convInfoDataManager.onReceiveNewMessages(t, S).then(... dispatchEvent(ZStorageAddMessagesEvent) ...).then(... unreadDataManager.onReceiveNewMessages(...).finally(() => c(n)))`.
- `setMessage`: `c = a ? p.default.polling_conf.retry_set_message : 1`; `NDmK`: `polling_conf:{retry_set_message:3, reset_max_diff:1e3, ...}`. `!n && e.fail.length` → throw. Retry `setTimeout(() => d(u + 1), 1e3)`. Final: `"[storage][error] setMessage discard list msg"`, `this._successWriteData(a)`, `o(e)`.
- `_setMessage`: `Core.Message.insertMulti(t, { partition: e, replace: !n })`, where `n` is true only for a single preview or `SYNC_MOBILE_DB`.
- Success: `removeDeciphered(MESSAGE, msgId_cliMsgId)` for `MSG_E2EE` rows, `publishZStorageAddDbMessagesEvent(e.success)`.
</toggle>

### 7. The cursor

**Verdict: Confirmed, and more careful than the diagram shows.** It is saved even when a batch is discarded.

- **What we thought:** the cursor is saved after success or after the final failure.
- **What the code does:**
  - Each pushed batch gets a local id. The processor sets a counter on it equal to the number of conversations in the batch. Each conversation's "done" (success or final failure) counts it down.
  - When the counter hits zero, the batch is marked done. The saved cursor only moves when the **oldest** unfinished batch is done, so a fast later batch cannot skip a slow earlier one.
  - **Escape hatch:** if the oldest unfinished batch is more than 1,000 ids behind the newest finished one (`reset_max_diff`), the tracker drops all waiting batches and saves the newest one.
  - The cursor is written to browser `localStorage`, not to SQLite.
  - Only the message queues wait like this. The control and reaction queues (`CTRL`, `SOCK_CTRL`) save as soon as they are told.
- **Why it matters:** order is safe, but "saved" still does not mean "stored". Messages lost to a discard or the escape hatch are not re-requested by this mechanism.

<toggle heading="h4">
Evidence

- `dThN._processChatMessages`: `_.length ? je.default.addChatCounter(e.saveActionId, _.length) : je.default.saveChatData(e.saveActionId)` (`je` = `UkBb`, which forwards to the chat handler's `queueIds`).
- `1iR4.saveData`: `if (this.__waitCounter[t] > 1) this.__waitCounter[t]--; else … let a = Math.min(...this.__waitId); this.__removeId(t); if (a == t) { … this._saveData(...) } else this.__checkReset()`.
- `1iR4.__checkReset`: `this.__maxDoneId - e > polling_conf.reset_max_diff` → remove every waiting id, `_saveData(this.__maxDoneId)`.
- `1iR4._saveData` → `igA5.setItemForCurrentUser` → `globalThis.localStorage.setItem(...)`.
- Queue configs: `type:"MSG"` and `type:"SOCK_MSG"` have `enableWaitSaveId:!0`. `type:"CTRL"` and `type:"SOCK_CTRL"` have `enableWaitSaveId:!1`.
</toggle>

## What we would do differently in our chat app

This section is opinion, not a finding.

- **Send "delivered" after the row is committed.** Otherwise the sender sees a tick for a message this device may lose.
- **Do not advance the cursor past a failed write.** Either keep the batch waiting and retry later, or record the gap (Zalo already has `Sync.missing_message_range` for this) so it is fetched again.
- **Emit "new message" to the UI from the commit, not before it.** Or show the bubble with an "unsaved" flag until the commit lands.
- **Make a decrypt failure visible.** Store a placeholder row ("could not decrypt, tap to retry") instead of only logging it.
- **Keep the cursor and the messages in the same store**, ideally in the same transaction, so a crash cannot leave one ahead of the other.

## Still unknown

- **Can two frames finish decrypting in the wrong order?** Each frame is decrypted in its own WebCrypto promise. Whether those can resolve out of order in Electron's Chromium needs a runtime test. The sort inside a batch does not help across frames.
- **How often a batch is discarded in practice.** Needs the `discard list msg` log lines from real clients.
- **Whether the server re-sends a message the client acknowledged as delivered but never stored.** Needs a server-side test.
- **The live value of `polling_conf.retry_set_message`** for a given account (shipped default 3). Needs a captured config response.
- **What happens to an E2EE message that fails to decrypt.** Not traced beyond the log line.

## Corrections to earlier pages

- <mention url="https://app.notion.com/p/417c53c1d44c81529982f90fb452be6a">Zalo PC: Message Sequence Flows</mention>, receive diagram:
  - The side writes (media, mentions, Res, sidebar) are drawn after the write result. They actually start alongside the INSERT, before it finishes.
  - "addMessages … queued, one batch at a time" should add: the queue waits for the preparation and the sidebar update, not for the INSERT.
  - "POST delivered receipt … not tied to the write" should say it is sent before the write starts.
  - The retry loop has a limit: 3 tries, 1 s apart, with the shipped config.
  - Missing: the processor's 100 ms buffer, which merges back-to-back batches.
  - Missing: encrypted group (552) and missed-message (535) pushes are parked until offline sync is done. Only 1:1 (551) goes ahead.
- Same page, receive table: the "Main write — Awaited: Yes, batches are serialized" row should read "No. The batch queue does not wait for the INSERT."
