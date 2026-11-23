# How real-world chat clients order outgoing and displayed messages

Scope: what the CLIENT does in WhatsApp, Signal, Telegram, Matrix, Slack, Messenger, iMessage, and Discord. Zalo PC is covered elsewhere. Research date: 17 Nov 2026, with about 17 tool calls. Coverage is uneven. The Telegram and Matrix protocol docs are strong. WhatsApp, Messenger, and iMessage publish almost nothing about client ordering. Claims marked "(training knowledge, unverified)" were not re-checked against a source in this session, and the report writer should treat them as leads only.

## Q1. Send model per conversation: serial, pipelined, or parallel? What stops reordering when A fails and B succeeds?

### Takeaway
Only two apps document this. Telegram's protocol is pipelined, and order holds only if the client chains each request to the previous one with `invokeAfterMsg`. Matrix's Rust SDK uses a strictly serial queue per room that stops when a send keeps failing. In both, a failed message A blocks the messages after it (B is failed or held), so B never lands ahead of A.

### Cited Findings
- **Telegram (documented).** "By default, the server processes parallel requests in arbitrary order." Without `invokeAfterMsg`/`invokeAfterMsgs` the server gives no ordering guarantee. — [Telegram: Calling API methods](https://core.telegram.org/api/invoking)
- **Telegram (documented).** `invokeAfterMsg` wraps a request with the `msg_id` of "the previous request in the queue". The client can send queued requests at once instead of waiting for each reply, which cuts latency. — [core.telegram.org/api/invoking](https://core.telegram.org/api/invoking)
- **Telegram (documented).** When requests are chained, "any new query in the queue is chained to the previous invokeAfterMsg", so one failure blocks every later query in the chain. A failed prerequisite returns `MSG_WAIT_FAILED`. If the prerequisite has no result after about 0.5 s, the server returns `MSG_WAIT_TIMEOUT` and the client must resend. — [core.telegram.org/api/invoking](https://core.telegram.org/api/invoking)
- **Telegram (documented).** `invokeAfterMsgs` (several prerequisites) makes failure recovery hard, so the docs recommend that clients use only chained `invokeAfterMsg`. `invokeAfterMsg` must be the outermost wrapper when combined with `invokeWithLayer` and similar wrappers. — [core.telegram.org/api/invoking](https://core.telegram.org/api/invoking)
- **Telegram transport (documented).** Client `msg_id` values must increase monotonically within a session and are roughly unixtime×2^32. The receiver ignores a `msg_id` lower than all stored ids or equal to any of them, and rejects messages more than 300 s old or more than 30 s in the future. Content messages advance `seq_no`. A container's `msg_id` must be greater than the ids of the messages inside it. — [MTProto description](https://core.telegram.org/mtproto/description)
- **Matrix, matrix-rust-sdk `send_queue` (documented in source docs).** Each room has its own background sending task, which sends events "in the order they were passed from calls to `RoomSendQueue::send()`". The queue retries a few times, then "automatically disabl[es] itself". After an unrecoverable error the request is marked "wedged, so it's not picked at any future point". After a recoverable error the request stays in the queue. Unsent requests are persisted and reloaded at startup. — [matrix-sdk send_queue/mod.rs (docs.rs)](https://docs.rs/matrix-sdk/0.16.1/src/matrix_sdk/send_queue/mod.rs.html)
- **Matrix spec (documented).** Sends are idempotent `PUT /rooms/{roomId}/send/{eventType}/{txnId}`. If a retransmission reuses a txnId on the same path, the server returns the original `event_id`. The txnId is scoped per device and per endpoint, and the spec suggests a UUIDv4 or a timestamp plus an increasing integer. — [Matrix Client-Server API: Transaction identifiers](https://spec.matrix.org/latest/client-server-api/)
- **Messenger (documented, 2014).** The client sends and the server enqueues the message once in Iris (MySQL with semi-sync replication), which pushes it to apps and to storage in parallel. The post does not describe how the client pipelines sends. — [Meta Engineering, 2014](https://engineering.fb.com/2014/10/09/production-engineering/building-mobile-first-infrastructure-for-messenger/)

### Inferences
- There are two production patterns for keeping order when A fails: (a) a serial queue per chat that stops on failure (matrix-rust-sdk), and (b) pipelining with server-checked dependencies (Telegram). Neither lets B commit after a failed A. Both turn A's failure into B being held or failed too, so the client must resend B after A.
- The 0.5 s `MSG_WAIT_TIMEOUT` suggests Telegram expects the requests in a chain to arrive close together, which is a burst pipeline rather than a long-lived queue.
- Whether TDLib or tdesktop actually chain every `messages.sendMessage` with `invokeAfterMsg` was not confirmed. The docs present it as the recommended pattern for queued requests.

### Gaps
- No source code check of TDLib or tdesktop for `invokeAfterMsg` use on sends.
- matrix-js-sdk (Element Web) send concurrency was not checked. The rust-sdk is the newer Element X stack.
- Nothing public was found on WhatsApp, Signal, Slack, Discord, or iMessage client send concurrency per chat.
- Two docs in the matrix-rust-sdk conflict: the module doc says the room queue disables itself, while the `send_raw` doc says the entire client queue is disabled. This was not resolved.

## Q2. Client-assigned ids and idempotent retries

### Takeaway
Every app examined that publishes docs pairs a client-generated id, used for deduplication and for matching the local echo, with a separate server-assigned id. The client id never decides the final order.

### Cited Findings
- **Telegram (documented).** `random_id` matches an outgoing message to the call that created it. If the response is lost, `updateMessageID` (also replayed through `getDifference`) maps `random_id` to the server message id. The server deduplicates on `random_id`: it returns the earlier result, or `RANDOM_ID_DUPLICATE` while the first call is still running. — [Telegram: Working with updates](https://core.telegram.org/api/updates)
- **Matrix (documented).** The client sends `txnId` in the path, and the server makes the send idempotent per device and endpoint. — [spec.matrix.org](https://spec.matrix.org/latest/client-server-api/)
- **Discord (documented).** `nonce` is an integer or string of up to 25 characters, used "to verify a message was sent", and is echoed in the Message Create event. With `enforce_nonce: true`, the nonce is checked for uniqueness "in the past few minutes" for the same author, and a duplicate returns the existing message. — [Discord Message resource](https://docs.discord.com/developers/resources/message.md)
- **Slack (partly documented).** `ts` "is essentially the ID of the message, guaranteed unique within the context of a channel or conversation". `client_msg_id` appears on message objects, but this session found no official doc on its deduplication behaviour. — [Slack message event](https://docs.slack.dev/reference/events/message); [Slack Admin Oversight API](https://docs.slack.dev/admins/admin-oversight-api)
- **Signal Desktop (source).** A commit migrated local message ids to UUIDv7, which are time-ordered. — [Signal-Desktop mirror commit "Migrate message ids to UUIDv7"](https://ayakael.net/mirrors/signal-desktop/commit/60d7cbff3e3e0ea716078dae348becdf372cb030)

### Inferences
- The common pattern is that the client id handles identity and retries, while the server id or sequence handles order. Discord's dedup window is only "a few minutes", so a client that retries after a long offline period can create a duplicate.

### Gaps
- Slack `client_msg_id` deduplication semantics are unverified. A third-party blog claims it prevents double posts, but no official confirmation was found.

## Q3. Who assigns the final order, and how does the receiving client sort?

### Takeaway
Telegram, Matrix, Slack, Discord, and Messenger order messages on the server, through a per-box sequence, a server timestamp, or a time-sortable snowflake. Signal and iMessage, with end-to-end encryption and no server sequence, fall back to timestamps or local arrival counters, and their documented complaints follow from that.

### Cited Findings
- **Telegram (documented).** Every event in a message box gets an auto-incremented `pts` (`qts` for secret chats). The client applies an update only if `local_pts + pts_count == pts` and ignores it if that sum is greater than `pts`, because it was already applied. When there is a gap, the client waits up to 0.5 s ("the server may have only reordered the updates"), then calls `updates.getDifference` or `getChannelDifference`. Top-level `seq` orders update packets. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Messenger (documented, 2014).** Iris is "a totally ordered queue of messaging updates", with separate pointers for each device and for storage. A pointer advances only after a successful delivery. Clients take one HTTPS snapshot, then receive deltas pushed over MQTT and apply them to their local snapshot. When a phone is offline "the pointer stays in place". — [Meta Engineering, 2014](https://engineering.fb.com/2014/10/09/production-engineering/building-mobile-first-infrastructure-for-messenger/) (Older source: 2014. The Messenger E2EE rollout in 2023-24 may have changed this, and that is not covered here.)
- **Slack (documented).** `ts` is unique per channel and also acts as the sort key. — [Slack message event](https://docs.slack.dev/reference/events/message)
- **Discord (documented plus format).** The message `id` is a snowflake. Get Channel Messages returns newest to oldest. `position` in threads is "a generally increasing integer (there may be gaps or duplicates)". — [Discord Message resource](https://docs.discord.com/developers/resources/message.md). Snowflakes put a millisecond timestamp in the high 42 bits, counted from the Discord epoch (2015), so they sort by creation time. — [Discord API reference](https://docs.discord.com/developers/reference.md)
- **Matrix (documented in code).** matrix-js-sdk has a `compare-event-ordering` module. Its comment says that guessing order from timestamps "is not good, but difficult to avoid without MSC4033". MSC4033 is the proposal for an explicit event order. — [matrix-js-sdk compare-event-ordering.ts](https://cdn.jsdelivr.net/npm/matrix-js-sdk@41.3.0/src/models/compare-event-ordering.ts)
- **Signal Desktop (source).** `received_at` "is now an incrementing counter for messages and not the actual time that the message was received". Real receive time is stored in `received_at_ms`. — [Signal-Desktop messages.ts (mirror)](https://git.uninsane.org/colin/Signal-Desktop/src/commit/348012ef4c7ffde7083adccfa63b7d8d55da5f25/ts/models/messages.ts). Unprocessed envelopes were changed to be ordered by `receivedAtCounter` instead of `timestamp`. — [commit "Order unprocessed envelopes by receivedAtCounter"](https://git.uninsane.org/colin/Signal-Desktop/commit/6aeddb9301461ef9b7f1d76ea0e8f088d1fe5a9d). A separate commit handles messages that share the same `received_at`. — [commit "Handle messages with the same received_at"](https://ayakael.net/mirrors/signal-desktop/commit/e536929e351b7016bac84b17b9a7fd6b5aceb8b8). To keep several messages from one envelope in order, `sent_at` is set to `timestamp + messageCountFromEnvelope`. — (same search; Signal-Desktop source mirror). Group change processing "uses both sent_at and received_at". — [commit](https://git.uninsane.org/colin/Signal-Desktop/commit/cad9803d386d38376b22d731bc5d30a24c0f7987)
- **Signal (official support doc).** When a delayed message is resent, "it would have the original timestamp so the messages may look out of order." — [Signal Support: Delivery Issue](https://support.signal.org/hc/en-us/articles/4404859745690-Delivery-Issue)
- **Signal third-party client.** Whisperfish changed its message fetch to sort by server timestamp instead of local id. — [Whisperfish MR !282](https://gitlab.com/whisperfish/whisperfish/-/merge_requests/282)

### Inferences
- Signal's server does not assign a per-conversation sequence. Signal Desktop's timeline appears to sort mainly by a local arrival counter (`received_at`), using the sender's `sent_at` as the displayed time and as an input in some cases. That ordering is stable on screen, because a message lands where it arrived and does not jump, but it can be wrong in causal or sender order when delivery is late, as Signal's own support article admits. This is inferred from the commit snippets. The actual SQL `ORDER BY` was not read.
- No app examined documents Lamport, vector, or hybrid logical clocks for chat order. Telegram's server-side `pts` is a total order for each box. Matrix's event DAG (`prev_events`) is a causal order across servers. The Matrix point is training knowledge, unverified in this session. The spec section on DAG and stream versus topological ordering was not reached because the fetch was truncated.

### Gaps
- Resolved later in Q7: the Matrix spec confirms that events are ordered "according to the arrival time of the event on the homeserver", and that this can conflict with event-graph ordering.
- No primary source on how WhatsApp clients order received messages: by server timestamp, by sender timestamp, or by arrival.
- No primary source on how iMessage orders messages. The only material is user reports.
- Signal Android and iOS sort keys were not checked.

## Q4. Local echo / pending message placement: where is the pending message drawn, and does it move on confirm?

### Takeaway
Matrix is the only app with documented choices. matrix-js-sdk supports `pendingEventOrdering: "detached"`, which keeps pending events in a separate list drawn at the bottom, or `"chronological"`, which inserts them into the timeline. Element uses "detached", and the maintainers have suggested deprecating "chronological". Under "detached", a pending message sits below all confirmed messages and moves into the real timeline when the remote echo arrives.

### Cited Findings
- The pending-events getter returns "the sent events waiting for remote echo" and throws unless `pendingEventOrdering` is `'detached'`. Riot-web (now Element) switched from `"end"` to `"detached"`. A maintainer commit says they "should strongly consider changing the default pending event order to 'detached' and probably removing 'chronological' or committing to support it properly". — [matrix-js-sdk event-timeline-set (searchfox)](https://asuth.searchfox.org/comm-central/source/chat/protocols/matrix/lib/matrix-sdk/models/event-timeline-set.js); [riot-web commit](https://eugit.opencloud.lu/OpenCloud/riot-web/commit/b93af2d536c8383672e794a1f67a826872f13aa4); [semanticdiff commit](https://app.semanticdiff.com/gh/t3chguy/matrix-js-sdk/commit/39dc6a174206eab20b48392900cd2ed070634425)
- matrix-rust-sdk: queued requests are local echoes. An edit or abort that targets a request not yet sent is applied locally in the database. After the request is sent, the change goes to the server through a dependency system. — [send_queue docs](https://docs.rs/matrix-sdk/0.16.1/src/matrix_sdk/send_queue/mod.rs.html)
- Telegram: the local message is keyed by `random_id` until `updateMessageID` gives it the server id. Its final position comes from the server id and `pts`. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)

### Inferences
- "Detached" means a pending bubble always sits at the bottom. If someone else's message arrives while yours is pending, theirs is drawn above yours. When yours is confirmed, it may land above theirs in server order, which is a visible jump. The trade-off is avoiding a misplaced message while pending against accepting one move when the server confirms.

### Gaps
- No primary source on pending placement or jumps in WhatsApp, Signal, Slack, Discord, or Telegram clients.

## Q5. Multi-device behaviour

### Takeaway
WhatsApp uses client fan-out: the sender encrypts one copy for each device, and the server keeps no message after delivery, so each device orders messages on its own. Messenger (2014) used a server queue with a pointer for each device. Telegram keeps one `pts` for each account box, shared by all devices.

### Cited Findings
- WhatsApp: "multi-device uses a client-fanout approach". Each message is "individually encrypted using the established pairwise encryption session with each device". "Messages are not stored on the server after they are delivered." On linking, the primary device sends an encrypted history bundle. The post does not mention ordering or timestamps. — [Meta Engineering: WhatsApp multi-device (2021)](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)
- Messenger: Iris keeps a pointer for each device, which advances only after a successful delivery. — [Meta Engineering, 2014](https://engineering.fb.com/2014/10/09/production-engineering/building-mobile-first-infrastructure-for-messenger/)
- Telegram: each device catches up with `getDifference` from its local `pts`. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)

### Inferences
- With E2EE client fan-out (WhatsApp, Signal), each device can see a different arrival order, because there is no shared server sequence. That fits the iMessage Mac-versus-iPhone complaints below.

### Gaps
- No public WhatsApp doc on ordering. Reverse-engineered clients such as Baileys and whatsmeow were not checked.

## Q6. Known bugs and complaints about out-of-order messages

### Takeaway
The documented complaints come from apps without a server sequence (Signal, iMessage), where order depends on timestamps or arrival and breaks with clock skew, delayed resends, or catch-up sync.

### Cited Findings
- iMessage: users report messages out of order on a Mac after it wakes or reconnects, while the iPhone shows the correct order. One user found a 45 s clock difference between iPhone and Mac, and fixing the clock corrected future messages. Other users report timestamps "in the future". The threads span several iOS versions (user reports, not Apple statements). — [Apple Discussions 8201829](https://discussions.apple.com/thread/8201829); [Apple Discussions 7601379](https://discussions.apple.com/thread/7601379); [MacRumors](https://forums.macrumors.com/threads/imessages-out-of-order.2095846/page-3) (mostly 2016-2018, older)
- Signal: a resent delayed message keeps its original timestamp and "may look out of order". — [Signal Support](https://support.signal.org/hc/en-us/articles/4404859745690-Delivery-Issue). Signal Desktop places date headers by edited timestamps, so headers move or repeat. — [Signal-Desktop #6818](https://www.github.com/signalapp/Signal-Desktop/issues/6818)
- Matrix clients: Fractal issues "Messages may be sent out of order" (#173) and "Messages are out of order" (#338). — [Fractal #173](https://gitlab.gnome.org/GNOME/fractal/issues/173); [Fractal #338](https://gitlab.gnome.org/GNOME/fractal/issues/338)
- Equal-timestamp ties reverse order in other clients (Telepathy logger, Kaidan). — [telepathy-logger #45](https://gitlab.freedesktop.org/telepathy/telepathy-logger/issues/45); [Kaidan #280](https://invent.kde.org/kde/kaidan/-/issues/280)

### Inferences
- Sorting by timestamp needs a deterministic tiebreak. Signal Desktop added one with the `received_at` counter and the `sent_at + index` offset. A late, catch-up, or resent message is either placed by its old timestamp, which inserts it out of view, or by arrival, which puts it in the wrong causal position.

### Gaps
- Line: no public info found on client ordering (not searched in depth). Telegram ordering bugs were not searched.

## Q7. Receiving side: how clients order and apply incoming messages in each case (live, catch-up, gaps, duplicates, late arrivals, groups, own messages from other devices, edits/deletes)

### Takeaway
The apps that use a server sequence (Telegram `pts`/`seq`, Matrix stream order with `/sync` tokens, Discord gateway `s`) all handle catch-up the same way. The client stores the last sequence it applied, detects gaps by counting, fills them with a "give me the difference" call, and drops duplicates by sequence or id. Telegram and Matrix treat edits and deletes as their own sequenced events that point at a target message and never move it. Live push and catch-up use one ordered stream, so they do not interleave unpredictably. Signal has no server sequence, so it buffers out-of-order operations on the client and matches them to their target by sent timestamp.

### Cited Findings

**Telegram (documented)**
- **Order:** "Message IDs are also used to order messages in chats." Secret chats are the exception; they use seqno and `random_id`, and their ids are "not monotonically increasing". — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Two kinds of sequence:** private chats and basic groups share one "common" message box for each account. "Each channel and supergroup has its message box and its event sequence", and the channel's state is just its `pts`. Common-sequence ids are "the same across all sessions of the same account" but differ between accounts. Channel ids are the same for every account. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Live versus catch-up:** both feed the same `pts` check: apply the update when `local_pts + pts_count == pts`, ignore it when the sum is greater (duplicate), and treat it as a gap when the sum is smaller. On a gap, the client waits up to 0.5 s and then calls `getDifference` / `getChannelDifference`. A client should also resync after "no updates for 15 minutes or longer". — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Large backlogs:** `updatesTooLong` means "too many events pending to be pushed", so the client must fetch them. `updateChannelTooLong` triggers `getChannelDifference` only for the channels that are behind. `differenceSlice` means the difference was "too large to be received in one request": the client saves `intermediate_state` and repeats. When a client is too far behind (`pts < latestPts - size`), the server returns `differenceTooLong` / `channelDifferenceTooLong`. The client then re-fetches the latest state of that box and fills older history with `getMessages`. The docs give box sizes of roughly 100000 for channels and 5000000 for the common box, as values not to rely on. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Edits and deletes:** these are sequenced events: `updateEditMessage … pts pts_count` and `updateDeleteMessages messages:Vector<int> pts pts_count`. "Editing a message does not change its ID", so an edited message keeps its place. — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)
- **Own messages:** `random_id` is matched to `updateMessageID`, and that update is replayed through `getDifference` if it was missed (see Q2). — [core.telegram.org/api/updates](https://core.telegram.org/api/updates)

**Matrix (documented in the spec)**
- **Order:** "Events are ordered in this API according to the arrival time of the event on the homeserver", which "can conflict with other APIs which order events based on their partial ordering in the event graph". Duplicates can result, and "Clients SHOULD de-duplicate events based on the event ID". — [Matrix C-S API (sync section)](https://spec.matrix.org/latest/client-server-api/)
- **Gaps:** when many events arrive between syncs, a "limited" timeline is returned that holds only the most recent events. The client fills the gap by calling `/rooms/{roomId}/messages` with the previous `since` token and the timeline's `prev_batch`. — [spec.matrix.org](https://spec.matrix.org/latest/client-server-api/)
- **Own messages:** `unsigned.transaction_id` is returned only to the device that sent the event. Other devices of the same user receive it as an ordinary event with no txnId. — [spec.matrix.org](https://spec.matrix.org/latest/client-server-api/)
- **Deletes:** a redaction is an `m.room.redaction` event whose `redacts` field points at the target. The target carries `unsigned.redacted_because`. — [spec.matrix.org](https://spec.matrix.org/latest/client-server-api/)
- **Weak spot in the clients:** matrix-js-sdk says that guessing order from timestamps "is not good, but difficult to avoid without MSC4033". — [compare-event-ordering.ts](https://cdn.jsdelivr.net/npm/matrix-js-sdk@41.3.0/src/models/compare-event-ordering.ts)

**Discord (documented)**
- **Live and reconnect:** each gateway dispatch carries a sequence number `s`, "used for resuming sessions and heartbeating". To resume, the client sends op 6 with its last `s`, and the gateway replays "all missed events in order, finishing with a Resumed event". If the resume fails, the gateway sends op 9 Invalid Session and the client must re-identify. A third-party page says the events from that gap are then lost and must be re-fetched over REST. — [Discord Gateway events](https://docs.discord.com/developers/events/gateway-events); [ClawKit troubleshooting (secondary)](https://getclawkit.com/docs/troubleshooting/discord-websocket-seq-gap-mentions-lost)
- **History:** REST history is returned newest first, keyed by snowflake. — [Discord Message resource](https://docs.discord.com/developers/resources/message.md)

**Slack (partly documented)**
- **Edits and deletes:** these arrive as `message` events with subtypes `message_changed` and `message_deleted`. The deleted message is a hidden subtype, "should not be displayed", and carries `deleted_ts`. An edited message has an `edited` property, and "the original text of the message is not available". Each message is keyed by its per-channel `ts`, which does not change. — [Slack message event](https://docs.slack.dev/reference/events/message)

**Messenger (documented, 2014)**
- **Sync:** the client takes a snapshot, then receives ordered deltas from Iris over MQTT, which it applies to its local snapshot. Each device has its own pointer, so offline catch-up replays the same totally ordered queue. — [Meta Engineering 2014](https://engineering.fb.com/2014/10/09/production-engineering/building-mobile-first-infrastructure-for-messenger/)

**Signal Desktop (source commits)**
- **Early edits:** edits that arrive before their target are buffered as "early edits" in `ts/messageModifiers/Edits.ts` and applied when the target arrives. The target is looked up by `getMessagesBySentAt(targetSentTimestamp)` with a check that conversation and sender match. — [Edits.ts (mirror)](https://git.uninsane.org/colin/Signal-Desktop/src/commit/269cd9b51d73199eff8ab2ca0f0508154617e9a3/ts/messageModifiers/Edits.ts)
- **Out-of-order operations:** a commit titled "Apply out of order operations to edited messages" exists. — [commit](https://git.uninsane.org/colin/Signal-Desktop/commit/e2ab1b344404996287cb113872325579ce54dac4)
- **Own messages from other devices:** these arrive as sync "sent transcripts" and are matched by timestamp. — [commit "sendSyncMessage: Check timestamp…"](https://ayakael.net/mirrors/signal-desktop/commit/c3a4a0bb3157bfde2164a2e0498d4c96ce7bcd92)
- **Unprocessed envelopes after offline:** these are processed in `receivedAtCounter` order, which is local arrival order (see Q3).

**WhatsApp and iMessage**
- **WhatsApp:** each device receives its own encrypted copy (client fan-out), and nothing is stored on the server after delivery. There is no public doc on how a device orders incoming or catch-up messages. — [WhatsApp multi-device](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)
- **iMessage:** the only evidence is user reports of a Mac showing a different order than an iPhone after reconnecting (see Q6).

### Inferences
- **Late arrivals:** in a server-sequenced app (Telegram, Discord, Slack, Matrix within `/sync`), a message is never late relative to the sequence. What looks late is a gap that the client fills, and the filled messages are inserted at their sequence position. Matrix differs: a "limited" sync can put the newest events at the bottom before the gap above them is backfilled. In Signal, a late or resent message keeps its old sent timestamp, and per Signal's support page it "may look out of order". Whether Signal Desktop places it by arrival counter (bottom) or by sent_at (inserted higher up) was not confirmed from the SQL.
- **Simultaneous senders in a group:** the server sequence decides the order (Telegram channel `pts` and message id, Slack `ts`, Discord snowflake, Matrix homeserver arrival order). Every viewer of a channel, supergroup or Slack channel sees the same order. In Matrix, different homeservers in a federated room can disagree, because each orders by its own arrival time. In Signal, each recipient device orders by its own arrival, so two members can see different orders.
- **Edits and deletes:** apps with a server sequence treat them as new events that target an existing id or ts, so the original keeps its place. Signal has no shared sequence, so it must buffer an edit that arrives before its target.

### Gaps
- **Matrix:** I did not read the `m.replace` edit-application rules (the last 81k characters of the spec were not read). Spec guidance on local echo placement was also not found.
- **WhatsApp, iMessage, Line:** no primary source on receive-side ordering, catch-up, or edit handling.
- **Slack:** reconnect and catch-up for the RTM or Socket Mode client were not researched.
- **Discord:** behaviour of the official client after a failed resume (REST backfill strategy) is not documented.
