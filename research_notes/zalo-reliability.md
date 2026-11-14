<callout icon="🔎" color="gray_bg">
Checked on 13 Nov 2026 against <b>Zalo for macOS 26.11.10 (build 26.11.10.3400)</b>, the copy installed in /Applications. Its <code>app.asar</code> hash matches the one recorded by the earlier pages, so all Zalo pages in this hub describe the same build. Code was read statically: nothing was run, no traffic was captured, and no database, message or key was opened. The asar inventory and module splitting used the local <b>rea</b> checkout (the reverse-engineering CLI), which is <b>rea 6.8.0</b>, built 29 Oct 2026, before this research began. The evidence notes did not record the rea version, so 6.8.0 is inferred from that build date. Every finding was confirmed by reading the code directly, not taken from rea's output. This page brings together the reliability findings from <mention url="https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c"/>, <mention url="https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e"/> and <mention url="https://app.notion.com/p/417c53c1d44c81f4a608f463508638fd"/>, and re-checks the key lines in the installed build. Repo copy: <code>research_notes/zalo-reliability.md</code>.
</callout>

<table-of-contents />

## The short version

- <b>Zalo PC prefers "never get stuck" to "never lose a message".</b> If saving an incoming batch fails 3 times (1 s apart), the app drops it and still moves its "read up to here" marker forward, so the server does not send it again.
- <b>"Delivered" means "this PC received it", not "this PC saved it".</b> The delivered receipt goes out next to the database write and does not wait for it. A dropped batch can show "delivered" to the sender and never appear on this PC.
- <b>Duplicates are handled well.</b> Retries reuse the same client id, incoming copies are matched by sender + client id, and the smaller server id wins. The weak spot is that the match list lives in memory, so it is empty after a restart.
- <b>No one guarantees order.</b> Sends to the same chat are not queued one after another, and a retried message goes behind newer ones. On screen, order is rebuilt from timestamps on each device, so two members can see a different order.
- <b>Missing history is filled from your phone, not from the server</b>, and only after specific events (queue overflow, first login, database corruption, device change). A batch the PC dropped is not one of them.
- <b>Groups have extra gaps.</b> Messages for a group this PC does not know yet are dropped. Encrypted group messages have no recovery copy. "Seen by" is turned off above 20 members.

## How a message travels, in plain words

<b>Sending.</b> You press send. The bubble appears at once with a "sending" status, a temporary row is saved, and the HTTP request goes out. These run side by side. When the server answers, the app swaps the temporary row for the real one under the server's id. If the request fails with "try later" (error 112), the app tries once more after 30 s. If it timed out <i>before</i> leaving the computer, the app retries with the same client id. If it timed out <i>after</i> leaving, the app does not retry, because the server may already have it.

<b>Receiving.</b> The server pushes messages over the WebSocket, or tells the app "you have messages" and the app fetches them. The app removes copies it has already seen, groups the rest by chat, and saves each chat's batch. All chats share one save queue that handles one batch at a time. At the same moment it sends "delivered" back to the server.

<b>Saving progress.</b> The app keeps a cursor: the last server event it has fully handled. It moves the cursor only after every chat in that event is saved, and only to the lowest unfinished event. This is how the app avoids skipping anything on a reconnect, with one exception (below).

<b>Repairing.</b> When the app knows it missed something (the server says its queue for you overflowed, or the local database was corrupt), it records a missing time range and later pulls those messages from your phone. A corrupt chat message file is deleted silently and refilled; a corrupt core file (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState) deletes all of those together and forces a restart (see <code>zalo-db-broken-at-startup.md</code>).

## Scorecard

| Guarantee | Zalo PC | Main reason |
| --- | --- | --- |
| A sent message reaches the server | <b>Mostly</b> | Retries are limited and safe. A timeout after the request left is not retried, so the message stays failed until you resend it |
| A received message is saved on this PC | <b>Mostly, not always</b> | After 3 failed writes the batch is dropped and the cursor moves on |
| No duplicate on screen | <b>Yes</b> | Same client id on retry; incoming copies matched by sender + client id; the chat view hides a leftover local copy |
| No duplicate in the database | <b>Mostly</b> | The match list is in memory. After a restart, only the database's "replace on same id" protects you |
| Same order for every member | <b>No</b> | Sends are not queued per chat; order on screen comes from timestamps on each device |
| "Delivered" tick means the message is safe | <b>No</b> | The receipt is sent before the save finishes |
| Unread counts, previews and the chat list match the messages | <b>Usually</b> | They are written separately, not in the same transaction as the message |
| Lost history comes back | <b>Sometimes</b> | Only after specific events, and only from the phone |

## What we checked

### 1. Can a sent message be lost?

<b>Verdict: Partly guarded.</b>

