**Short version.** Messages stay on `pts` + `getDifference`. Reactions get their own numbered queue **per chat**, and each device keeps a reaction cursor per chat (`conv_state.react_cursor`). A tap is drawn at once and kept in localStorage until the server ACKs it. The server dedupes by `client_react_id`, locks the message row, bumps `reaction_revision`, then takes the chat's `react_head`, adds 1 and writes **one** queue entry for the whole chat. Online member devices get `SIGNAL_REACT {conv, latest}` and PULL that chat from their cursor over HTTP. Only a SIGNAL-triggered pull on a caught-up chat animates; reconnect pulls never do.

Status: per-chat numbering picked 30 Nov. Matches the Client DB and Reaction Sequence Diagram pages. Not yet approved as a whole; see §10. Nothing built.

**Requirements**

- **R1 Multi-device sync:** no lost or duplicate reaction; convergence p95 ≤ 1 s.
- **R2 Offline → online:** catch-up without lag; no animation replay for old reactions; no reaction received while offline is lost.

---

## 1. Approaches considered

| Approach | Why not / why |
| --- | --- |
| Reactions inside `pts` (today, #224–#230) | Every batch bumps every member's `pts`; reaction floods slow message sync and `getDifference` |
| `prev_rev → rev` push, no queue | A missed push is only seen on that message's next push; needs a "close the connection" rule and a separate `react_since` pull |
| v2 per-device queue for messages and reactions | Moves messages too; one row per member device per batch |
| Per-user reaction queue | One row per member per batch, a lock per member, and EVICTED can't tell which chats were missed without an extra table |
| **Per-chat reaction queue, SIGNAL → PULL (chosen)** | Message path untouched; one row per batch; no-hole numbering per chat gives gap detection and offline catch-up; EVICTED names the chat |

---

## 2. Data model

| Where | What | Notes |
| --- | --- | --- |
| Server `message_reactions` | Existing rows (message, person, icon, count) | Source of truth |
| Server `messages.reaction_revision` | +1 per batch that touches the message | Exists |
| Server dedupe | Seen `client_react_id` | Exists in `ApplyBatch` |
| Server `react_head` (new) | Last `react_id` per chat | Locked once per batch, taken last |
| Server `react_queue` (new) | `(conv_id, react_id, msg, rev, counts, changes, added[])`, `react_id` +1 per chat | Limit N entries / D days per chat → `EVICTED`. Needs DB approval |
| Client localStorage `pending_reacts:{user}:{device}` | Un-ACKed taps in tap order | Exists (#230). Cap + drop after 1 day |
| Client `message_reacts` | Absolute count per (message, user, emoji) | Written only by queue entries, message rows and reloads, never by an ACK |
| Client `messages.reaction_rev` | Rev the local counts came from | Skip anything with `rev ≤ reaction_rev` |
| Client `pending_msg_reacts` (new) | `(conv_id, msg, rev, counts)` for entries whose message isn't stored yet | Keeps only the highest `rev`; merged when the message arrives; dropped after 1 day |
| Client `conv_state.react_cursor` | Last applied `react_id` for that chat | One per chat. `pts` stays in `account_store` |
| Client `conv_state.react_unread` | "New reaction on my message" in this chat | Set and cleared in §5.6 |

---

## 3. Sending (R1: no loss)

1. **Tap.** New `client_react_id`; draw at once as an overlay; save to localStorage.
2. **Queue.** `react(msg, emoji, add | clear, client_react_id)` → send queue, flush every 300 ms, ≤ 12 per chat per batch.
3. **Send.** `REACT` batch over the socket.
4. **ACK** `{client_react_id, rev}`: stop resending, drop the tap from localStorage. Writes nothing to the local DB; the overlay stays until my own entry is applied (§5.3). Why: the queue is the only writer of counts. If the ACK set `reaction_rev` without the counts, the real entry with the same `rev` would be skipped and the counts would stay wrong.
5. **Network error.** Retry the same batch with the same ids. App quit → flush first.
6. **Tap on an unsent message.** Server maps `client_msg_id → server_id`.

---

## 4. Server (R1: no duplicate)

One transaction per batch in `ApplyBatch`:

1. `client_react_id` seen → skip, ACK with the current `rev`.
2. New → lock the message row, apply `+1` / `clear` to `message_reactions`, `reaction_revision += 1`.
3. Lock the chat's `react_head` **last** (shortest hold), `+1` per touched message, append one `react_queue` entry per touched message: `{msg, rev, counts {emoji: n}, changes {uid: {emoji: count}}, added[]}`. Counts are absolute, so applying an entry twice changes nothing. A user can hold a count above 1 for one emoji (multi-react), so this is not a present/absent set.
4. Commit → ACK the sender → `SIGNAL_REACT {conv, latest}` to every online member device, merged per device and chat (a burst sends only the latest).
5. **Remove** the `user_pts` react fan-out.

**Endpoints**

- `PULL reacts {conv, from, limit}` → entries + `hasMore`, or `EVICTED {conv}` when `from` is older than the chat's kept window. Batched form `{chats: [(conv, from)]}` for reconnect.
- `GET reacts {conv, msgs}` → `set + rev` per message and the chat's `head`, from one read. Used after EVICTED.
- `GET react_heads` → `[(conv, head)]` for my chats, paged. Used on reconnect (§6).
- Membership is checked on every pull. Entries from before I joined are never returned.
- **Heartbeat:** the client sends the open and visible chats with their `react_cursor`; the server replies with the heads that are newer. A lost SIGNAL on anything on screen is caught within one heartbeat; off-screen chats catch up on open, focus or reconnect.

---

## 5. Receiving (R1: convergence)

### 5.1 Pull triggers

`SIGNAL_REACT` or heartbeat head > `react_cursor` for that chat, opening the chat, focus, reconnect (after messages). One pull per chat at a time; a SIGNAL during a pull raises the target and runs one more.

### 5.2 Apply

Entries in `react_id` order; one local transaction per page: counts and `reaction_rev` (skip counts if `rev ≤ reaction_rev`), `react_cursor = page end`. Duplicate `react_id ≤ react_cursor` → skip. Crash before commit → cursor not moved → the next pull brings it again. Redraw only visible messages. A row that scrolls into view reads its reactions from the local DB / store, never from a kept object, so changes made while it was off screen show.

### 5.3 My own entry

Match by `client_react_id`, clear the overlay and show the real count after commit (no +2, no flicker). ACK and entry can arrive in any order; a late ACK is a no-op.

### 5.4 Animation

Animate only when the pull came from a SIGNAL while that chat was caught up (`react_cursor` = latest before it) and the message is on screen. `added[]` says which icons to play. Reconnect, focus, open and reload pulls never animate.

### 5.5 Reaction before its message

The message row doesn't exist yet, so there is no `reaction_rev` to compare with. The entry goes to `pending_msg_reacts` (highest `rev` kept) and the cursor moves on. When the message is saved, in the same transaction: if the pending `rev` > the message's `reaction_revision`, apply its counts and rev, then delete the pending row. Never animates. Rows older than 1 day are dropped; the message will bring its own counts with history.

### 5.6 Reaction unread

- **Set** when an applied entry's `added[]` has another user's reaction on **my** message and the chat isn't open.
- **Clear** when I open the chat: the client sends `REACT_READ` (exists, v9). My other devices get the `react_read` update through `pts` (it's per user, rare) and clear it too.
- Removing a reaction doesn't clear it.

### 5.7 Join and leave

- **Join:** `react_cursor = chat head` at join time; reactions on older messages come with history.
- **Leave:** stop pulling that chat; the server rejects pulls for it.

---

## 6. Offline → online (R2)

1. Reconnect → `getDifference` for messages (fully caught up first).
2. `GET react_heads` → `[(conv, head)]`; compare with local `react_cursor`.
3. Pull the changed chats: open and visible chats first, the rest in the background, batched `PULL`, paged until `hasMore = false`, no cap.
4. Apply in the worker, one transaction per page, redraw visible messages only, no animation.
5. `EVICTED {conv}` → §6.1.

### 6.1 EVICTED

EVICTED is a reply of the reaction PULL, not a separate protocol. A device gets it for a chat when its `react_cursor` is older than what the server still keeps for that chat.

- **When:** back online after more than 7 days, or after the chat got more than N entries (sooner in busy groups), or a laptop waking from a long sleep. Never for a device that stays online (it pulls on every SIGNAL) and never for a newly joined chat (it starts at the head).
- **Reload:** `EVICTED {conv}` → load the chat's reactions; the server returns `set + rev + head` from **one read**, so `head` matches the snapshot. One local transaction: replace `message_reacts(conv)`, set `reaction_rev`, `react_cursor = head`. The page sends only the messages stored locally (open decision §11.2; the diagram loads the full set).
- **Cursor rule:** the cursor is always the `head` that came with the snapshot. Never a later number (e.g. a SIGNAL that arrives during the reload): that would skip the entries between the snapshot and that number. Other messages get their reactions with history (message rows already carry `reactions` + `reaction_revision`, applied only when newer).
- **My unsent taps** live in localStorage as overlays, not in `message_reacts`, so the reload can't wipe them. They are resent after the reload with the same ids.
- SIGNALs during the reload only queue another pull.

---

## 7. Restart after a crash

1. Read pending taps from localStorage (tap order).
2. PULL first (§6), draw the synced state.
3. Resend with the **same** ids in the same order. Server: seen → skip, new → apply. ACK → clear the taps.

Syncing first means old data never overwrites new and nothing is counted twice.

---

## 8. Requirements check

| Requirement | Covered by |
| --- | --- |
| R1 no loss | localStorage until ACK; reaction + queue entry in one server transaction; no-hole numbering per chat; pull from cursor; heartbeat for visible chats; `pending_msg_reacts` |
| R1 no duplicate | `client_react_id` dedupe; skip `react_id ≤ react_cursor`; absolute counts + `rev`; overlay cleared after commit |
| R1 p95 ≤ 1 s | Estimate about 0.5 s: 300 ms flush + RTT + transaction + SIGNAL + HTTP pull + local transaction. **Must measure** |
| R2 no lag | Changed-chats list, visible chats first, paged pull in the worker, visible-only redraw |
| R2 no replay | Only SIGNAL-triggered pulls on a caught-up chat animate |
| R2 nothing lost | Pull has no cap; `EVICTED` → reload local messages; history carries the rest |

---

## 9. Trade-offs

**In one line.** A per-chat reaction queue gives exact sync and simple catch-up with one queue row per batch and no change to messages; the price is a short lock on a busy chat's head, one extra round trip, and one cursor per chat on the client.

### What we gain

- **Messages untouched.** Reaction floods no longer bump `pts` or slow `getDifference`.
- **Cheap writes.** One queue row per touched message per batch, whatever the group size.
- **Gaps are visible.** No-hole numbering per chat shows a missed entry at once; no "close the connection" rule.
- **One catch-up path.** Live, open, reconnect, restart all use the same pull.
- **Order and duplicates don't matter.** Absolute counts + `rev`.
- **EVICTED is exact.** It names the chat; no extra table.
- **Visible first comes free** on reconnect, because cursors are per chat.

### What we give up

| Cost | When | Impact |
| --- | --- | --- |
| Chat head lock | Every batch | All reaction batches in one chat queue on its head. Each holds it briefly (taken last, 1 insert per message). A very busy chat is the main risk to p95 ≤ 1 s |
| Hot message | Many people react to one message | Batches serialize on the message row lock first |
| Extra round trip | Every live update | SIGNAL → HTTP PULL adds about 1 RTT compared with pushing the data |
| Pull storm | Burst in a big group | About 1 pull per online member device per signal (1,000 for 500 × 2); merged signals and one pull per chat at a time keep it bounded |
| Reconnect call | Every reconnect | `GET react_heads` lists every chat; paged for users with thousands of chats |
| Many cursors | Always | One `react_cursor` per chat on the client |
| Heartbeat payload | Every heartbeat | Visible chats + cursors up, newer heads down |
| Storage + eviction | Always | Queue grows until N / D per chat; an evicted chat reloads its local messages' reactions |
| `pending_msg_reacts` | Reaction before its message | Small extra table and merge on message save |
| Animation gate | During catch-up | A real live reaction that lands while that chat is still catching up won't animate |
| Build cost | Once | Two server tables + migration (approval), pull + heads endpoints, heartbeat field, client cursors + puller + pending table; remove reactions from `pts` and rewrite #224–#230 tests |

### Compared with the other approaches (500-member group, 2 devices each)

|  | Reactions in `pts` (today) | `prev_rev → rev` push | Per-user queue | **Per-chat queue** |
| --- | --- | --- | --- | --- |
| Rows written per batch | about 500 `user_pts` + message ops | 0 | about 500 | **1 per touched message** |
| Locks per batch | message + 500 `user_pts` | message | message + 500 `react_head` | message + 1 chat head |
| Slows message sync | Yes | No | No | No |
| Missed update seen | At once (pts gap) | Next push on that message | At once | At once |
| Offline catch-up | `getDifference` | `react_since` pull + index | One pull stream | Changed-chats list + pulls, visible first |
| EVICTED knows the chats | n/a | n/a | Needs `react_evicted` | Yes |
| Live latency | Push | Push | SIGNAL + PULL | SIGNAL + PULL |
| Lost / duplicate | No | Relies on close-on-drop | No | No |

### Reliability, time, concurrency

- **Reliability:** no loss as long as the server transaction commits (reaction + queue entry together) and taps reach localStorage. Weak spot: crash before localStorage hits disk.
- **Time:** about 0.5 s estimated end to end; the 300 ms flush is most of it. Reconnect cost grows with changed chats and missed entries, capped by eviction.
- **Concurrency:** the message row lock orders reactions on one message; the chat head lock orders entries in one chat and is taken last to keep it short.

---

## 10. Risks

1. **Busy chat / hot message.** All batches in a chat serialize on its head; a 25 Nov spam test settled in about 20 s without batching. Measure first.
2. **Crash before localStorage reaches disk** loses that tap (rare, accepted).
3. **Off-screen chats** with a lost SIGNAL stay behind until opened, focused or reconnected (by design; they aren't visible).

---

## 11. Open decisions

1. Queue limit N / D per chat (proposed 10k entries / 7 days).
2. EVICTED reload: local messages only (this page) or the chat's full reaction set (the diagram). Full can be very large for a big chat.
3. DB change (`react_head`, `react_queue`) needs approval.
4. PR plan: new stacked draft on #230, or rewrite #224–#230.

---

## 12. Measuring (`scripts/react-crowd.mjs`)

1. p95 tap → every online member device shows the same counts.
2. Kill connections and the app at random during a flood: 0 lost, 0 duplicate.
3. Device offline during 10k reactions: time until the visible chat is correct, UI never stalls, 0 animations from the pull.
4. Drop the last SIGNAL on an open chat: heartbeat catches it.
5. Reaction delivered before its message: counts correct once the message arrives.

## Sources

- Diagram pages "Client DB (ERD)" and "Reaction Sequence Diagram" (v1 pages, per-chat queue, checked 30 Nov in draw.io), "Send, sync, receipts v2" for the SIGNAL → PULL pattern.
- Added beyond the diagram: heartbeat for visible chats (§4), `pending_msg_reacts` (§5.5), when `react_unread` is set and cleared (§5.6).
- Superseded: `research_notes/2026-11-30-reaction-forward-only-design.md`, `research_notes/2026-11-30-reaction-react-pts-tradeoffs.md`.
