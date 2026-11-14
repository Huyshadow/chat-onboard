<callout icon="🔎" color="gray_bg">
Checked on 13 Nov 2026 against Zalo for macOS 26.11.10 by reading the shipped app code. Nothing was run and no traffic was captured, so anything that depends on server settings is marked <b>Can't tell from the code</b>. No database, message or key was opened. Repo copy: <code>research_notes/zalo-send-verification.md</code>. How to rebuild the split modules: <code>research_notes/zalo-handoff.md</code>.
</callout>

<table-of-contents />

## The short version

- **Sending runs in the main chat window**, on the same thread that draws the UI. Only image (JXL) work, search and the database are moved elsewhere. End-to-end encryption also runs on the UI thread.
- **"12 sends at once, 10-second timeout" is two different things.** The 10 s is a per-request HTTP timeout and always applies. The 12-wide queue only runs when the server switches it on (it is off in the shipped defaults), and when on it actually lets 13 through, per server domain.
- **Nothing keeps messages in order.** Two messages to the same chat can be in flight at once, and a retried message goes to the back of the line. Out-of-order delivery is possible.
- **The "stuck sending" ghost row is mostly guarded, not fully.** A successful send cancels the pending local save if it has not started yet. If it already started, a leftover row is possible. At startup the app resends messages that were still sending and deletes leftover rows (corrected 13 Nov, later). The chat list also hides a leftover when the real row is loaded.
- **Retries are careful about duplicates.** A timeout is retried only if the request never left the machine. Error 112 is retried once after 30 seconds. Both reuse the same client id.

## How a send works, in plain words

You press send. The chat window (`Em8I`) checks the text, splits it if it is too long, builds a message with a **client id** (a random id the app picks, used to recognise this message everywhere) and a temporary **local id**. It draws the bubble straight away with a "sending" status.

Two things then start at the same time, and neither waits for the other:

1. **Save a temporary row.** The storage layer (`XS0u`) writes the message to this chat's database file with status "local". The sidebar entry is updated too, separately.
2. **Send it.** The send service (`dThN`) picks the right endpoint and the HTTP client (`fBUP`) posts it to Zalo's server. Encrypted chats are encrypted first.

The server answers with its own message id. The app then deletes the temporary row and inserts the same message under the server id with status "sent". Often Zalo's server also pushes your own message back over the WebSocket. If that push arrives before the HTTP answer, the app cancels the HTTP request and uses the push instead.

### Why each box in the send diagram exists

| Box | What it does | Why it is a separate box |
| --- | --- | --- |
| Chat window (`Em8I`) | Runs the send steps and draws the bubble | It needs what is on screen: the text box, mentions, the quoted message |
| Storage layer (`XS0u`) | Gives the message a local id and saves the temporary row | The same app code runs on the web (browser database) and on desktop (SQLite). This layer hides which one |
| Conversation manager (`3OF5`) | Keeps the sidebar: last message, message count | Sending, receiving and phone sync all change conversations, so one owner merges them |
| Message handler (`bdot`) | After success, swaps the local row for the server row | Every kind of send (text, forward, file) needs the same clean-up. It deletes and re-inserts because the message id is the row's key |
| Send service and HTTP client (`dThN`, `fBUP`) | `dThN` decides policy: which endpoint, encryption, retries. `fBUP` builds and sends the request | Keeps "when to retry" apart from "how to talk HTTP" |
| Zalo HTTP API | Accepts the message and gives it the real id | Only the server can hand out ids that are unique and ordered across devices |
| Message file per chat | Stores the messages | One file per conversation: a corrupt file loses one chat, and deleting a chat is deleting a file |
| Conversation table | Stores the sidebar rows | A different file from the messages, so the two are never saved together atomically |
| Temp blob table | Keeps photo bytes for a failed send | A picked file does not survive a restart, so the bytes are copied in to allow resend |

## What we checked

### 1. Where does sending run?

**Verdict: Confirmed. In the main chat window's renderer** (the browser-like process that draws the window), not in Electron's main process.

- **What we thought:** probably the renderer, not proven.
- **What the code does:** the app's main-process entry never contains the send code. The send code sits in a shared bundle that the chat window loads. A second hidden window, oddly named "shared-worker", loads the same bundle. It is a normal hidden window, not a browser SharedWorker. But the chat window is the only one that loads the encryption library and the conversation manager, so sending happens there.
- **Why it matters:** anything slow in the send path competes with drawing the UI.

<toggle heading="h4">
Evidence

- `package.json` main is `bootstrap.js`, which loads `main-dist/main.js`. No send modules appear in `main-dist/`.
- `Em8I`, `XS0u`, `dThN`, `fBUP`, `bdot`, `3AlX` live in `lazy/default-login-main-startup-shared-worker-znotification.*.js`. `3OF5` is in `lazy/main-startup.*.js`.
- `render.js` chunk map: `1: default-login-main-startup-shared-worker-znotification`, `30: main-startup`.
- `main.js` loads `shared-worker.html` into a hidden BrowserWindow (`_loadUrl("shared-worker.html")`).
- `index.html` loads `libs/libsignal-protocol.static.js`. `shared-worker.html` does not.
- Can't tell from code alone: whether the hidden window's own copy of the send service ever sends.
</toggle>