- <b>What we thought:</b> the client retries until the message is sent.
- <b>What the code does:</b> two kinds of failure are retried, both with the same client id. "Try later" (error 112) is retried once after 30 s, and only when a server flag allows it. A timeout is retried only if the request never left the computer, with 30 s more wait each time. A timeout after the request left is not retried. The message stays "failed" and the user has to press resend.
- <b>Ghost row:</b> a successful send cancels the pending temporary save if it has not started. If it has started, a leftover "sending" row can stay in the file. At startup the app resends messages that were still sending (same client id, under 24 hours old) and deletes leftover rows; the chat view also hides them when the real message is loaded. (Corrected 13 Nov, later: this page first said nothing cleans them up.)
- <b>Why it matters:</b> the "never retry after it left" rule avoids duplicates, but only because the server is not trusted to remove duplicates by client id. If our server does remove them, our client can retry every timeout safely.

<toggle heading="h4">
Evidence

- Send service (<code>dThN</code>): <code>112 === s.error_code</code> → <code>setTimeout(() => this.sendMsgObject(e, …, !0, …), 3e4)</code>.
- Retry config (<code>hKna</code>): <code>RETRY_LATER_ERROR_CODE: [112]</code> with <code>delay: 3e4</code>; <code>CONNECTION_TIMED_OUT_ERROR_CODE</code> with <code>delay: 3e4, fibo: 1</code>. The "timed out after sent" code is in no retry group.
- Chat window (<code>Em8I</code>): <code>a.abort("arrived")</code> cancels the temporary save. Startup resend: <code>iKSP</code> calls <code>_retryOldMessages()</code> after 2 s; the in-flight tracker (<code>FQUQ</code>) reads <code>localStorage</code> key <code>sm_tl</code> and checks each client id in the database (<code>doubleCheckDBMsg</code>).
- Re-checked in 26.11.10.3400: <code>RETRY_LATER_ERROR_CODE</code>, <code>abort("arrived")</code> both present.
- Full write-up: <mention url="https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c"/>.
</toggle>

### 2. Can a received message be lost?

<b>Verdict: Yes, in three narrow cases.</b>

- <b>What we thought:</b> the cursor only moves after the message is saved, so nothing is skipped.
- <b>What the code does:</b>
  - <b>Write keeps failing.</b> The storage layer (<code>XS0u</code>) tries to save a chat's batch up to 3 times, 1 s apart. After the third failure it logs "discard list msg", <b>marks the batch as done anyway</b>, and the cursor moves past it. The server will not resend it.
  - <b>Unknown group.</b> A message for a group that is not yet in this PC's group list is skipped before saving. This can happen right after you are added to a group.
  - <b>Partial phone import.</b> When history is pulled from the phone, a batch only counts as failed if the whole insert fails. Single rows that fail are logged, and the range is still marked done.
- <b>Example:</b> the chat's database file is locked by a long write. Three attempts fail within 3 seconds. The sender already sees "delivered". The message never appears on this PC, and nothing schedules a repair.
- <b>Why it matters:</b> Zalo chose that one broken chat file must not block every other chat. The cost is silent loss on that device. We can keep the first property without the second: record the dropped range and repair it later.

<toggle heading="h4">
Evidence

- <code>XS0u.setMessage</code>: retries <code>polling_conf.retry_set_message</code> (shipped default <code>retry_set_message:3</code> in <code>NDmK</code>), 1 s apart. On final failure logs <code>discard list msg</code>, then <code>_successWriteData(saveActionId)</code>.
- Cursor (<code>1iR4</code>): <code>queueIds.saveData(id)</code> saves only the lowest outstanding id; fallback log <code>Bug happend save max done id</code>.
- Message processor (<code>dThN._processChatMessages</code>): skips when <code>s.isGroup && getGroupByIdSync(msgKey) == null</code>.
- Phone import (<code>CdmT</code>): only <code>INSERT_FAILED</code> sets <code>batchLost</code>; partial <code>fail</code> ids are logged. Log <code>insert failed, range kept</code> only for whole-batch failure.
- Re-checked in 26.11.10.3400: <code>discard list msg</code>, <code>retry_set_message:3</code>, <code>getGroupByIdSync</code>, <code>insert failed, range kept</code>, <code>Bug happend save max done id</code> all present.
</toggle>

### 3. Does "delivered" mean the message is safe?

<b>Verdict: No. It means "received", not "saved".</b>

