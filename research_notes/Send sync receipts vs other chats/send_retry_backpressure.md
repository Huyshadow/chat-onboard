# PAGE 3 (Send, sync, receipts): retry, ACK, ids, offline UX, backpressure, persistence, small-group fan-out vs other chat apps

Scope: points 1, 4, 8, 9, 10, 11, 13 of the design check. Zalo PC 26.11.10 (static reading, `research_notes/zalo-*.md`) is the reference. Telegram Desktop 7.4.4 was read from the local clone `/Users/lap15231/Desktop/Onboarding_Project/tdesktop-v7.4.4/Telegram/SourceFiles` (shortened `tdesktop/` below). tdlib, Signal-Android, Signal-Server and matrix-js-sdk were read from `main` / `develop` on GitHub on 2026-12-14. Our client state is from `research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md` and `2026-11-18-outbox-sync-failure-cases.md`.

Evidence limits: iMessage, Messenger, LINE (client) and WhatsApp (client) are closed source. For them I found almost nothing first-hand. They are marked as gaps rather than guessed. I did not see the text of our PAGE 3 diagram, so each "our choice" below is the choice as stated in the task.

Legend. Zalo match: Yes / Partly / No. Verdict: standard / unusual / risky.

---

## 1. Send retry backoff "1, 2, 5, 10 s, 5th fail -> failed" (bounded) vs open-ended exponential retry

### Takeaway
Bounded retry that ends in a visible "failed + Retry" row is standard and matches Zalo (bounded, failed row, manual resend). The unusual part is the schedule itself. Telegram and Signal retry for a long time or until a lifespan ends (Signal: unlimited attempts, 1 day), not 5 attempts in about 18 s. The real risk: if offline time consumes attempts, a short offline spell turns every pending bubble into "failed". Signal avoids this with a network constraint, and our own 18 Nov note already says "don't mark failed while offline".