### 2. What runs in the background?

**Verdict: Partly true.** Images, search and the database are moved off the UI thread. Encryption and message preparation are not.

| Work | Where it runs | Notes |
| --- | --- | --- |
| End-to-end encryption | UI thread of the chat window | Uses the Signal library directly, no worker |
| JXL image conversion | Background worker (`zd-worker`, WebAssembly) | Compress, decompress, resize |
| Long-text splitting and other send steps | UI thread | Plain function calls in the chat window |
| Encrypted database (SQLCipher) | Separate process | Forked by the main process. Before migration finishes, a hidden `sqlite.html` window does this job instead |

Other background pieces found: workers for file storage (OPFS), heavy CPU tasks, the data layer, search and PDF, plus a separate media process.

- **Why it matters:** encrypting for every device of every member in a large group happens on the UI thread and could make the window stutter.

<toggle heading="h4">
Evidence

- `GpwQ.encryptSendMsg` calls `encryptForAllDevice` using the global `libsignal`, with no `postMessage`.
- `zd-worker.*.js` contains `NativeJxl`, `_jxlCompress`, `_jxlDecompress`, `_jxlResize`.
- `Em8I._splitMessages` is called inline at the `STAGE_1_SPLIT_MSGS` step.
- `main.js` forks `utility-process-sqlite.js` and `utility-process-media.js` (the latter with `UV_THREADPOOL_SIZE=16`). Fallback `preload-sqlite` is chosen until `migrateFullyDone`.
- `new Worker(...)` sites: `__SRC_OPFS_WORKER__`, `__SRC_SOC_WORKER__` (web only), `__SRC_CPU_HEAVY_WORKER__`, `__SRC_DAL_WORKER__`, and a pooled WebAssembly worker.
</toggle>

### 3. The send queue: "12 at once, 10-second timeout"

**Verdict: Wrong as written.** These are two separate mechanisms, and the queue may not even be on.

- **What we thought:** one queue sends at most 12 messages at once and each times out after 10 s.
- **What the code does:**
  - **The 10-second timeout belongs to each HTTP request.** It starts when the request actually goes out, not when it joins the queue. It always applies.
  - **The queue (`3AlX`) is only used when the server turns it on.** The shipped default is off. When off, messages are sent directly with no queue and no queue-level retry.
  - **When on, it allows 13 at once, not 12.** It checks "running ≤ 12" before starting another. And there is one queue per server domain, so 1:1 and group sends each have their own.
  - **The queue has its own deadline, 30 minutes by default.** That clock starts when a message joins the queue and keeps running across retries. When it runs out, the message fails as a timeout.
  - **The line is first-in, first-out, with no size limit.** Normal messages always go before low-priority ones, and retries are low priority.
- **Why it matters:** "12 per app" is the wrong mental model. The real limits depend on a server flag we cannot see.

<toggle heading="h4">
Evidence

- `fBUP._post` sets `timeout: 1e4`. The HTTP client `iNuq.request` creates the request when called and rejects with `ERR_CONNECTION_TIMED_OUT` or `ERR_CONNECTION_TIMED_OUT_SENT`.
- `fBUP` uses the queue only if a retry config is passed **and** `retryConfig.setting_feature` is on. Shipped default (`NDmK`): `setting_feature: 0`, `time_retry_default: 18e5` (30 min), `time_retry_long: 864e5` (24 h), `max_retry_count: 2`.
- `3AlX` line 262: `while (this._running.length <= this.maxConcurrent)`.
- `3AlX` line 372: `new u(12, …)` per domain (`extractDomain(url)`).
- `3AlX` lines 296-308: `_timeoutTimer` is set in `_enqueue`, once, and calls `cancel(..., "ERR_CONNECTION_TIMED_OUT")`.
- `push` + `shift` = first-in, first-out. Network-check list uses `pop()`. No length check anywhere.
</toggle>

### 4. Can two messages to the same chat overtake each other?

**Verdict: Confirmed, yes.**

- **What the code does:** nothing serialises sends per conversation. The queue is per server domain, and each send starts its own chain. A retried message re-enters at low priority, behind messages sent after it. Encrypted chats hold messages only while a session is being set up, then release them.
- **Example:** you send "A" then "B". "A" times out and is retried 30 seconds later. "B" was accepted in the meantime, so the server stores B before A.

<toggle heading="h4">
Evidence

- `Em8I` creates `ne = Promise.resolve(n)` fresh for every message.
- `3AlX` retries call `enqueueLowPriority`.
- `GpwQ._addToQueue` holds messages per user only "until target userId done init progress".
</toggle>

### 5. The ghost "sending" row

**Verdict: Partly guarded.** The common race is handled. A narrow one remains, and nothing cleans up afterwards.