- <b>What the code does:</b> for each chat in an incoming batch, the processor starts the save and sends the delivered receipt in the same step. The receipt does not wait for the save. Receipts go over HTTP, not the WebSocket. Delivered is retried twice; seen is not retried by the request itself, but a separate queue can resend it when a flag is on.
- Messages pulled from the phone or from the "missed messages" queue are never acknowledged as delivered.
- In groups above 20 members (the shipped default) and in communities, the app does not work out "seen by" at all.
- <b>Why it matters:</b> combined with check 2, the sender's tick can be wrong. For us: send delivered only after the row is committed.

<toggle heading="h4">
Evidence

- <code>dThN._processChatMessages</code>: <code>sendDelivered(...)</code> is called right after <code>storage.addMessages(...)</code> is scheduled, not in its <code>.then</code>. Candidate gate requires <code>fromPolling || src === MSG_SRC.SOCKET</code>.
- HTTP client (<code>fBUP</code>): <code>/api/message/delivered(v2)</code> and <code>/api/group/delivered(v2)</code> with retry 2; <code>/api/message/seen(v2)</code> and <code>/api/group/seen(v2)</code> with retry 0.
- Receipt store (<code>RZHG.getMessageStatus</code>): returns early when <code>totalMember > max_member_group_show_seen</code>; default <code>max_member_group_show_seen:20</code>, re-checked present.
</toggle>

### 4. Can a message show up twice?

<b>Verdict: Rarely. Well guarded while the app runs, weaker across restarts.</b>

- <b>What the code does:</b> each message carries a client id picked by the sender. Incoming messages are matched on "sender + client id". If the same message arrives twice with two different server ids (for example once over the socket and once by polling), the <b>smaller</b> server id wins and the stored row is renamed to it. Live messages are written with "replace if the id already exists". The chat view also hides a leftover local copy when the real one is loaded.
- <b>The gap:</b> the list used for matching is in memory. After a restart, a copy with a <i>different</i> server id could become a second row. Whether the check also looks in the database was not traced.
- <b>Why it matters:</b> the idea (client id as the idempotency key, enforced in one place) is right. We should enforce it in the database with a unique key on (conversation, sender, client id), not in memory.

<toggle heading="h4">
Evidence

- <code>XS0u._addMessages</code>: key <code>uidFrom + "_" + cliMsgId</code> via <code>checkDuplicate</code>; smaller id kept, <code>updateMsgId(newMsg, oldMsgId, convId)</code>; buffer filled by <code>addMsgToCheckDupBuffer</code>.
- Live write: <code>Core.Message.insertMulti(msgs, {partition: convId, replace: true})</code>.
- Chat view (<code>MPLC</code>): dedupes by <code>cliMsgId_fromUid</code> and prefers the non-local row.
</toggle>

### 5. Do all members see the same order?

<b>Verdict: No.</b>

- <b>On the way out:</b> each send runs on its own. Two messages to the same chat can be in flight together, and a retry joins the back of the queue. Send "A" then "B"; if A is retried 30 s later, the server stores B first.
- <b>On the way in:</b> each incoming batch is sorted by timestamp, then by message id. Your own messages keep your local send time if the server's time is within 2 minutes, and other people's messages are nudged by 1 ms to sit below yours. Because each device does this with its own clock, two members can disagree (case 3 on the message-time page).
- <b>Saving:</b> one save queue for all chats keeps each chat's batches in arrival order, at the cost of one slow chat holding up the others.
- <b>Why it matters:</b> "same order for everyone" needs one number from the server. Our backend already assigns a per-conversation <code>seq</code>.

<toggle heading="h4">
Evidence

- <code>Em8I</code>: a fresh <code>Promise.resolve(n)</code> chain per message; queue retries call <code>enqueueLowPriority</code>.
- <code>XS0u._addMessages</code> (re-checked in 26.11.10.3400): after the local/server time swap, <code>n.sort((e,t)=>e.ts!=t.ts?Number(e.ts)-Number(t.ts):ke.MessageIdComparator.compare(e.msgId,t.msgId))</code>, before the batch is saved.
- One queue: <code>__queueAddMessages</code> with <code>messageQueueBusy</code>.
- Full write-up: <mention url="https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e"/>.
</toggle>

### 6. What happens if the app crashes mid-write?

<b>Verdict: Each store recovers on its own; they are not kept in step.</b>

- <b>What the code does:</b> next to the message row, the app writes the conversation row, unread counts, mention notifications, previews and media, each separately. Messages live in one database file per chat; the conversation list is in another file, so they cannot share one transaction.
- <b>What drifts:</b> an unread badge that counts a message that was dropped; a chat preview pointing at a missing message; a "delivered/seen" status in the message row that differs from the per-member receipt record. Unread counting ignores any message older than the last one it counted.
- <b>One strong spot:</b> for 1:1 encrypted chats, the decryption key update and an encrypted copy of the plain text are saved in one transaction (shipped on by default). If the app crashes before the message row is written, the text can still be recovered. Group encrypted chats do not get this copy.
- <b>Why it matters:</b> for us, compute unread counts and previews from the message table, or update them in the same transaction as the message.

