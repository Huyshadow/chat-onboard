# Telegram MTProto: update sequencing, gaps and read receipts (official protocol docs)

Sources: core.telegram.org pages fetched 2026-12-10 (Layer 225 shown on method pages). All items below are from official docs unless labelled "unofficial". Fetched via a summarising tool, so quotes are short fragments; the paraphrase is mine. Nothing was run against a live Telegram server.

Our app for comparison: global pts + getDifference; rows above a pts hole are saved and drawn at once but pts stays below the hole; per-chat synced_id was dropped; DELIVERED up to newest saved per-chat server_id; READ up to newest shown message id, even while a pts hole is open.

## 1. How pts, qts, seq, date and per-channel pts work; what a gap is; the 0.5 s rule; when getDifference / getChannelDifference are called

### Takeaway
Telegram has independent "message boxes", each with its own pts counter: one common box (private chats + basic groups), one per channel/supergroup, one secret-chat box (qts). An update carries `pts` (box state after it) and `pts_count` (how many events it holds); the client applies it only if `local_pts + pts_count == pts`, and otherwise ignores it (already applied) or treats it as a gap. A gap is waited on up to 0.5 s, then filled with `updates.getDifference` (common/secret) or `updates.getChannelDifference` (one channel).

### Cited Findings
- Each event in a message box has a unique auto-incremented pts; secret chats and certain bot updates use qts instead; boxes are completely independent and each pts sequence belongs to one box — [Working with Updates](https://core.telegram.org/api/updates)
- Boxes: common box = updateNewMessage / updateEditMessage / updateDeleteMessages (private chats and all basic groups share one message-ID and pts sequence); each channel/supergroup has its own box (updateNewChannelMessage etc.); secret chats use qts. Scheduled-message updates carry no pts/qts and have their own ID sequence — [Working with Updates](https://core.telegram.org/api/updates); [Channels](https://core.telegram.org/api/channel) ("all basic groups and all private chats share the same, single message ID and PTS sequence")
- `pts_count` = number of events in the update; "with some exceptions" it is treated as 0 — [Working with Updates](https://core.telegram.org/api/updates)
- Rule for pts: if `local_pts + pts_count === pts` apply; if `>` pts, already applied, ignore; if `<` pts, there is a gap that must be filled. Example: local 131, incoming pts 132 with count 1 is applied and local becomes 132 — [Working with Updates](https://core.telegram.org/api/updates)
- Rule for seq (on `updates` / `updatesCombined` only): `seq_start == 0` means unordered, apply at once; `local_seq + 1 == seq_start` apply; `local_seq + 1 > seq_start` ignore; `local_seq + 1 < seq_start` gap, use getDifference. After applying, local seq (unless 0) and date are updated — [Working with Updates](https://core.telegram.org/api/updates)
- Common state = `updates.State {pts, qts, date, seq, unread_count}`; channel state is just the channel's pts; secondary (secret) state is qts — [updates.state](https://core.telegram.org/constructor/updates.state); [Working with Updates](https://core.telegram.org/api/updates)
- Gap in seq, pts, qts or version triggers recovery. Wait rule: "it may be useful to wait up to 0.5 seconds in this situation"; if the gap is not filled by another incoming update within 0.5 s, the client starts manual gap filling (server may have reordered updates). The wording is advisory ("may be useful"), not mandatory — [Working with Updates](https://core.telegram.org/api/updates)
- Other triggers for difference calls: server notification of a new session, update deserialization failure, shortened update lacking chat/user data, 15+ minutes without updates, or the server sending `updatesTooLong` / `updateChannelTooLong` — [Working with Updates](https://core.telegram.org/api/updates)
- `updatesTooLong` / `updateChannelTooLong` mean too many updates are queued to deliver over the socket; they do not necessarily mean the box size limit was reached. `updateChannelTooLong` carries optional pts; if the client has no stored pts for that channel it starts from the given pts — [updateChannelTooLong](https://core.telegram.org/constructor/updateChannelTooLong); [Working with Updates](https://core.telegram.org/api/updates)
- Paging: `updates.differenceSlice` means the diff was too large for one reply; client must save `intermediate_state` and repeat. Channels do the same with pts until a result is `final`. Recommended `limit`: 10-100 for channels, 1000-10000 otherwise (getChannelDifference page: ordinary users should pass 10-100) — [Working with Updates](https://core.telegram.org/api/updates); [updates.getChannelDifference](https://core.telegram.org/method/updates.getChannelDifference)
- Do not re-invoke getChannelDifference after a `final` result unless the user has opened the channel; for open channels re-poll after the returned `timeout` (1 s if absent), limited to 10 channels — [Working with Updates](https://core.telegram.org/api/updates)
- `getDifference` params: pts, date, qts, optional pts_limit / pts_total_limit / qts_limit. `pts_total_limit` is for "fast updating": if `pts + pts_total_limit < remote pts`, `differenceTooLong` is returned. Results: differenceEmpty, difference, differenceSlice, differenceTooLong — [updates.getDifference](https://core.telegram.org/method/updates.getDifference)
- Message IDs come from separate sequences (common for private+basic groups, one per channel, secret, scheduled, quick-reply); `random_id` dedups send calls and `updateMessageID` links random_id to the real id — [Working with Updates](https://core.telegram.org/api/updates)
- Gap-filling by getMessages: the docs describe tracking known message-ID ranges that do not contain gaps; holes are filled with `messages.getMessages` (private/basic groups) or `channels.getMessages` (channels), up to 200 IDs per call; deleted ids come back as `messageEmpty`; `messages.getHistory` cannot be used to fill channel gaps because it is limited by the box size — [Working with Updates](https://core.telegram.org/api/updates) (summariser paraphrase; re-read the "Recovering gaps for very old messages" section for exact wording before quoting)

### Inferences
- A Telegram pts hole is a hole in a per-box event counter, not in message ids. Message ids in a chat can have holes (deleted, other box), so the protocol uses pts for ordering/applying and separately message-id range tracking for history.
- The doc rule "apply only if local_pts + pts_count == pts" means an official client does not apply an update above a hole. That is stricter than our design, which saves and draws rows above the hole. The docs do say to wait briefly and then fetch the difference, so the hole is normally closed in under about a second plus one RPC. The docs do not describe a "show now, advance pts later" mode. (Inference from absence; the docs are silent on UI behavior.)
- The docs give no maximum time to keep a hole open beyond the 0.5 s wait; after it the client is expected to call getDifference.

### Gaps
- The docs do not say whether a client may display (not apply) an out-of-order update during the 0.5 s wait or during the difference call. The UI behavior is client-defined.
- No official number for how often servers reorder or how long gaps really last.

## 2. differenceTooLong / channelDifferenceTooLong: what the client must do with local history

### Takeaway
`differenceTooLong` gives only a new pts: the client must use it as the new state and refetch, and old gaps are filled on demand by getMessages. `channelDifferenceTooLong` returns the channel's `dialog` (carrying the latest pts to reset the channel state) plus the latest messages, not messages from the passed pts. The docs do not literally say "delete local history" or "set top message"; they say re-fetch latest state and fill older gaps manually if needed.

### Cited Findings
- `updates.differenceTooLong#4afe8f6d pts:int`: "The difference is too long, and the specified state must be used to refetch updates." — [updates.differenceTooLong](https://core.telegram.org/constructor/updates.differenceTooLong)
- `updates.channelDifferenceTooLong` fields: `dialog` ("Dialog containing the latest PTS that can be used to reset the channel state"), `messages` ("The latest messages (not starting from the passed pts, just the latest messages)"), `chats`, `users`; also optional `final` and `timeout` — [updates.channelDifferenceTooLong](https://core.telegram.org/constructor/updates.channelDifferenceTooLong); [updates.getChannelDifference](https://core.telegram.org/method/updates.getChannelDifference)
- Message boxes have a fixed size (the page gives about 100000 events for channels and 5000000 for the common box). A request with pts < latestPts - size returns the TooLong variant; "very old messages with a pts < (latestPts - size) will be deleted from a message box" — [Working with Updates](https://core.telegram.org/api/updates)
- Required client behavior: "re-fetch the latest state for that message box" and fill older gaps manually with `channels.getMessages` / `messages.getMessages` "if necessary" (e.g. when the user scrolls back). Where a gap cannot be filled via getChannelDifference/getDifference, the pts state is refetched from scratch — [Working with Updates](https://core.telegram.org/api/updates)
- The `dialog` constructor holds `top_message` ("The latest message ID"), `read_inbox_max_id`, `read_outbox_max_id`, `unread_count`, and `pts` (flags.0, channels) — [dialog](https://core.telegram.org/constructor/dialog)

### Inferences
- The "dialog reset" in the TooLong case is: take dialog.pts as the new channel state, take dialog.top_message and the returned latest messages as the new top of the visible history, and treat everything between the old local top and the returned messages as an unknown range. The "unknown range" part is my reading of the doc's "known message ID ranges that do not contain gaps" advice; it is not stated as a rule for the TooLong case.
- Telegram clients keep a range-based notion of what history is complete ("known ranges without gaps"); this is the closest thing to our dropped synced_id, but it is per-range and is a client-side practice described in the doc, not a server field.

### Gaps
- The exact sentence about whether local messages below the new top must be deleted was not seen in the fetched text. Treat "does not say to discard" as a finding of the summarised fetch, not as verified absence; re-read the page section "Recovering gaps for very old messages" if this point matters.
- TDLib/tdesktop actual behavior on TooLong (e.g. drop local history and show only latest) was not checked (unofficial/implementation-level; not fetched).

## 3. Is there a per-chat "fully synced up to message X" cursor besides pts, top_message, read_inbox_max_id, read_outbox_max_id?

### Takeaway
No such server-side or protocol-defined cursor was found. The protocol state per chat is: box pts (common global; per channel), plus dialog fields top_message, read_inbox_max_id, read_outbox_max_id, unread_count. The "no-gaps range" tracking is a client-side recommendation.

### Cited Findings
- Common state is the single `updates.State`; channel state "is represented simply by the pts"; initial channel pts comes from the `dialog` constructor, `channelFull` or `updateChannelTooLong` — [Working with Updates](https://core.telegram.org/api/updates); [updates.state](https://core.telegram.org/constructor/updates.state)
- The Dialog constructor lists: top_message, read_inbox_max_id, read_outbox_max_id, unread_count, unread_mentions_count, unread_reactions_count, pts (channels), plus draft, folder, etc. No "synced up to" field — [dialog](https://core.telegram.org/constructor/dialog)
- All private chats and basic groups share a single pts and message-id sequence, so there is no per-chat pts for them (our global pts is the same shape) — [Channels](https://core.telegram.org/api/channel)
- Doc advice to track "known message ID ranges that do not contain gaps" — [Working with Updates](https://core.telegram.org/api/updates)

### Inferences
- Our dropped per-chat synced_id has no direct protocol counterpart; the nearest ideas are the channel pts (per channel state) and the client-side no-gap range list. For private chats and basic groups, global pts alone is the cursor.
- Telegram channels have per-channel pts; our app has one global pts for all chats, matching Telegram's common box but not its channel boxes.

### Gaps
- Docs on forum topics' per-topic read state were not fetched.
- Not checked: whether any `messages.getPeerDialogs`/`getDialogs` note mentions sync cursors.

## 4. Read state: messages.readHistory / channels.readHistory max_id; waiting for gaps; updateReadHistoryInbox/Outbox; read_outbox_max_id; is there "delivered"?

### Takeaway
The client sends `max_id`: all messages with id <= max_id are marked read; ids above stay unread. No official doc says to wait for gaps before reading, and none says to read only up to a "synced" point. Read state is a single high-water mark per direction (read_inbox_max_id / read_outbox_max_id); there is no delivered receipt for regular chats.

### Cited Findings
- `messages.readHistory#e306d3a peer:InputPeer max_id:int = messages.AffectedMessages`: "a positive value limits the read to messages with IDs less than or equal to that value. Messages with higher IDs stay unread". Users only (not bots); result carries pts and pts_count — [messages.readHistory](https://core.telegram.org/method/messages.readHistory)
- `channels.readHistory#cc104937 channel max_id = Bool`: "ID of message up to which messages should be marked as read"; users only; returns plain Bool (no pts) — [channels.readHistory](https://core.telegram.org/method/channels.readHistory)
- Neither method page contains a rule about gaps, pending updates, or "read only what you have synced". Errors listed: MSG_ID_INVALID, PEER_ID_INVALID, CHANNEL_PRIVATE, CHAT_ID_INVALID — [messages.readHistory](https://core.telegram.org/method/messages.readHistory); [channels.readHistory](https://core.telegram.org/method/channels.readHistory)
- `updateReadHistoryInbox`: fields folder_id, peer, max_id ("Maximum ID of messages read"), still_unread_count, pts, pts_count; it is a pts-carrying update in the common box, so it participates in gap detection — [updateReadHistoryInbox](https://core.telegram.org/constructor/updateReadHistoryInbox)
- `updateReadHistoryOutbox`: peer, max_id ("Maximum ID of read outgoing messages"), pts, pts_count — [updateReadHistoryOutbox](https://core.telegram.org/constructor/updateReadHistoryOutbox)
- `updateReadChannelInbox`: channel_id, max_id ("Position up to which all incoming messages are read"), still_unread_count, pts (channel box) — [updateReadChannelInbox](https://core.telegram.org/constructor/updateReadChannelInbox)
- `updateReadChannelOutbox`: channel_id, max_id only (no pts) — [updateReadChannelOutbox](https://core.telegram.org/constructor/updateReadChannelOutbox)
- Dialog: `read_inbox_max_id` "Position up to which all incoming messages are read", `read_outbox_max_id` "Position up to which all outgoing messages are read" — [dialog](https://core.telegram.org/constructor/dialog)
- Delivery-ish methods that exist: `messages.receivedMessages(max_id)` "Confirms receipt of messages by a client, cancels PUSH-notification sending" (users only; max_id = maximum message ID available in the client) — [messages.receivedMessages](https://core.telegram.org/method/messages.receivedMessages). `messages.reportMessagesDelivery(peer, id[])` is only for Telegram Gateway verification messages — [messages.reportMessagesDelivery](https://core.telegram.org/method/messages.reportMessagesDelivery)
- Neither of those two methods produces a visible "delivered" update to the sender in the docs fetched; the sender-facing signals documented are only the read_outbox updates above (the search for an official "delivered" statement returned nothing) — see the search result list in [Telegram docs search](https://core.telegram.org/method/messages.reportMessagesDelivery.md)

### Inferences
- Telegram has no per-message or per-chat DELIVERED receipt for regular users in the protocol docs: sender UI shows sent (server accepted) vs read (read_outbox_max_id >= id). This confirms the user's belief only as "no documented delivered receipt"; I did not find an official sentence stating "there is no delivered status".
- `messages.receivedMessages` is a client-to-server ack whose documented effect is cancelling push notifications. That is the closest analogue to our DELIVERED, but it does not drive a sender-visible state in the docs. It takes max_id "available in the client", which is consistent with sending up to the newest locally saved id; the docs do not say anything about gaps there either.
- Because readHistory/receivedMessages docs are silent on gaps, an official-docs argument cannot be made either for or against sending READ up to the newest shown id while a pts hole is open. Telegram's read marker is a monotone high-water mark ("all messages up to max_id"), so reading up to a shown id implicitly marks lower unseen ids as read.
- Since inbound `updateReadHistoryInbox` carries pts, a read on another device is itself subject to the same hole/ordering rules; `updateReadChannelOutbox` carries no pts, so it is applied unordered.

### Gaps
- No official sentence found on "delivered" absence, on how clients choose max_id when history has holes, or on read-before-sync. Client behavior (tdesktop/TDLib) is not covered here.
- Business connection and forum-topic read variants (`messages.readDiscussion`, topic reads) not checked.

## 5. Persisting pts; cold start (getState vs getDifference)

### Takeaway
Yes, the client should persist pts, qts, seq and date. First login: call `updates.getState` once to store the starting state. Every later startup: call only `updates.getDifference` with the saved state; channels are caught up lazily via `updateChannelTooLong` returned in that response, not by calling getChannelDifference per channel.

### Cited Findings
- First login: "a call to updates.getState has to be made to store the latest update state." — [Working with Updates](https://core.telegram.org/api/updates)
- Startup: "On startup, only updates.getDifference should be called, to fetch updates received while the client was offline" — [Working with Updates](https://core.telegram.org/api/updates)
- Clients should persist their local pts, qts, seq and date to resume after restarts — [Working with Updates](https://core.telegram.org/api/updates)
- Channels that need catching up are signalled by `updateChannelTooLong` in the getDifference reply; the initial channel state can come from the `dialog` constructor when fetching dialogs — [Working with Updates](https://core.telegram.org/api/updates)
- The common state can also come from `updates.differenceTooLong` (it returns a pts to use) — [Working with Updates](https://core.telegram.org/api/updates)
- If the saved pts is too old (below latest minus box size), getDifference returns `differenceTooLong` with a fresh pts, and the client must refetch from there — [Working with Updates](https://core.telegram.org/api/updates); [updates.getDifference](https://core.telegram.org/method/updates.getDifference)

### Inferences
- Because the saved pts is the only per-box cursor, a client that saves rows above a hole but keeps pts below it (our design) matches the "persist pts" rule: the next getDifference from the old pts re-delivers the hole's events and the rows above it, and `pts + pts_count` dedup ("already applied, ignore") covers the duplicates. Telegram docs do not describe saving above-hole rows, so this is only an analogy.
- Persisted pts must therefore only advance on contiguous application; the docs' rule `local_pts + pts_count == pts` enforces exactly that.

### Gaps
- The docs do not say whether the stored pts should be written before or after the matching message rows are committed (atomicity of save and pts advance).
- Not verified for Dec 2026 beyond the Layer 225 pages fetched; no changelog was checked for recent changes to the updates article.
