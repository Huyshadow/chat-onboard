# Client-side message sequencing techniques for chat when the server does not enforce order (send side and receive side)

Scope: ways a chat client can keep messages in the right order on both send and receive when the server does not check client ordering (for example, it does not validate `dev_seq`). Each technique is judged on three axes:
- **Reliability**: nothing lost, nothing duplicated, and every member sees the same order.
- **Time**: how long until a message is committed or shown.
- **Concurrency**: messages in flight, multiple devices, groups.

Grounding, as given by the coordinator and not researched: the client keeps a persistent outbox per conversation and sends with WINDOW=8 over one TCP socket. The server reads one frame at a time and commits each SEND before reading the next, assigning a per-conversation server seq. Each message carries a client id (for dedupe) plus `dev_seq` and `inc`, and receivers are not sent `dev_seq` or `inc`.

Source labels:
- **[Theory]** marks an established result.
- **[Spec]** marks a protocol document.
- **[Practice]** marks a vendor or engineering document.
- **[Opinion/Inference]** marks my own reasoning.
- **(not fetched)** means I cite a canonical reference from background knowledge and did not open it in this session.

---

## Q1. Stop-and-wait per conversation (window = 1)

### Takeaway
Stop-and-wait guarantees that the server commits a sender's messages in send order, even across disconnects and restarts, provided only one connection per device is active. The price is one full round trip per message. For a burst of 5, the last message commits about 4 RTTs later than it would with pipelining: roughly +200 ms at 50 ms RTT, +600 ms at 150 ms, and +1.2 s at 300 ms. An attachment in the outbox blocks every message behind it.