<toggle heading="h4">
Evidence

- <code>XS0u._addMessages</code> starts <code>convInfoDataManager.onReceiveNewMessages</code>, <code>unreadDataManager.onReceiveNewMessages</code>, <code>addNotifications</code>, <code>receiveMediaFromMessage</code> independently of <code>setMessage</code>.
- Unread manager (<code>3OF5</code>): handles a batch only if <code>lastProcessMsgId < newestMsgId</code>.
- E2EE (<code>GpwQ</code>): <code>addSessionE2eeWithBackup</code> = <code>runTransactionV2([E2eeSession, E2eeDeciphered])</code>, only when <code>!isGroup</code>. Default <code>backup_deciphered:!0</code>, re-checked present.
</toggle>

### 7. How does missing history come back?

<b>Verdict: From the phone, for a fixed list of reasons.</b>

- <b>What the code does:</b> the app records missing ranges (chat, from-time, to-time, reason) for first login, encryption device change, server queue overflow, database corruption, first sync and full resync. It pulls those messages from your phone and inserts them with "do not overwrite", so live data always wins.
- <b>The gap:</b> a batch dropped in check 2 does not create a range. No link from "discard" to "missing range" was found. If the phone is offline, nothing is repaired; whether ranges expire is unknown.
- <b>Why it matters:</b> Zalo keeps server storage small by treating the phone as the source of history. We store history on the server, so our repair can be simpler: the client asks the server for everything after its last <code>seq</code>.

<toggle heading="h4">
Evidence

- Range table <code>Sync.missing_message_range</code>; reasons include <code>overflow_queue</code> (re-checked present). Overflow from <code>fdn9.__gotData</code> → <code>QUEUE_OVERFLOW</code>.
- Import chain: <code>CdmT</code> → worker route <code>IMPORT_MESSAGE = 10</code> → <code>Cv+n</code> → <code>gogR</code> → <code>insertMulti({partition, replace:false, optimized:true})</code>.
</toggle>

## What we would do differently in our chat app

<callout icon="💭" color="yellow_bg">
This section is opinion, not a finding.
</callout>

- <b>Order by the server's per-conversation </b><b><code>seq</code></b>, not timestamps. One number, the same on every screen.
- <b>Send "delivered" only after the row is committed.</b> A few milliseconds slower, and the tick is always true.
- <b>Never move the cursor past a batch we failed to save without writing it down.</b> Record the gap, back off, and refetch from the server by <code>seq</code>.
- <b>Make the server remove duplicates by (conversation, sender, client id)</b> with a unique key. Then every timeout can be retried safely.
- <b>One outbox per conversation</b> on the client, so a retry cannot jump behind newer messages.
- <b>Swap the temporary row for the real one in a single update</b>, and on startup mark rows stuck as "sending" for more than a few minutes as "failed".
- <b>Measure it:</b> sends still "sending" after 30 s; dropped batches (should be 0); gaps repaired by <code>seq</code>; duplicates rejected by client id.

## Still unknown

- Whether the server removes duplicates by client id. Settle by sending the same request twice from a test account.
- How often the "discard" path happens in practice. Settle with the app's own log (<code>discard list msg</code>) on a test machine under load.
- Whether the duplicate check also looks in the database after a restart. Settle by tracing <code>checkDuplicate</code>.
- How a message dropped for an unknown group gets back. Settle by adding a test account to a group while its PC app is busy.
- Which remote flags are on for real accounts (112 retry, receipt queue, seen retry). Settle with one captured config response.
- Whether the stored row keeps your local time or the server's after the swap. The swap happens before the batch is saved, so <b>likely</b> the local time with <code>serverTs</code> beside it; the conversion into the saved rows was not traced line by line.

## Corrections to earlier pages

- <mention url="https://app.notion.com/p/417c53c1d44c81f4a608f463508638fd"/> (receive path, group section) says the client "does not reorder by timestamp" for plain messages. <b>Wrong for the storage layer:</b> each incoming batch is sorted by time, then message id, before it is saved (see check 5). The processor before it does not reorder, which is probably what that line meant.
- <mention url="https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e"/>: every claim re-checked against the installed build and still holds. Its "still unknown" item about the stored time is now <b>likely</b> settled (see above).
- "Database corruption" as a gap reason (this page, checks 2 and 7): the per-chat file layout limits the damage only for message files. A corrupt core file wipes every FULL-impact database and restarts the app (corrected 14 Nov 2026, <code>zalo-db-broken-at-startup.md</code>).
- The evidence notes record the Zalo version but not the rea version. Add "rea 6.8.0" to them.