### Cited Findings
- Zalo send: error 112 ("try later") gets exactly one retry after 30 s. A timeout retries only if the request never left the machine, with waits growing 30 s per attempt (Fibonacci flag). The "timed out after sent" case is never retried. The result is a `MSG_FAIL` row plus a Retry button. The 10 s limit is per HTTP request. — `research_notes/zalo-send-verification.md` §6, `zalo-reliability.md` check 1, `2026-11-17-zalo-queues.md` §1.3-1.4
- Zalo's optional retry queue (13 at once per domain, `max_retry_count: 2`, 30 min window, 24 h for old messages) is OFF in shipped defaults (`setting_feature: 0`). The only always-on durable resend is the `sm_tl` in-flight list, replayed 2 s after the chat view mounts (entries under 24 h, same client id). — `2026-11-17-zalo-queues.md` §1.1, §1.3
- Our client today: no attempt cap and no time limit. `state='failed'` is set only on a terminal refusal or failed upload. Retryable refusals resend the whole window after a backoff. Zalo shows "failed" after about 30 s. — `2026-11-17-send-flow-client-id-outbox-dev-seq.md` §5 (engine.ts:441-462)
- Telegram Desktop: MTProto retries silently and without a cap. `code < 0 || code >= 500` retries with a delay that starts at 1 s and doubles until it passes 60 s (`secs = (it->second > 60) ? it->second : (it->second *= 2)`). `FLOOD_WAIT_n` waits n s. `SLOWMODE_WAIT_n` waits only if n < 3. Nothing reaches the UI as "failed" except a final RPC error. Offline, a message stays "sending" while the process lives. — `tdesktop/mtproto/mtp_instance.cpp` (onErrorDefault, ~1580-1625); `research_notes/2026-11-19-telegram-desktop/send-flow.md` §4
- Telegram Desktop keeps no resend button for normal chats. A failed text is turned back into a draft, or the bubble keeps the clock icon and can only be deleted. Pending and failed items are not persisted. — `send-flow.md` §4-5 (apiwrap.cpp:4986-5021)
- tdlib: `NetQueryDelayer` handles `FLOOD_WAIT`, `SLOWMODE_WAIT` and code 500. With no server hint, the wait starts at 1 s and doubles until it reaches 60 s (`next_timeout_ *= 2` while `< 60`). A server hint is clamped to 1 s..14 days. When `total_timeout_` passes `total_timeout_limit_`, the query fails with synthetic code 429 "Too Many Requests: retry after N". — [NetQueryDelayer.cpp](https://github.com/tdlib/td/blob/master/td/telegram/net/NetQueryDelayer.cpp)
- tdlib turns that failure into a message state `messageSendingStateFailed{error, can_retry, retry_after}`. `can_resend_message` is true for code 429 and a few listed 400 errors, and `try_resend_at = now + retry_after`. `resend_messages` rejects a resend before that time. — [MessagesManager.cpp `get_message_sending_state_object`, `can_resend_message`, `on_send_message_fail`](https://github.com/tdlib/td/blob/master/td/telegram/MessagesManager.cpp)
- Signal-Android send jobs (`IndividualSendJobV2`, `PushGroupSendJob`): `setLifespan(1 day)`, `setMaxAttempts(UNLIMITED)`, and `NetworkConstraint` + `SealedSenderConstraint`. On exhaustion `onFailure()` calls `markAsSentFailed(messageId)`. — [IndividualSendJobV2.kt](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/IndividualSendJobV2.kt), [PushGroupSendJob.java:102-103, 290](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushGroupSendJob.java)
- Signal backoff: `2^min(attempt,30) * 1000 ms`, capped by the remote-config `defaultMaxBackoff` (default 60 s), times jitter in [0.75, 1.25]. `onShouldRetry`: IOException, RetryLater and ProofRequired retry; ServerRejected, NotPushRegistered and InvalidPreKey do not. — [BackoffUtil.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobmanager/impl/BackoffUtil.java), [RemoteConfig.kt `defaultMaxBackoff`](https://github.com/signalapp/Signal-Android/blob/main/lib/remote-config/src/main/java/org/signal/remoteconfig/RemoteConfig.kt), [PushSendJob.kt:210-222](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushSendJob.kt)
- Signal jobs are stored in SQLite and re-run after a restart. A retry updates the stored attempt count and backoff. A terminal failure deletes the job and every dependent job in one call. — [JobController.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobmanager/JobController.java)
- Matrix (matrix-js-sdk) default send retry: up to 4 retries with `1000 * 2^attempts` ms, which is 2, 4, 8 and 16 s. At `attempts > 4` it returns `-1` ("give up"). A 429 uses the server-given wait. Other 4xx errors, aborts and `M_TOO_LARGE` do not retry. — [http-api/utils.ts `calculateRetryBackoff`](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/http-api/utils.ts), [scheduler.ts](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/scheduler.ts)
- Matrix scheduler queues messages per room (`message:<roomId>`). A failed head event blocks the rest while retries run. When the algorithm returns `-1`, `clearQueue` rejects that event and every event behind it in the room. — [scheduler.ts `QUEUE_MESSAGES`, `processQueue`](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/scheduler.ts)
- WhatsApp: the clock icon "means the message hasn't been sent yet. This could be due to connectivity issues." The help text gives no timeout and no automatic "failed" state. — [WhatsApp Help: Can't send or receive messages](https://faq.whatsapp.com/5155925751185676/)

### Inferences
- Match with Zalo: **Yes** on shape (bounded, then a failed row with manual Retry). **No** on schedule (Zalo: 1 retry at 30 s, or 30 s x attempt). Verdict for bounded-ness: **standard**. Verdict for "5 tries in about 18 s, with offline attempts counted": **risky**.
- Closest peers are Matrix (4 retries over 2+4+8+16 = 30 s, then give up and fail the rest of the room) and Zalo (one retry). Telegram, Signal and WhatsApp keep trying much longer. Their rule: a transient failure never becomes a visible failure until a lifespan ends, and offline time does not count.
- Make a permanent "failed" depend on time awake and online, not on an attempt count. Signal does this with `NetworkConstraint` and a 1-day lifespan. Zalo starts its 30 min / 24 h window at enqueue.
- Add jitter (Signal uses +/-25%). A fixed 1, 2, 5, 10 s after a server blip makes all clients retry together. Honor any server `retry_after` ahead of the local schedule (see point 4).
- After the bound, keep the row and show Retry/Discard (all of Zalo, tdlib and Signal do). Our own 17 Nov note already proposes this.
- Matrix's "failure clears the queue behind it" is the order-preserving answer. Ours keeps a failed bubble in place and lets later ones go (rule 8 of the batching proposal), which is closer to Zalo and Telegram.

### Gaps
- The exact meaning of "5th fail" in our spec: does it count only server-reached failures, or timeouts and offline too? Not visible to me.
- WhatsApp, iMessage, LINE and Messenger client retry schedules and give-up times: no first-party source found.

---

## 4. ACK_BATCH: per-item `ok | dup | rejected`, plus batch-level `rate_limited | retry`

### Takeaway
Per-item status with "dup returns the original result" is the right idempotency model (it is Matrix's). The batch-level status is also standard, but every comparable system attaches a wait value (`FLOOD_WAIT_X`, `Retry-After`, `retry_after`). Zalo has no per-message batch send at all (one HTTP POST per message). Its only batches are receipts and reactions, so ACK_BATCH is new relative to Zalo, not a copy.

### Cited Findings
- Zalo send: one HTTP POST per message. The reply carries the server message id and the client swaps the temp row for it. Error 112 is the only "try later" signal. — `zalo-send-verification.md` §6
- Zalo batches only side traffic. Delivered/seen receipts: FIFO, 1 in flight, 150 ms apart, up to 50 per request, memory only, failure logged and not retried. Reactions: batch up to 10 within 300 ms, extras dropped, 1 retry. — `2026-11-17-zalo-queues.md` §2.7 (wYG4), §1.7 (WK05)
- Zalo has no evidence of per-item server statuses. Whether the server dedupes by client id is unknown to the notes ("settle by sending twice"). — `zalo-reliability.md` "Still unknown"
- Telegram: `msgs_ack` is a transport ack for content-related messages. The server resends unacked content on reconnect. The real send result is the `rpc_result` carrying `updateMessageID{id, random_id}` or `updateShortSentMessage`. — [MTProto description, content-related message](https://core.telegram.org/mtproto/description#content-related-message); `send-flow.md` §1
- Telegram: `random_id` is a "Unique client message ID required to prevent message resending". `RANDOM_ID_DUPLICATE` (500) is "You provided a random ID that was already used". — [messages.sendMessage](https://core.telegram.org/method/messages.sendMessage). tdesktop never handles that string. A resend reuses the same serialized request, so the same `random_id`. — `send-flow.md` §4
- Telegram rate limit: HTTP-like 420 `FLOOD_WAIT_X` ("A wait of X seconds is required"). Slowmode: `SLOWMODE_WAIT_X`. It is per request, not per item, and the docs state no retry logic beyond the wait. — [Errors](https://core.telegram.org/api/errors)
- tdesktop: `FLOOD_WAIT_n` and `FLOOD_PREMIUM_WAIT_n` delay the request n s and resend it automatically. `SLOWMODE_WAIT_n` does the same when n < 3. — `tdesktop/mtproto/mtp_instance.cpp` (~1580-1625)
- Matrix: `PUT /rooms/{roomId}/send/{eventType}/{txnId}`. "The purpose of the transaction ID is to allow the homeserver to distinguish a new request from a retransmission". A retransmission returns the same response as the original (200 with the original `event_id`). Scope is a single device and endpoint. — [Client-Server API, transaction identifiers](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers)
- Matrix rate limits: 429 `M_LIMIT_EXCEEDED`, servers SHOULD send `Retry-After`. `retry_after_ms` in the body is deprecated. — [Client-Server API, rate limiting](https://spec.matrix.org/latest/client-server-api/#rate-limiting)
- Slack: HTTP 429 with a `Retry-After` header (seconds). Other methods and other workspaces are unaffected. `chat.postMessage` is about 1 message per second per channel with short bursts allowed. — [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits)
- Discord: 429 body `{message, retry_after, global}`. Headers `X-RateLimit-Limit/Remaining/Bucket`. Per-route buckets, a global 50 requests/s per bot, and a ban for 10,000 invalid (401/403/429) requests per 10 min. — [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)
- Discord dedupe: `nonce` (up to 25 chars) with `enforce_nonce`. If another message from the same author has that nonce "in the past few minutes", the existing message is returned and nothing new is created. — [Discord Message resource](https://docs.discord.com/developers/resources/message)
- Signal: a server rate limit becomes `RetryLaterException(retryAfter)`. For group sends, per-recipient rate-limit failures are collected and the job retries with the largest `retryAfter`. `ProofRequiredException` retries after a challenge. — [PushGroupSendJob.java:552-562](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushGroupSendJob.java), [PushSendJob.kt:210-222](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushSendJob.kt)
- LINE Messaging API (the bot API, not the chat client): `X-Line-Retry-Key` makes a retry idempotent. A 5xx or timeout "may still have been delivered". Only a few endpoints are retryable. — [LINE retrying API requests](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)
- Our design (from our own notes): `dev_seq` and `out_of_order` replies are already retryable. `rate_limited` and `retry` are retryable in `adapters/server/engine.ts:54`. The server dedupes on `(user, device, client_msg_id)` before the `dev_seq` check. — `2026-11-17-send-flow-client-id-outbox-dev-seq.md` §4

### Inferences
- `dup` is **standard**, and better than Telegram's `RANDOM_ID_DUPLICATE` (an error, code 500) because it is not an error to the client. `dup` must carry the original `seq` and server id, as Matrix returns the original `event_id`. Otherwise the client cannot finish the bubble.
- Per-item `rejected` with a reason: **standard** (Telegram and Matrix reject per request, Signal per recipient). Ours is finer-grained, with no peer doing it per message in a batch except Signal's per-recipient results.
- Batch-level `rate_limited`: **standard** only with a `retry_after_ms`. Without it, clients will guess, and the 1, 2, 5, 10 s schedule from point 1 is a guess. Verdict: **risky if the field is missing**, otherwise standard. Check whether the spec has it.
- The meaning of batch-level status when some items were committed must be explicit. Telegram, Matrix, Slack and Discord all rate-limit a whole request atomically, so a 429 means nothing was done. If `rate_limited` can arrive with some items `ok`, clients cannot treat it as "nothing happened".
- Match with Zalo: **No** (Zalo has no send batch and no per-item statuses). Zalo's closest precedents are the 50-item receipt batch and the 10-item reaction batch (which drops extras silently, a bug to avoid).
- Our known hole S1 (dedupe hit returns before the `dev_seq` check) is the same class of problem as Discord and Telegram idempotency: a `dup` answer must leave the order state consistent.

### Gaps
- Whether our ACK_BATCH carries `retry_after_ms`, and what a batch-level status means when part of the batch was already accepted: spec not visible to me.
- Server-side dedupe window length. Discord says "past few minutes". Matrix keys by device with no stated window. Telegram's `random_id` window is not documented on the pages fetched.

---

## 8. `clientMsgId = max(floor(now + offset), last + 1)` (monotonic local id)

### Takeaway
Time-based, monotonic client ids are standard at the transport level (MTProto `msg_id`) but not as the dedupe key. Telegram, Matrix and Discord use a random or counter-based id for dedupe and keep time for ordering. Our id does both jobs, so a persisted-`last` hole (R1) matters. Verdict: **unusual, defensible, with one known risk**. Zalo is partly similar (server-corrected time), but Zalo's cliMsgId origin is unknown.

### Cited Findings
- Our formula: `next() = max(floor(now + offset), last + 1)`, with `offset = server_ts - local clock`, ignoring skew over 24 h, reset to 0 at start. `last` is restored from the highest id in the outbox or recent requests. The outbox entry's `ts = Number(clientMsgId)`. Hole R1: a text SEND leaves before its save, so after a crash `last` can be behind what was sent, and an id can repeat. — `2026-11-17-send-flow-client-id-outbox-dev-seq.md` §1
- Zalo: dedupe key is `uidFrom_cliMsgId`, the smaller server id wins. At login the client asks for the server time (whole seconds) and keeps an offset. It stamps `sendDttm` with the corrected "now". Where `cliMsgId` is generated and whether a high-water mark is saved is NOT known. — `zalo-reliability.md` check 4-5; `2026-11-17-send-flow-client-id-outbox-dev-seq.md` "Not known yet"; `2026-11-18-outbox-sync-failure-cases.md` §6
- Telegram MTProto `msg_id` (transport): client ids are divisible by 4, "must increase monotonically (within a single session)", approximately `unixtime * 2^32`. The server ignores `msg_id` more than 30 s in the future or 300 s in the past. A duplicate or lower id is dropped. A rejected message must be resent with a new id. — [MTProto description, message identifier and important checks](https://core.telegram.org/mtproto/description#message-identifier-msg-id)
- Telegram app-level dedupe key is separate: a random 64-bit `random_id` per message (`base::RandomValue<uint64>()`), not time-based. The local item id is an in-memory counter starting at `1 - 2^58` and not persisted, so it restarts every launch. — `send-flow.md` §1 (`data_msg_id.h:84-86`, `apiwrap.cpp:4845`)
- tdlib uses the same split: `random_id` for dedupe, local message ids for display. — [MessagesManager.cpp `on_send_message_fail(int64 random_id, ...)`](https://github.com/tdlib/td/blob/master/td/telegram/MessagesManager.cpp)
- Matrix `txnId` is an opaque string scoped to device and endpoint. matrix-js-sdk makes it `"m" + Date.now() + "." + counter++`. That is time-plus-counter, but it is only an idempotency key, with no ordering meaning. — [client.ts `makeTxnId`](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/client.ts), [spec transaction identifiers](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers)
- Discord: the message id is a server snowflake. The client `nonce` (up to 25 chars) is the dedupe aid. — [Discord Message resource](https://docs.discord.com/developers/resources/message)
- Signal: the sender's sent timestamp is the message's identity. The message table indexes `(date_sent, from_recipient_id, to_recipient_id, thread_id)`. Uniqueness is the pair (timestamp, author), not a separate random id. — [MessageTable.kt:329-348](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/database/MessageTable.kt)

### Inferences
- Peers split two jobs: "which retry is this" (random or counter, never needs a clock) and "where does it sit" (server id). Ours merges them. That is simple and cheap, but a bad clock or a repeat after a crash (R1) corrupts the dedupe key, and the key is also the display `ts`.
- Signal is the one real precedent for "timestamp as id", and it pairs it with the author. Ours also scopes by `(user, device)`, which makes collisions per device only.
- MTProto's time-based monotonic `msg_id` is the precedent for the formula itself, but it lives in one session and the server rejects ids outside a 30 s / 300 s window. Our server-offset trick targets the same problem.
- Zalo match: **Partly** (same "server-corrected clock" idea, same sender+client id dedupe key). Origin of Zalo's id is unknown, so I cannot say it is `last + 1`.
- Cheapest fixes: persist `last` before the SEND bytes leave (or write the id into the synchronous localStorage marker), or add a random suffix. Alternative: random 64-bit id, with `ts` kept separate. Either removes R1 without a clock.

### Gaps
- Zalo's `cliMsgId` generation: the extracted JS from 13 Nov is gone (noted in our 17 Nov file).
- WhatsApp message ids (random hex) and LINE message ids: no first-party source found.
- Signal-Android's exact collision handling for equal `date_sent`: I saw the index, not the uniqueness logic.

---

## 9. Offline UX: per-bubble "Sending..." instead of a global "Waiting for network" banner

### Takeaway
Telegram and WhatsApp show both: a per-message clock and a connection status in the header. A bubble-only design is unusual. The header status also tells the user that receiving is stale, which per-bubble state cannot. Zalo evidence on this is missing. Verdict: **unusual, mildly risky**.

### Cited Findings
- Telegram Desktop: a pending or failed message shows the same clock icon (`isSending() || hasFailed()` maps to `Flag::Sending`). The top bar draws `lng_status_connecting` ("Connecting...") while the connection is not up. — `send-flow.md` §4 (`history_view_bottom_info.cpp:720-722`); `tdesktop/history/view/history_view_top_bar_widget.cpp:798`
- Telegram Desktop never marks a message failed because of being offline. It stays "sending" for the life of the process. — `send-flow.md` §4
- WhatsApp: clock icon on a message means it has not been sent, usually from connectivity. The same help page covers the "Waiting for network" header text. — [WhatsApp Help: Can't send or receive messages](https://faq.whatsapp.com/5155925751185676/)
- Zalo: no evidence in the notes about a connection banner. What exists is state handling: while the network state is CHECKING, requests wait up to 50 s; `RetrySocketController` and `ConnectionPendingController` exist (off by default for sockets). — `2026-11-17-zalo-queues.md` §1.3-1.4
- Our own earlier proposal: show "waiting for network", do not mark failed while offline, and start the deadline only when a send actually goes out. — `2026-11-18-outbox-sync-failure-cases.md` §8 case 2
- Matrix/Element, Signal, LINE, Messenger, iMessage: I did not get a first-party source for their offline indicators.

### Inferences
- A per-bubble clock tells the user "this did not leave". It does not tell them "you are not receiving anything either". Telegram and WhatsApp show both for that reason.
- Zalo match: **Unknown**. Nothing in the notes confirms or denies a banner. A one-line check in the Zalo client UI strings would settle it.
- A cheap middle path: per-bubble state as the main signal, plus a quiet status (header subtitle or a thin strip) that appears only after N seconds offline. It avoids a banner flash on short blips and still covers receive staleness.
- The "Sending..." label also must not be shown for a message that is blocked on a rate limit (point 10). Telegram uses the same clock for both, which hides the cause.

### Gaps
- Exact Telegram "Waiting for network" string location: I confirmed only "Connecting..." in the top bar source. I did not trace the lang pack.
- WhatsApp's header text rules (when "Connecting" vs "Waiting for network") are not documented in what I fetched.
- Element/Signal/iMessage/LINE/Messenger UX: not verified.

---

## 10. Backpressure: >= 50 pending local messages -> local "Slow down"; server `RATE_LIMITED` -> "Sending too fast" toast

### Takeaway
Server-side limits with a wait value are universal. A local pending cap is not found in any peer: Telegram Desktop and Zalo have no cap on pending sends. Zalo's only caps are lossy ones (drop oldest in the in-flight list above 1000, drop reactions above 10 per 300 ms). The toast for server limits is also unusual. Telegram and tdlib mostly wait quietly and only surface the error after a long total wait. Verdict: **local cap unusual but defensible; toast risky if it replaces auto-retry**.

### Cited Findings
- Zalo: no size limit on the send queue (when on) or the retry lists. `limit_sending_msg: 1000` for the in-flight list, and above that the oldest entries are dropped silently. The reaction batcher drops reactions above 10 per 300 ms. — `2026-11-17-zalo-queues.md` §1.1, §1.2, §1.7, "Bugs"
- Zalo long text is split into several messages before sending (`_splitMessages`). — `zalo-send-verification.md` §2
- Telegram Desktop: no local pending cap. Sends are chained per chat with `invokeAfterMsg`, pipelined, not stop-and-wait. Text over 4096 characters is split into parts (`apiwrap.cpp:4836`). — `send-flow.md` §2-3
- Telegram server limits: `FLOOD_WAIT_X` waits X s. `SLOWMODE_WAIT_X` means "wait %d seconds before sending another message to this chat". Slow mode lets users send "one message every `seconds` seconds". — [Errors](https://core.telegram.org/api/errors), [messages.sendMessage](https://core.telegram.org/method/messages.sendMessage), [channels.toggleSlowMode](https://core.telegram.org/method/channels.toggleSlowMode)
- tdesktop: waits automatically for `FLOOD_WAIT` and for `SLOWMODE_WAIT` under 3 s. Longer slowmode waits, `PEER_FLOOD` and similar errors go to `sendMessageFail`, which shows a box or toast and marks the item failed. — `send-flow.md` §4 (`apiwrap.cpp:556-670`)
- tdlib: waits quietly until `total_timeout_limit_`, then fails the message with a 429 and `retry_after`, which the app can show and use for the Retry button. — [NetQueryDelayer.cpp](https://github.com/tdlib/td/blob/master/td/telegram/net/NetQueryDelayer.cpp), [MessagesManager.cpp](https://github.com/tdlib/td/blob/master/td/telegram/MessagesManager.cpp)
- Slack: about 1 message per second per channel with short bursts, HTTP 429 plus `Retry-After`. — [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits)
- Discord: per-route buckets, global 50 requests/s per bot, 429 `retry_after`. — [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)
- Signal: server rate limit gives `RetryLaterException(retryAfter)` (auto wait). Abuse limits give a proof-required challenge. No local pending cap found in the send jobs. — [PushGroupSendJob.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushGroupSendJob.java)
- Our measured load: about 75 msg/s per conversation in the reaction noise test (a flood test, not human typing). — memory note `react-noise-check`, from MEMORY.md (not a file I read in full)

### Inferences
- A cap on local pending is a new idea. It works as a guard against runaway loops and paste-splits. Count it in parts, not in user actions: a long paste splits (Telegram into 4096-char parts, Zalo via `_splitMessages`) and can pass 50 on its own.
- The cap must block the composer, never drop. Zalo's silent drops (oldest in-flight entries, reactions above 10) are the anti-pattern.
- For the server `RATE_LIMITED` path, peers keep the message pending and wait the server's number (Telegram, Signal, Matrix, Slack, Discord). They show an error only when the wait is long (tdesktop `SLOWMODE_WAIT >= 3` s, tdlib after a total timeout) or when it is a hard limit (`PEER_FLOOD`). A toast on every `RATE_LIMITED` plus a failed bubble is the opposite approach.
- Suggested rule drawn from peers: pending bubble keeps its state while the wait is short, toast once when the wait passes a threshold, and use the server-given wait for the retry clock.
- Zalo match: **No** (no local cap, no explicit "slow down" in the notes). Zalo's server limits are not visible in the client code.

### Gaps
- Whether Zalo's server returns a rate-limit code on send (only 112 "try later" is known).
- Whether our `RATE_LIMITED` is per user, per conversation, or per device, and what limit value: not in my material.
- WhatsApp, iMessage, LINE, Messenger user-facing send limits: no first-party source found.

---

## 11. Local persistence: unsent messages saved in one DB transaction; receipts flushed every 50 items or 5 ms

### Takeaway
Writing before sending is the standard on mobile stacks (Signal, tdlib), and Zalo does it too (per message, with a weak side list). Telegram Desktop is the outlier and persists nothing. A single transaction for a batch of unsent messages is a normal group-commit. The 5 ms receipt flush is much tighter than Zalo's 150 ms and tdlib's multi-second read delay. Verdict: **standard** for the transaction, **unusual** for 5 ms.

### Cited Findings
- Zalo send: UI draws, then a temporary row is saved by `addLocalMessage` (one `runTransactionV2` per message, not awaited) in parallel with the HTTP send. Failure path: DELETE of the old temp row, then a new failed row, not one transaction. The `sm_tl` list in localStorage (debounced about 400 ms, shared 500 ms flush, up to 1000 entries, 24 h) is what makes a startup resend possible. — `zalo-send-verification.md` §5; `zalo-send-conversation-evidence.md` "Failed send"; `2026-11-17-zalo-queues.md` §1.3
- Zalo receive: one global save queue, one batch at a time, 10 ms after the previous one finishes. Insert retries 3 times 1 s apart, then drops the batch and still moves the cursor. — `2026-11-17-zalo-queues.md` §2.5
- Zalo receipts: delivered/seen go out FIFO, 1 request in flight, 150 ms apart, up to 50 per request, memory only, failure not retried. They are queued in the same step as the save and go out before the row is written. — `2026-11-17-zalo-queues.md` §2.7; `zalo-reliability.md` check 3
- Zalo DB layout: the single SQLite writer per file (`writeQueueSize=1`). Messages and conversation rows live in different files, so there is no cross-file transaction. — `2026-11-17-zalo-queues.md` Part 3; `zalo-reliability.md` check 6
- Our measurements (Node `node:sqlite`): ACK transaction (insert + delete) about 0.05 ms. Rewriting the whole outbox on every save grows from 0.02 ms (1 pending) to 1.4 ms (1000 pending), which is quadratic when many messages are queued offline. Fix: write one outbox row at a time. — `2026-11-18-outbox-sync-failure-cases.md` §2b
- Telegram Desktop: outgoing messages are never written to disk. There is no local message DB. Only the composer draft, rewritten as empty right after Send, is saved. Every pending item is lost on crash. — `send-flow.md` §2, §5; `research_notes/Telegram sync gaps and receipts/tdesktop.md` (storage/ has no message store)
- tdlib: the outgoing message is saved to the binlog as a `SendMessageLogEvent` (`save_send_message_log_event`, only when the message database is on) and erased after the send completes (`binlog_erase`). On restart tdlib replays it. It also persists `updates.pts` in the binlog with immediate writes (a 0.05 s coalescing applies only to bots). — [MessagesManager.cpp `save_send_message_log_event`](https://github.com/tdlib/td/blob/master/td/telegram/MessagesManager.cpp); `research_notes/Telegram sync gaps and receipts/tdlib.md`
- tdlib's pts-in-binlog can briefly run ahead of the SQLite message write after a crash (a code comment "can't set until data are really stored"). I did not trace the repair. — `research_notes/Telegram sync gaps and receipts/tdlib.md` lines 37-40
- tdlib read-receipt send: a delayed send (`MIN_READ_HISTORY_DELAY`, about 3 s) with coalescing and a persisted latest `max_message_id`. — `research_notes/Telegram sync gaps and receipts/tdlib.md` lines 100-109
- Signal-Android: sending creates a message row (`insertMessageOutbox`) and a persisted job in the job DB (SQLite). The job survives restarts and keeps its attempt count. `MessageTable.kt` uses `writableDatabase.withinTransaction` for many multi-statement writes (lines 789, 1021, 1104, 1141); I did not confirm the exact transaction scope for `insertMessageOutbox`. — [MessageTable.kt](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/database/MessageTable.kt), [JobController.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobmanager/JobController.java)
- Signal job inserts: `insertJobChain` and `submitJobs` call `jobStorage.insertJobs(...)` as one batch, under a synchronized lock where the controller is the only writer. Whether `insertJobs` is atomic depends on `JobStorage`, not read. — [JobController.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobmanager/JobController.java)
- Messenger iOS (Lightspeed): "all features ... database-centric architecture built upon SQLite", with an MSYS layer for queued and retriable tasks. Sending is modelled as SQL mutations. No send-queue write-up found. — [Meta Engineering: Messenger](https://engineering.fb.com/2020/03/02/data-infrastructure/messenger/)

### Inferences
- Match with Zalo: transaction **Partly** (Zalo is per message, not batched; and our outbox table replaces `sm_tl`). Receipts **Partly** (same 50 cap, 30x shorter window than Zalo's 150 ms).
- One transaction for N unsent messages is group commit. Its trade-off is all-or-nothing: a disk-full error fails all N together (Zalo's per-message rows fail one at a time). The 11-18 note already needs one transaction per ACK (insert into messages + delete from outbox).
- 5 ms: below ordinary coalescing, so under light load every receipt is its own request. Zalo uses 150 ms and tdlib about 3 s for read. It is fine if the flush is a DB-level group commit. If it is a network flush, expect a request storm in busy groups.
- Never send a receipt before the row is committed (Zalo's known flaw). Our proposal already flags this. tdlib's variant also shows that the persisted cursor and the row store can diverge at a crash.
- Highest value of the Signal/tdlib comparison: "write intent before send, delete on ack" with one durable owner. That is what our outbox does, and what Zalo's `sm_tl` does badly.

### Gaps
- What "receipts flushed every 50 items or 5 ms" flushes (DB write or network request), and whether receipts persist (Zalo's do not).
- tdlib: ordering between binlog and async SQLite writes after a crash was not traced. Signal: transaction scope of the outbox insert was not confirmed.
- WhatsApp, LINE, iMessage local storage: closed source. Signal's SQLCipher write path (page size, WAL) not read.

---

## 13. Small groups (<= 50): server delivers directly (fan-out on write) + writes an outbox row; a sweeper retries undelivered

### Takeaway
Server-side fan-out on write plus a durable per-recipient queue is the common pattern for small groups (WhatsApp, Signal, Telegram basic groups, Zalo's per-device queues). Large groups and channels use shared storage plus pull. The outbox plus sweeper is the standard transactional-outbox pattern, and it needs idempotent consumers, which we have through `seq` and dedupe. Watch the write amplification (one row per recipient) and the redundancy with client SYNC from `seq`.

### Cited Findings
- WhatsApp groups: the sender encrypts once with the Sender Key and "transmits the single ciphertext message to the server, which does server-side fan-out to all group participants". Sender Keys are distributed to each member device over pairwise sessions. 1:1 and the sender's own devices use client-fanout. — [WhatsApp Encryption Overview, Oct 2026, "Group Messages"](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf)
- Signal groups: sender keys plus a multi-recipient sealed-sender endpoint `/v1/messages/multi_recipient`. The server builds a per-recipient envelope (`insertMultiRecipientMessage` sets the content from `multiRecipientMessage.messageForRecipient(...)`) and inserts it in each recipient's device queue. The message store trims queues by size and deletes by cutoff time. — [MessageController.java](https://github.com/signalapp/Signal-Server/blob/main/service/src/main/java/org/whispersystems/textsecuregcm/controllers/MessageController.java), [MessagesManager.java](https://github.com/signalapp/Signal-Server/blob/main/service/src/main/java/org/whispersystems/textsecuregcm/storage/MessagesManager.java)
- Signal client-side repair: for a group send, the job retries only the failed recipients (`filterRecipients`), waits the largest `retryAfter`, with 1-day lifespan. So the "sweeper" is the sender's job queue. — [PushGroupSendJob.java](https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/jobs/PushGroupSendJob.java)
- Telegram: message ids come from separate sequences: one shared by private chats and basic groups (per user), one per channel. Updates for basic groups carry per-user `pts`. Channels use a per-channel `pts` and a pull (`getChannelDifference`). `random_id` dedupes the send. — [Working with Updates](https://core.telegram.org/api/updates); `research_notes/Telegram sync gaps and receipts/protocol.md` lines 25-29
- Discord: each guild is a process. "When anything is published in a guild, it is fanned out to every session connected to it." The fan-out became a bottleneck (publishes up to 2.1 s) and was fixed with Manifold (spread over nodes, preserve order). Offline members get history on connect. — [Discord: scaling Elixir to 5M concurrent users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users)
- Slack: the API server finds a channel server through a consistent hash ring and routes the message to the channel server for that channel. Channel servers push to connected clients' gateways. History is read from the message store on demand. — [Slack Engineering: Real-time Messaging](https://slack.engineering/real-time-messaging/) (as summarised by search; page body not re-read)
- Zalo: the server keeps a per-device delivery queue. Each response carries `queueStatus {lastId, ids[], evict}`. The client cursor advances only for the lowest finished batch. `VERIFY_MSG` runs every 30 s or after 22 ids and returns `PUSH_MISS_MSG`. On `evict == 1` the client records a missing range and fills it from the phone. "Seen by" is off above 20 members (`max_member_group_show_seen`). — `zalo-reliability.md` checks 3, 7; `2026-11-18-outbox-sync-failure-cases.md` §4
- Transactional outbox: write the outgoing message to an outbox table in the same DB transaction as the business change. A separate relay publishes it. "Messages are guaranteed to be sent if and only if the database transaction commits." The relay can publish twice, so consumers must be idempotent. Variants: polling publisher and transaction-log tailing. — [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- Our design: each conversation has a per-conversation `seq` with a hot-counter risk in busy groups (`conv_event_counter`). Clients detect gaps with `lastSeq > cursor` and `SYNC fromSeq`. The server keeps full history. — `2026-11-18-outbox-sync-failure-cases.md` §3, §5

### Inferences
- Match with Zalo: **Partly**. Zalo's per-device delivery queue with eviction is the same shape as "write a delivery row per recipient plus a repair path". Zalo has no visible split at a member count, and its repair of an evicted queue goes to the phone, not a sweeper.
- Verdict: fan-out on write for small groups is **standard**. The outbox row is **standard** if it is written in the same transaction as the message commit (otherwise it is not an outbox). A sweeper polling for undelivered is the polling-publisher variant. It is simple but adds latency and DB load compared to log tailing.
- Write amplification: with N recipients, N outbox rows per message. For N = 50 and the 75 msg/s/conv seen in the noise test, that is about 3,750 rows/s on one conversation. Alternative that peers use: one row per message plus a per-recipient cursor (Telegram `pts` per user, Zalo `actionId` per device queue, our own proposed `conv_receipts(delivered_seq, read_seq)`).
- Because our server keeps history and clients SYNC from `seq`, an offline recipient never loses a message. The outbox/sweeper mainly serves live push, push notifications and the DELIVERED tick. WhatsApp and Signal have to keep per-device queues because the server does not keep history after delivery. That argues for keeping our outbox lean and short-lived.
- The 50-member threshold has no direct peer: Telegram basic groups allow up to 200 members with per-user fan-out, Zalo hides "seen" at 20, WhatsApp and Signal use fan-out at all sizes. Choosing 50 is a tuning choice, not a standard.
- Without a recovery path for a recipient who is online but whose push failed, the client gap check (`lastSeq > cursor`) is the safety net. The sweeper only shortens the wait, so keep its interval and retry budget small.

### Gaps
- Whether the outbox row is per recipient or per message, the sweeper interval, retry budget and cleanup rule: spec not visible to me.
- Slack's and Discord's message persistence versus fan-out order (write before push or after): not found in what I fetched.
- WhatsApp server queue retention (e.g. 30 days) is not stated in the current whitepaper text I extracted. I did not find it, so I do not claim it.
- Large-group behaviour above 50 (fan-out on read) is outside this brief and not researched here.

---

## Cross-cutting notes for the report writer
- Zalo-match summary: 1 Partly (bounded + failed row yes, schedule no); 4 No (no batch send in Zalo); 8 Partly (server-corrected time, sender+client id dedupe, origin of id unknown); 9 Unknown (no banner evidence); 10 No (no local cap, only lossy drops); 11 Partly; 13 Partly.
- Highest-risk items in order: (1) attempts consumed while offline; (2) `rate_limited` without a wait value, or surfaced as a toast instead of waiting; (3) persisted-`last` hole R1 for the dual-use client id; (4) 50-row-per-message outbox amplification; (5) no receive-staleness signal if the banner is removed.
- Things Zalo does that should not be copied (already in our notes): receipts before the row is written, dropping a batch and still advancing the cursor, silent drops in reaction and in-flight lists, unbounded in-memory waiting lists.
- Not found despite searching: first-party engineering write-ups for iMessage, LINE chat client, WhatsApp client and Messenger send paths. Treat any claim about them in the report as unsupported.