- **What we thought:** the success step's DELETE might reach the database before the temporary INSERT, leaving a stuck row.
- **What the code does:**
  - Both writes go to the database process over the same ordered channel.
  - The temporary save first looks up the conversation, so it can start late. To cover this, the success step **cancels the pending save** ("arrived"). If the save has not started, it is skipped.
  - If the save already started, the delete can still win. Whether the database process always runs requests in arrival order depends on its connection pool, which we did not trace.
  - **There is a startup clean-up.** Corrected 13 Nov (later): there is a clean-up at startup. Two seconds after the chat view starts, the app loads its list of sends that were still in flight (kept in `localStorage`, at most 1000 entries, 24 hours) and looks each one up by client id. If only the "sending" row is there, it sends the message again with the same client id. If a finished row is there too, it deletes the leftover "sending" row. A row whose temporary save failed is not in the list, so it is not covered.
  - **The chat view hides duplicates.** When it loads both the ghost and the real message, it keeps the real one (matched by client id and sender).
- **Why it matters:** a ghost is rare and usually invisible, but it can survive forever in the file.

<toggle heading="h4">
Evidence

- `Em8I`: `new AbortController()`, its signal is passed as `abortSignal` to `addLocalMessage`. `_sentMessage` calls `a.abort("arrived")`.
- `XS0u.addLocalMessage` waits on `getConvById`, then checks `abortSignal.aborted` before `runTransactionV2([Core.Message], delete? + insert)`.
- Startup clean-up: main view (`iKSP`) runs `setTimeout(() => this.chatController._retryOldMessages(), 2e3)`. `Em8I._retryOldMessages` calls the in-flight tracker (`FQUQ`) `getSendingMsgs()`, which reads `localStorage` key `sm_tl` and runs `doubleCheckDBMsg` (2 rows by `cliMsgIdIndex`; status 10 is `MSG_LOCAL`). Limits in `NDmK`: `limit_sending_msg: 1e3`, `limit_sending_time: 864e5`. The tracker is filled by `onSendMessage`, called only after `addLocalMessage` succeeds.
- `MPLC` dedupes by `getShortKey` = `cliMsgId_fromUid` and prefers the non-local row.
- The database process uses `generic-pool`. Connections per file were not traced.
</toggle>

### 6. Retries

**Verdict: Confirmed, with conditions.**

- **Error 112 ("try later"):** retried once, 30 seconds later, with the same message and client id. Only for text, photo, sticker and link, and only when a server flag allows it. A newer retry system, also flag-controlled, treats 112 the same way (30 s).
- **Timeouts:** retried with the same client id and the same request body, but **only if the request never left the machine**. If it timed out after being sent, the app does not retry, because the server may already have it. Waits grow by 30 seconds each time.
- **Still unknown:** whether the server drops duplicates by client id.

<toggle heading="h4">
Evidence

- `dThN.sendMsgObject`: `112 === s.error_code` with `retry_err_unknown_exception` and not already a retry → `setTimeout(() => this.sendMsgObject(e, …, !0, …), 3e4)`.
- `hKna`: `RETRY_LATER_ERROR_CODE: [112]` with `delay: 3e4`. `CONNECTION_TIMED_OUT_ERROR_CODE: ["ERR_CONNECTION_TIMED_OUT"]` with `delay: 3e4, fibo: 1`. `…_SENT` is not in any retry group.
- `fBUP._postSendMsg` sets `id = clientId`. The queue re-enqueues the same config object.
</toggle>

## What we would do differently in our chat app

This section is opinion, not a finding.

- **Keep messages in order per conversation.** Give each chat its own send lane, or attach a client sequence number the server sorts by. The cost: one slow message holds up the rest of that chat.
- **Make success one update, not delete + insert.** Update the row found by client id inside one transaction. The ghost row cannot happen then.
- **Resend on startup from the database, not from a side list.** Zalo keeps its in-flight list in `localStorage`, apart from the rows. Our outbox table is the list, so a send can never be in one and missing from the other.
- **Make the server deduplicate by client id.** Then every timeout can be retried safely, not just the ones that never left.
- **Move encryption to a worker** if we support large groups.

## Still unknown

- Whether the server turns the send queue on. Settle with a captured config response or a debug log of `retryConfig`.
- Whether the server deduplicates by client id. Settle by sending the same request twice in a test account.
- Whether the database process runs requests in arrival order. Settle by tracing its connection pool size per file.
- Whether the hidden "shared-worker" window ever sends messages. Settle with a runtime log.

## Corrections to earlier pages

- <b>Zalo PC: Messaging Design Trade-offs</b> says "at most 12 concurrent sends" and treats the 10 s timeout as part of the queue. It should say 13 per server domain, only when the server enables the queue, and that 10 s is per HTTP request.
- The same page lists the ghost-row sweeper as unresolved. It is now: a startup clean-up exists (it resends messages that were still sending and deletes leftover rows), the abort guard covers most cases, and the chat view hides duplicates. An earlier version of this page said no sweeper exists; that was wrong.