### Cited Findings
- **[Theory]** In stop-and-wait ARQ, the sender has one unacknowledged unit outstanding, so throughput is at most one unit per RTT. This is standard textbook ARQ material from Kurose & Ross ch. 3 (not fetched). See [Wikipedia: Stop-and-wait ARQ](https://en.wikipedia.org/wiki/Stop-and-wait_ARQ) (not fetched).
- **[Spec]** Telegram's own rationale for dependency chaining is that *"the client doesn't have to wait for the result of the previous method call before sending the next one in the queue."* This is the latency stop-and-wait gives up. See [Telegram: Invoking API methods](https://core.telegram.org/api/invoking).
- **[Spec]** XEP-0198 states that *"The sender does not need to wait for an ack to continue sending stanzas"*. XMPP stream management is pipelined, not stop-and-wait. See [XEP-0198](https://xmpp.org/extensions/xep-0198.html).

### Inferences
- **[Inference] Latency for a burst of 5 messages.** Assumptions: S = server commit time per SEND (assume 10 ms), RTT as given, all 5 typed at t=0, warm socket, TCP_NODELAY set.

  | RTT | Stop-and-wait: last ACK at ≈ 5·(RTT+S) | Pipelined, W≥5: last ACK at ≈ RTT + 5·S | Extra wait for message 5 |
  |---|---|---|---|
  | 50 ms | 300 ms | 100 ms | +200 ms |
  | 150 ms | 800 ms | 200 ms | +600 ms |
  | 300 ms | 1,550 ms | 350 ms | +1,200 ms |

  With S≈0, stop-and-wait is 250 / 750 / 1,500 ms and pipelined is 50 / 150 / 300 ms. Receivers see message k about (k−1)·RTT later than with pipelining, because each message can only be fanned out after the previous one was ACKed and the next one sent.
- **[Inference] The sender's own UI is unaffected if local echo is used.** The bubble is drawn immediately. Only the "sent" tick and receiver display are delayed.
- **[Inference] Head-of-line blocking from attachments.** Suppose message 2 is a 10 MB image whose upload is on the send path, at 5 Mbps uplink. That is 80 Mbit / 5 Mbps ≈ 16 s, and messages 3 to 5 wait 16 s. The usual mitigation is to upload out of band first and send a small SEND that references the uploaded object. Then one of two things must happen:
  - (a) The outbox holds the order slot, so text behind the attachment still waits for the upload, not just for the SEND.
  - (b) The attachment gives up its slot and gets its position when its SEND finally commits. It lands after the text sent later. This is a visible order change, but the message no longer blocks the others.
- **[Inference] Disconnects and restarts are easy.**
  - At most one message is ever in doubt.
  - On reconnect, the client resends it, and client-id dedupe makes the resend idempotent.
  - With a persistent outbox, restart behaves the same way.
  - Order cannot break unless two connections from the same device are processed at the same time (see Q7).
- **[Inference] Refusal handling is also simple.**
  - If message k is refused, nothing behind it was sent.
  - The client can retry k or mark it failed and then continue.
  - Order is decided by policy, not by a race.

### Gaps
- I found no published latency numbers from a production chat app that uses strict stop-and-wait. All the figures above are computed, not measured.

---

## Q2. Pipelining over one ordered stream (TCP) with a client-side rule

### Takeaway
On one TCP connection with a server that processes frames one at a time, pipelining keeps send order in the happy path and also when the socket drops. The committed set is always a prefix of what was sent. What breaks order is a refusal (or skip) of a message in the middle: the server keeps reading and commits later frames, and they cannot be uncommitted. A client-side rule alone can only limit the damage (at most W−1 messages overtake). Strict order needs the server to make commit k+1 conditional on k, which is what Telegram's `invokeAfterMsg` does.

### Cited Findings
- **[Spec]** TCP delivers a reliable, in-order byte stream within one connection. It gives no guarantee about whether the application processed the bytes, and no ordering across separate connections. See [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293) (not fetched).
- **[Spec] Telegram `invokeAfterMsg(msg_id, query)`.** The server runs the query only after the earlier msg_id has been processed.
  - If the dependency failed with any RPC error (including FLOOD_WAIT), the dependent call gets `MSG_WAIT_FAILED`.
  - If the dependency has not finished within about 0.5 s, the call gets `MSG_WAIT_TIMEOUT`, and the client must resend wrapped with the same id.
  - With a chain, a failure at N blocks all later queries. Recovery resends the failed queries as a new chain.
  - Telegram recommends always chaining with `invokeAfterMsg` rather than using `invokeAfterMsgs`, to keep recovery simple.
  - By default, *"the server processes parallel requests in arbitrary order."* Telegram says to use these wrappers for requests that queued up while offline, so they can be sent together.

  Source: [Telegram: Invoking API methods](https://core.telegram.org/api/invoking).
- **[Spec] XEP-0198 shows app-level ACKs are separate from TCP.**
  - Each side counts handled stanzas (`h`), and `<r/>`/`<a/>` request and report it.
  - On resume, both sides retransmit what the other has not handled.
  - The spec warns: *"Because unacknowledged stanzas might have been received by the other party, resending them might result in duplicates"*. It recommends ids for filtering.
  - It does not specify replay order.

  Source: [XEP-0198](https://xmpp.org/extensions/xep-0198.html).
- **[Practice]** Slack's legacy RTM docs warn that replies can arrive out of order because message servers are asynchronous. `client_msg_id` / `reply_to` are used to match replies. See [Slack legacy RTM API](https://docs.slack.dev/legacy/legacy-rtm-api/) (via search snippet).
- **[Theory]** Go-Back-N and selective repeat are textbook transport retransmission strategies (Kurose & Ross ch. 3, not fetched):
  - **Go-Back-N:** the receiver discards out-of-order frames, and the sender retransmits from the first lost frame.
  - **Selective repeat:** the receiver buffers out-of-order frames, and the sender retransmits only the lost ones.

  Both assume the receiver may drop or hold frames. At the app layer, a server that commits each frame immediately is neither: it delivers everything at once.

### Inferences
- **[Inference] Socket drop after a partial commit preserves order.**
  - The server reads frames one at a time and commits each before reading the next. So when the socket dies, the committed frames are exactly 1..j for some j ≤ 8, never a set with holes.
  - The client resends 1..8 in order on the new socket. Frames 1..j dedupe to their existing seqs, and j+1..8 commit in order.
  - Order is preserved, and no loss or duplicate occurs if dedupe is atomic (unique constraint on (conversation, client id) or similar).
  - Condition: the server must not still be processing leftover frames from the old, half-dead connection while it reads the new one (see Q7, "zombie connection").
- **[Inference] Refusal in the middle breaks order.** Example: window 1..8 is in flight and the server refuses 3 (rate limit, validation, transient DB error).
  - Because the server does not check `dev_seq`, it reads frame 4 and commits it, then 5..8.
  - Committed order is 1,2,4,5,6,7,8. If 3 is retried later, it gets a seq after 8.
- **[Inference] The client cannot undo the later messages.**
  - They are already committed, fanned out and possibly displayed or notified on other members' devices.
  - A recall or delete would be visible and changes content, not just order.
  - Re-sending them is a no-op because of dedupe. Deleting and re-creating them is user-visible and duplicates notifications.
- **[Inference] Go-Back-N at the app layer does not help.** "Resend 3..8" just dedupes 4..8 and appends 3 at the end. Selective repeat (resend only 3) gives the same result.
  - Neither restores order, because order is decided at commit time by the server, not by the client's resend pattern.
- **[Opinion] "Pause pipeline on first error" strategies only limit how far order breaks.**
  1. **Pause and shrink.** On the first refusal or error, stop sending new frames and wait for the in-flight results. Retry the failed one with window = 1, then grow back (for example ×2 per success up to 8, like slow start). At most W−1 = 7 already-sent messages can overtake the failed one. Most real refusals happen on a burst, so in practice it is often all 7.
  2. **Classify refusals.**
     - **Permanent** (content too large, blocked, conversation left): mark the message failed in place. It never commits, so the other messages keep their relative order. Tap-to-retry creates a new position at the end. This is the common "failed, tap to retry" UX. I have no source for which apps do exactly this.
     - **Transient** (rate limit, busy): this is where the order-breaking race happens. Reduce it by making the client avoid rate limits, for example by pacing its own sends below the server limit.
  3. **Smaller window.** W=2 or W=3 keeps most of the latency benefit for typical bursts of 2 to 3 while capping how many messages can overtake.
- **[Inference] Telegram-style chaining as an analogue.**
  - The client sends message k+1 with "after: client id of k", and the server commits k+1 only if k is already committed in that conversation. Otherwise it returns WAIT_FAILED.
  - This is a small, stateless server check. It is not `dev_seq` validation but has the same effect.
  - It is the only way to get pipelining latency together with strict order after refusals.
  - It does contradict "server does not check" literally. Worth raising with the user as the cheapest server-side step.
- **[Inference] Messages from other members interleave freely.** With any window size, messages from other senders can land between a sender's own messages. That is fine and expected: those messages are concurrent in the Lamport sense, see Q4.

### Gaps
- No public docs found on how WhatsApp, Zalo or Messenger handle a middle refusal in a pipelined burst.
- Telegram's ~0.5 s MSG_WAIT_TIMEOUT is the only concrete number found for a dependency wait.

---

## Q3. Client sequence numbers for display ordering on receivers; merging across senders

### Takeaway
Per-device counters (`dev_seq`, `inc`) can order one device's own messages on receivers, using a hold-back queue as in causal or FIFO broadcast. They do not define order between senders. Merging senders needs a total order:
- **Server seq:** the simplest, and the same for every member.
- **Lamport/HLC with a tie-break:** same for every member, but late messages must be inserted in the past, so messages jump.
- **Timestamps:** skew-dependent.

Any receiver-side reordering against arrival order creates jumps. Matrix's experience shows users perceive that as flakiness.

### Cited Findings
- **[Theory]** FIFO and causal delivery are built with per-sender counters. The receiver keeps a counter per sender and buffers ("holds back") any message whose predecessors have not arrived. See [UIUC CS425 L16 slides](https://courses.grainger.illinois.edu/CS425/fa2024/L16.FA24.pdf) (via search snippet), and Birman et al. ISIS/CBCAST (not fetched).
- **[Theory]** Causal broadcast delivers in a partial order, and different nodes may deliver concurrent messages in different orders. Total order broadcast requires every node to deliver the same sequence, typically through a single leader or sequencer, or logical clocks plus agreement. See [Goel ECE419 broadcast slides, after Kleppmann](https://www.eecg.utoronto.ca/~ashvin/courses/ece419/current/lectures/06-broadcast.pdf) (via search snippet), and [Kleppmann, Cambridge dist-sys notes](https://www.cl.cam.ac.uk/teaching/2122/ConcDisSys/dist-sys-notes.pdf) (not fetched in full).
- **[Practice] Matrix has two orders.**
  - `/sync` returns events in server arrival (stream) order.
  - `/messages` and `/context` use topological (event-graph) order.
  - After netsplits or backfill, live-syncing clients and paginating clients show different sequences. Messages "jump" when scrolling or switching clients.
  - The author calls the worst case "gaslighting" and suggests a "<some messages missing here>" placeholder for gaps.
  - MSC4033 proposes an explicit order number per event so clients can sort into `/sync` order.

  Source: [Andy Balaam, Message order in Matrix (2024)](https://artificialworlds.net/blog/2024/12/04/message-order-in-matrix).
- **[Practice]** Synapse code comments confirm that `/messages` and backfill use `(topological_ordering, stream_ordering)` while incremental `/sync` uses `stream_ordering`. This is a secondary source via search, a Synapse mirror: [forked-synapse commit](https://git.hackliberty.org/Matrix-Mirrors/forked-synapse/commit/6eb98a4f1cbc1707ebcb1b8c39ac464d31d47609).
- **[Practice]** Discord snowflake ids embed a 42-bit millisecond timestamp (`(id >> 22) + 1420070400000`), so ids sort roughly by creation time and are used for before/after pagination. See [Discord message resource docs](https://docs.discord.com/developers/resources/message.md) and [discord-api-types](https://discord-api-types.dev/api/discord-api-types-v9/interface/RESTPostAPIChannelMessageJSONBody) (via search snippets).

### Inferences
- **[Inference] What sending `dev_seq` and `inc` to receivers would buy.**
  - A receiver could detect that it got message (dev D, inc I, seq 5) before (D, I, 4) and hold 5 back. That is FIFO-per-device delivery.
  - It cannot fix the middle-refusal case of Q2. There, message 4 was committed before 3, so the server seq order is 4 before 3. A receiver that sorts by dev_seq would show 3 before 4, but a receiver sorting by server seq would not, so members could disagree unless every client applies the same rule.
  - Even if all clients agree, the display order then differs from the server/history order. Pagination, unread counts and read receipts keyed by server seq get inconsistent. This is the same problem as Matrix's two orders.
- **[Inference] Hold-back needs a timeout.** If (D, I, 3) was permanently refused, it never arrives, and holding 4 forever is a liveness failure. A gap timeout (for example 1 to 3 s), or an explicit "skip" marker from the sender, is required. `inc` helps here: a new incarnation resets expectations.
- **[Inference] Rough merge options across senders:**

  | Merge key | Same order for all members? | Jumps? | Notes |
  |---|---|---|---|
  | Server seq | Yes | Only for the sender's own optimistic bubble | Simplest |
  | Lamport/HLC with (sender, device) tie-break | Yes, once all messages are known | Yes, when a late message has a smaller clock | |
  | Corrected timestamp | Yes, if all use the same key and tie-break | Yes, and skew-dependent | |
  | Arrival order | No | No | Matrix `/sync`-style; differs per client after gaps |

### Gaps
- No public engineering write-up found from Slack, Discord or Stream Chat specifically describing receiver hold-back by per-device counter. Most rely on a server id or ts for order.

---

## Q4. Lamport, vector and hybrid logical clocks for chat

### Takeaway
- **Lamport clocks** give a total order consistent with causality (with a node-id tie-break), at the cost of one integer per message. They cannot tell concurrent messages apart from causally ordered ones.
- **Vector clocks** characterize causality exactly, but their size is O(number of devices/members), which is impractical for big groups and multi-device.
- **HLC** keeps the Lamport property with bounded size and values close to wall time, which suits a sortable "when" field.

None of them, by itself, stops late messages from jumping into the past on receivers.

### Cited Findings
- **[Theory]** Lamport (1978): if a → b (happened-before), then C(a) < C(b). The converse does not hold. Ties are broken by process id to get a total order. See [Lamport, Time, Clocks, and the Ordering of Events (1978)](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) (not fetched).
- **[Theory] HLC (Kulkarni, Demirbas et al., OPODIS 2014).**
  - Each timestamp is (l, c). `l` = max(local physical time, the largest l seen so far, including from received messages). `c` is reset when `l` advances, otherwise incremented.
  - If e → f then hlc(e) < hlc(f), and l stays close to physical time.
  - c grows only when the local clock lags a remote one, and resets as physical time advances.
  - Fits the 64-bit NTP format. One encoding is 32-bit seconds, 16-bit fraction and 16-bit c.
  - HLC values are not globally unique (a tie-break id is needed), and the converse ordering is only approximate.

  Sources: [Andy Matuschak notes on HLC](https://notes.andymatuschak.org/Hybrid_logical_clock) and [Kulkarni et al. paper PDF](https://www.cse.buffalo.edu//~demirbas/publications/hlc.pdf). I could not extract text from the PDF this session, so the bounds below are from background knowledge.
- **[Theory]** Vector clocks need one entry per process. Causal broadcast with vector clocks buffers a message until all its causal predecessors are delivered. See [UIUC CS425 L16](https://courses.grainger.illinois.edu/CS425/fa2024/L16.FA24.pdf) (via search snippet).
- **[Spec] MLS (RFC 9420) splits ordering by message type:**
  - **Commits (group state changes):** *"Applications MUST have an established way to resolve conflicting Commit messages for the same epoch"* (§14). Either prevent conflicts, which is usually done by the Delivery Service ordering them, or define rules for which Commit is canonical.
  - **Application messages may arrive out of order** (§15.3). Receivers advance the sender ratchet to the received generation counter and keep unused keys for delayed messages. They SHOULD cap how far ahead a generation may jump and how long skipped keys are kept.
  - MLS therefore does not order chat messages. It only tolerates reordering, and the per-sender generation counter works like `dev_seq`.

  Source: [RFC 9420](https://www.rfc-editor.org/rfc/rfc9420.html).

### Inferences
- **[Inference] Causal order in chat.** "Reply to X" or "message typed after seeing X" is a happens-before relation. A Lamport/HLC clock that is advanced on every received message guarantees that the reply sorts after X on every receiver. Concurrent messages from two group members get an arbitrary but consistent order through the tie-break.
- **[Inference] Cost.**
  - **Lamport:** 8 bytes per message.
  - **HLC:** 8 to 12 bytes.
  - **Vector clock:** 8 bytes × devices in the conversation, for example 200 members × 2 devices = 3.2 KB per message. Not viable.
  - **Multi-device:** each device is a separate "process". A user's devices sync clocks only through messages they observe, so a phone that was offline can produce a clock lower than the desktop's recent messages. With HLC, the physical component limits how far back it can land.
- **[Inference] Lamport/HLC guarantees nothing without a server sequencer.** Without a server, a receiver cannot know whether a message with a smaller clock is still on the way, so it must either show it late and jump, or hold back. Holding back requires knowing who might send, which is the vector-clock problem again.
- **[Inference] The server per-conversation seq already gives total-order broadcast.** It is a single sequencer. Adding client clocks only helps with (a) causal correctness across conversations or devices and (b) offline-created messages. It is not needed for "same order for every member".

### Gaps
- HLC's formal bounds (|l − pt| ≤ ε, where ε is the clock-sync error, and the counter bound c ≤ N·(ε+1)) are from my memory of the paper. I could not verify them, so check them against the PDF.

---

## Q5. Timestamp ordering with clock-skew correction (Zalo-style)

### Takeaway
The client estimates `offset = server_time − local_time` (NTP-style) and stamps messages with corrected time. Receivers sort by that timestamp. Every member sees the same order if all use the same key and tie-break. The order matches real send order only to within the offset error (≤ RTT/2 plus drift). The scheme also breaks on clock jumps, sleep/resume and buggy or malicious clients. Making the stamp monotonic per device turns it into an HLC.

### Cited Findings
- **[Theory]** NTP-style offset estimation from four timestamps (t0 client send, t1 server receive, t2 server send, t3 client receive):
  - offset = ((t1−t0)+(t2−t3))/2
  - delay = (t3−t0)−(t2−t1)
  - The error is bounded by half the round-trip delay when paths are asymmetric.

  Source: [OpenCSF 9.5 Timing in distributed systems](https://w3.cs.jmu.edu/kirkpams/OpenCSF/Books/csf/html/DistTiming.html) (via search snippet).
- **[Practice/Opinion]** Several system-design write-ups recommend using a server-issued sequence for order and the client's clock only for the displayed time. They note that a skewed clock can give a later event an earlier timestamp (the "time machine" problem). See [WhatsApp case study: server timestamps](https://dummy-bug.github.io/system-design-handbook/11-Case-Studies/03-WhatsApp/06-Deep-Dives/02-Message-Ordering/04-Server-Timestamps/) and [Time machine problem](https://dummy-bug.github.io/system-design-handbook/11-Case-Studies/03-WhatsApp/06-Deep-Dives/02-Message-Ordering/03-Time-Machine-Problem/) (secondary/educational, via search snippets), plus [Two timestamps, one message](https://kriasoft.com/ws-kit/posts/two-timestamps-one-message).

### Inferences
- **[Inference] Failure modes:**
  1. **Offset error.** At 300 ms RTT with asymmetric paths, the error can approach 150 ms. Two members sending within 150 ms of each other may be ordered against real time. All members still agree.
  2. **Clock steps.** NTP correction, the user changing the time, or a timezone/DST bug in the code can make a device's own later message sort before its earlier one. Fix: per-device monotonic rule `ts = max(corrected_now, last_ts + 1)`. That is the HLC rule.
  3. **Stale offset after sleep/resume or network change.** Re-sync the offset on every (re)connect.
  4. **Offline-composed messages.** These carry the composition time, so on reconnect they insert into the past on receivers, possibly far above the viewport. This is the jump problem again. Alternatively, restamp them at send time, which keeps them at the bottom but loses the "when written" time.
  5. **Buggy or malicious client.** It can place messages arbitrarily in the past or future. Without server validation (for example rejecting a ts outside server_now ± a few seconds), this is unbounded.
  6. **Ties.** Equal ms timestamps need a deterministic tie-break, for example (ts, sender id, dev_seq).
- **[Inference] Where timestamps fit with a server seq.** If the server assigns a per-conversation seq anyway, timestamps are best used for display ("sent 10:03") and for ordering the sender's local pending bubbles, not as the shared sort key.

### Gaps
- No public primary source found on Zalo's actual offset or ordering protocol. The user's repo `research_notes/` reportedly has the Zalo pattern; it was out of scope per the instructions and should be cross-checked there.

---

## Q6. Hybrids: lanes, batching, serial-on-error/pipeline-when-healthy

### Takeaway
- **Per-conversation lanes** stop one chat's attachment or error from blocking others.
- **Batching** several queued messages into one SEND frame committed in one transaction gives atomic, ordered commit of a burst in about one RTT. It is the client-side technique closest to strict order without extra server logic, but it does need the server to accept a batch frame.
- **Serial-on-error** (window shrinks to 1 after any refusal and regrows) is a practical compromise that limits but does not remove reordering.

### Cited Findings
- **[Spec]** Telegram suggests that requests accumulated while offline be sent together in one container, using `invokeAfterMsg` chaining to keep order. See [Telegram: Invoking API methods](https://core.telegram.org/api/invoking).
- **[Spec]** TCP is a single in-order byte stream (head-of-line blocking at the transport: a lost segment stalls all data behind it). See [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293) (not fetched).

### Inferences
- **[Inference] Lanes.**
  - Each conversation has its own outbox, window and error state.
  - Over one TCP socket, lanes still share transport head-of-line blocking (one lost packet briefly stalls all lanes), but only for a retransmission timeout, typically hundreds of ms. They do not share app-level blocking.
  - Uploads should run outside the lane, with the lane holding a placeholder (see Q1 options a and b).
- **[Inference] Batch SEND, for example up to 8 messages per frame.**
  - The server commits all of them in one transaction with consecutive seqs.
  - Order within the batch is guaranteed and all-or-nothing.
  - No middle-refusal hole, as long as the server returns per-item status and stops at the first failure, or rejects the whole batch.
  - Latency is about 1 RTT for the whole burst.
  - Costs:
    - The frame format changes.
    - One bad item fails or truncates the batch.
    - A small coalescing delay (for example 10 to 20 ms) to gather messages typed in quick succession. Batching what is already queued at send time needs no delay.
  - **[Opinion]** The best fit for "WINDOW=8 over one socket" when the server is only willing to change framing, not validate order.
- **[Inference] Serial-on-error / pipeline-when-healthy.**
  - Start with W=8. On any refusal, timeout or reconnect, drop to W=1 until the lane is clean (oldest message committed and the next few succeed), then regrow.
  - Reconnect replay with W=1 also avoids racing a zombie connection (Q7).
  - Worst-case reordering per incident is W−1 messages.
- **[Inference] Dependency chaining** (Q2) combined with lanes plus pipelining gives strict order at full speed, but needs one server check.

### Gaps
- No public data found on typical burst sizes in chat, which would show what share of messages a window of 2 to 3 would cover. This is worth measuring from our own telemetry.

---

## Q7. What TCP guarantees and does not; app-level ACKs; idempotency and dedupe with retries

### Takeaway
TCP orders bytes within one connection only. It says nothing about whether the server processed a frame, and nothing across reconnects. Correct retries need app-level ACKs plus idempotent commit keyed by client id. Ordering across a reconnect also needs the old connection's work to be fenced off.

### Cited Findings
- **[Spec]** TCP gives in-order, reliable delivery within one connection, not across connections. See [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293) (not fetched).
- **[Spec]** XEP-0198: app-level `h` counters and `<r/>`/`<a/>` track handled stanzas. Resend after a failed resume may duplicate, so receivers dedupe on ids. See [XEP-0198](https://xmpp.org/extensions/xep-0198.html).
- **[Spec] XEP-0359:**
  - `origin-id` is client-generated, used to match a reflected message, and spoofable.
  - `stanza-id` is assigned by the archiving service (the account or room) with a `by` scope. It is unique and stable within that scope and used for dedupe and MAM catch-up once verified.

  Source: [XEP-0359](https://xmpp.org/extensions/xep-0359.html).
- **[Practice]** Discord's message-create `nonce` with `enforce_nonce` is checked for uniqueness over "the past few minutes". If the same author resends the same nonce, the existing message is returned instead of a new one. See [discord-api-types RESTPostAPIChannelMessageJSONBody](https://discord-api-types.dev/api/discord-api-types-v9/interface/RESTPostAPIChannelMessageJSONBody) (via search snippet; official wording not verified).
- **[Practice]** Slack: `client_msg_id` is kept across edits, so it is the match key for the sender's echo, while `ts` is the per-channel unique id. See [Slack admin oversight API](https://docs.slack.dev/admins/admin-oversight-api) and [message event](https://docs.slack.dev/reference/events/message) (via search snippets).

### Inferences
- **[Inference] Dedupe window.** Discord's few-minute window shows a time-limited dedupe can fail for a restart after a long offline period. For a persistent outbox, the client-id uniqueness should be permanent per conversation, for example a unique index.
- **[Inference] Zombie connection race.**
  - The client sees the socket die and reconnects. The server may still hold unread frames from the old socket in its buffer or worker.
  - If the server processes old and new connections concurrently, the resend of frame 5 on the new socket can commit before the old socket's frame 4. That breaks order without any refusal.
  - Fixes:
    - (a) Server closes the old session before accepting the new one, keyed by (user, device). This is server-side but not order-checking.
    - (b) Client replays with W=1 until the oldest unacked message is confirmed.
    - (c) Dedupe plus dependency chaining.
- **[Inference] Restart.**
  - `inc` increments.
  - Messages in the outbox are replayed oldest first.
  - If the app crashed after the server committed but before the ACK was stored, the replay dedupes and returns the existing seq. This only works if the server returns the original seq on a duplicate, not just "duplicate".

### Gaps
- None beyond the above.

---

## Q8. Receive-side techniques (live push + catch-up sync, gaps, dedupe, insertion, multi-device, edits/recalls)

### Takeaway
With a per-conversation server seq, the receiver's job is to apply a contiguous seq stream. The pieces:
- Merge live pushes and catch-up pages by seq.
- Detect gaps.
- Either hold back until the gap is filled, or show and then insert.
- Dedupe by message id.
- Reconcile the sender's own optimistic bubbles.
- Buffer edits, recalls and reactions whose target has not arrived.

Seq-gap detection only works if seqs are dense, or the server can say a seq will never exist.

### Cited Findings
- **[Practice] Zulip local echo.**
  - The sender shows its message at once with a temporary id = highest seen id + 0.01. This places it just after everything seen and avoids clashing with real ids.
  - The temporary id is unique within (queue_id, local_id).
  - The server's message event carries `local_message_id` so the sender updates the existing bubble instead of adding one, then re-sorts it to its real position. This is chosen "to minimize messages jumping around".
  - The HTTP response and the event can arrive in either order.

  Source: [Zulip: Sending messages](https://zulip.readthedocs.io/en/latest/subsystems/sending-messages.html).
- **[Practice] Matrix gaps.**
  - `/sync` returns `limited: true` with a `prev_batch` token when events were skipped, and the client must backfill the gap.
  - Backfilled events are inserted in the middle of history. A "messages missing here" placeholder is suggested.
  - Late older messages placed by topological order appear high up and unseen.

  Sources: [Message order in Matrix](https://artificialworlds.net/blog/2024/12/04/message-order-in-matrix), plus Synapse commits and issues via search (for example [SYN-645](https://matrix.org/jira/browse/SYN-645) on wrong `prev_batch` tokens).
- **[Theory]** Causal-delivery hold-back: buffer a message until its dependencies are delivered. See [UIUC CS425 L16](https://courses.grainger.illinois.edu/CS425/fa2024/L16.FA24.pdf).
- **[Spec]** MLS keeps skipped keys and caps the jump-ahead window for out-of-order application messages (§15.3). It is a bounded hold-back or tolerance design. See [RFC 9420](https://www.rfc-editor.org/rfc/rfc9420.html).

### Inferences
- **[Inference] Merging live push and catch-up.**
  - Keep `last_applied_seq` per conversation.
  - On a push with seq = last+1: apply.
  - On a push with seq ≤ last: duplicate, drop, or treat as an update.
  - On a push with seq > last+1: there is a gap. Buffer the push and fetch (last, seq).
  - Catch-up pages are applied in seq order through the same dedupe.
  - Running live and catch-up together is safe because both go through one idempotent "apply by seq" function.
- **[Inference] Hold-back vs show-then-insert.**
  - **Hold-back** keeps the screen order stable. It costs about one fetch RTT of display latency on gaps (50 to 300 ms), plus a timeout if the fetch fails.
  - **Show-then-insert** gives zero added latency, but the missing message appears above already-visible ones (a jump). That is acceptable if it is off-screen or marked.
  - **[Opinion]** For a small gap (≤ a few seqs, filled within about 1 s), hold back briefly, for example up to 500 ms to 1 s, then show and insert with a marker. For a big gap (reconnect after hours), show the latest page and mark a gap placeholder, as Matrix suggests.
- **[Inference] Gap timeouts and burnt seqs.** If the server allocates a seq and the transaction then fails, the gap is permanent. Database sequences such as Postgres `nextval` are commonly non-transactional; this is background knowledge, not fetched. Options:
  - The server guarantees dense seqs, for example a counter row updated in the same transaction.
  - A fetch of the range returns an explicit "no message at seq N".
  - Otherwise the receiver must time out and accept the hole.
- **[Inference] Group with simultaneous senders.** The server seq is the single truth, and every member applies the same seq order. A's and B's concurrent messages may interleave differently from what each saw locally (their own optimistic bubble sits at the bottom). On confirmation, the bubble moves to its seq position, as Zulip does. The visible jump is at most the few messages that committed in between.
- **[Inference] Own messages from another device.**
  - Device B sees device A's messages as ordinary pushes with server seq.
  - A's own pending messages are reconciled by client id, like Zulip's `local_message_id`.
  - If A has unsent outbox items and B sends meanwhile, B's messages land first, which is correct: they really were committed first.
- **[Inference] Edits, recalls and reactions referencing an unknown message.**
  - Keep a pending-ops buffer keyed by target message id. Apply the ops when the target arrives, through push or gap fetch.
  - Give the buffer a TTL, then fetch the target explicitly.
  - For a recall, also store a tombstone so a late original is never shown. Recall must win regardless of arrival order.
  - For edits, apply by edit version (last-writer by server seq or edit counter), not by arrival.
- **[Inference] Dedupe keys.** Use the server message id or seq for incoming messages. Use the client id only to match the sender's own pending bubble. Edits reuse the id, so they are updates, not new messages (as with Slack's `client_msg_id`).

### Gaps
- No primary source found on how Slack, Discord or Stream Chat clients specifically handle push-vs-sync gaps. Matrix and Zulip are the only well-documented examples found.

---

## Case matrix (techniques × cases)

### Takeaway
Server-seq ordering on receive plus a careful sender gets "same order for everyone" in every case. Strict "the sender's send order equals the committed order" fails in exactly two send-side cases unless the server cooperates (dependency check or atomic batch), or the client gives up pipelining:
- a refusal in the middle of a pipelined window;
- concurrent processing of old and new connections.

### Cited Findings
- The cell contents are derived from the findings in Q1 to Q8 above. See the sources cited there.

### Inferences
Legend:
- **OK** = order kept.
- **BRK** = order can break (send order ≠ committed or displayed order).
- **SAME** = possibly not send order, but every member sees the same order.

Columns:
- **T1** = stop-and-wait.
- **T2** = pipeline W=8, no rule.
- **T2p** = pipeline plus pause/serial-on-error.
- **T2c** = pipeline plus dependency chain (invokeAfterMsg-style; needs a server check).
- **T6b** = batch SEND frame (atomic).
- **R-seq** = receivers sort by server seq with gap fill.
- **R-dev** = receivers hold back by (device, inc, dev_seq).
- **R-clk** = receivers sort by Lamport/HLC.
- **R-ts** = receivers sort by skew-corrected timestamp.

| Case | T1 | T2 | T2p | T2c | T6b | R-seq | R-dev | R-clk | R-ts |
|---|---|---|---|---|---|---|---|---|---|
| 1:1 burst (5 msgs) | OK; slow (+4 RTT) | OK; fast | OK | OK | OK; ~1 RTT | OK | OK | OK | OK if per-device monotonic |
| Group, simultaneous senders | OK per sender; interleave = SAME | same | same | same | same | SAME (single sequencer) | Per-sender OK; cross-sender order undefined, needs a merge key | SAME (tie-break); late msgs jump | SAME; order only as good as skew (≤ RTT/2) |
| Retry after refusal of msg k | OK (nothing behind k was sent) | BRK: up to 7 later msgs commit before k | BRK, but limited to the ones already in flight; then serial | OK: later msgs get WAIT_FAILED and are resent after k | OK if batch stops at the first failure | Shows committed order (k after later msgs) = SAME | Can show send order, but disagrees with history and needs a timeout if k never commits | Clock from send time puts k back in place but jumps | Same as R-clk |
| Socket drop mid-window | OK | OK (committed set = prefix; dedupe on resend) | OK | OK | OK (batch atomic) | OK | OK | OK | OK |
| Zombie old connection still processing | OK (≤1 in flight) | BRK possible | OK if reconnect replays with W=1 | OK | BRK possible across batches | SAME | Can repair display only | Can repair display only | Can repair display only |
| Restart with unsent outbox | OK (outbox replayed in order; dedupe) | OK if replay is in order and the server returns the existing seq on dup | OK | OK | OK | OK | OK (new `inc` resets the counter) | OK | Depends: composition-time stamps jump into the past; send-time restamps do not |
| Offline then reconnect (sender) | OK; slow drain (N·RTT) | OK; fast drain | OK | OK; Telegram recommends this case | OK; best (1 frame) | OK | OK | Msgs land in the past, jump | Same as R-clk |
| Offline then reconnect (receiver) | n/a | n/a | n/a | n/a | n/a | OK via catch-up; gap placeholder if large | Needs a per-device state for every sender | Insertions into the past | Insertions into the past |
| Multi-device (same user) | OK per device; devices interleave = SAME | same | same | Chain is per device; cross-device = SAME | same | SAME; own msgs reconciled by client id | Per-device OK; needs a merge key | SAME with tie-break; an offline device's msgs jump | SAME; skew differs per device |
| Attachment uploading in the outbox | OK but HOL: later msgs wait for the upload (≈16 s for 10 MB at 5 Mbps) | If upload is out of band and the slot is released, the attachment lands later = BRK by design | same | Holding the slot blocks; releasing it = BRK by design | Batch excludes the pending upload | Shows commit order | Can hold back later msgs (HOL on receivers) | Stamp at pick time puts it back in place, with a jump | Same as R-clk |
| Recall/edit before target arrives | n/a (send side: send after the target commits) | Recall may commit before the target if pipelined. Harmless if the server rejects it or the receiver keeps a tombstone | OK | OK | OK if in the same batch | OK with a pending-ops buffer plus tombstone | Same | Same | Same |

- **[Opinion] Overall recommendation from the matrix** (to be checked against Zalo notes in `research_notes/`):
  1. Keep R-seq as the shared display order.
  2. On send, use T2p (serial-on-error, W=1 on reconnect replay) as the client-only option.
  3. Propose either T2c (a "prev client id committed?" check) or T6b (batch frame) as the smallest server change that makes the refusal row OK.
  4. Don't make receivers order by dev_seq or timestamps. That creates a second order that disagrees with history (see Matrix).

### Gaps
- The matrix is analytic, not empirical, and none of the cells was tested against real apps.
- Zalo's actual behaviour should be compared from the repo's Zalo notes, which were out of scope here.
