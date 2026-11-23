# Our chat client: outbox, sync and the three failure cases, compared with Zalo PC (18 Nov 2026)

> Written from a design talk on 18 Nov 2026. "Today" facts were read on `origin/main` (`5b57382`); Zalo facts come from the research notes listed at the end. Where it says "batching", it means the draft proposal "Send in batches, one batch in flight per chat, no dev_seq" (17 Nov). Opinions are marked **My take**.

## Short version

- **A new message lives only in the outbox until the ACK.** The `messages` table is keyed by the server's `seq`, so a message can't go there before the server gives it one. On ACK the client inserts it into `messages` and removes it from the outbox.
- **The outbox isn't required, but it keeps `messages` a clean copy of the server log.** Zalo puts pending messages in its message table instead (status `MSG_LOCAL`). It still needs a side list in `localStorage` (`sm_tl`) to know what to resend, so it ends up with two sources of truth anyway. **Measured 19 Nov (§2b):** speed is equal at 2B messages/day; Zalo's `sm_tl` path loses 40–74% of offline sends caught by a crash, ours 0.2–8.5%, ours + the §8a marker none.
- **With several devices, only the server log syncs.** Each device's outbox is private. Other devices learn about a message only after the server accepts it, through push or `SYNC fromSeq=cursor`.
- **Both apps keep a counter on the backend.** Ours is `seq` per conversation, which proves gaps. Zalo's (inferred) is `actionId` per delivery queue. Zalo orders messages by time and patches them locally ("+1 ms"), so members can see different orders.
- **With batching there is no `dev_seq`.** Order holds because a chat's next batch never leaves before the current one is confirmed. Order only changes when a message is given up on (refused, upload failed, deadline), and a retry then lands at the end.
- **Three failure cases: local DB dead, network dead, both dead.** A message is lost only if it exists **only in memory** when the app dies. SYNC recovers anything that reached the server, but nothing that didn't.
- **Receipts: Zalo writes them to the local DB; we keep other people's receipts in memory.** Zalo stores a per-member delivered/seen watermark per conversation and updates `status` on your own messages. Both apps send "delivered" before the message is safely on disk. Ours recovers by SYNC if the save fails; Zalo's can lose the message.

## 1. Send and ACK today: two tables

| Step | `outbox` table | `messages` table |
| --- | --- | --- |
| Press send | Row written: `client_msg_id` (PK), `conv_id`, encrypted body, `ts`, `state` (`uploading` / `pending` / `failed`), attachment, `position` | Nothing yet. There's no `seq` |
| ACK arrives (`accepted`, one per message) | Removed from the in-memory outbox. The table is rewritten on the next save (`DELETE FROM outbox` + re-insert the rest) | `INSERT OR IGNORE` with `seq`, `server_msg_id`, `client_msg_id` |

- It's an **insert** on ACK, not an update. The pending bubble is drawn from the outbox until then.
- The insert and the outbox rewrite are separate writes. A crash between them leaves the message in both tables. That's harmless because dedupe absorbs the resend, but the batching proposal wants one local transaction per ACK.

## 2. Why an outbox instead of a status column

**What Zalo does:** it writes a temp row to `Core.Message` (local id, `MSG_LOCAL`). On success it **deletes** that row and **inserts** a copy under the server `msgId` with `MSG_SENT`. That's not an UPDATE, because the key changes. To resend after a crash, it keeps `sm_tl` in plain `window.localStorage`:
- ids only, no body
- written after a 400 ms debounce
- max 1000 entries, 24 h

At startup:
- **only the temp row is there:** resend with the same client id
- **a sent row exists too:** delete the leftover temp row
- **no row at all:** drop the id, nothing to resend from

| | Separate outbox (ours) | Status column in `messages` (Zalo) |
| --- | --- | --- |
| `messages` meaning | Pure copy of the server log. Cursor, gap check and dedupe never skip local rows | Mixes "server says #42" with "this device thinks it exists" |
| Keys | `(conv_id, seq)` and `client_msg_id`, both simple | Needs a nullable or fake `seq`, or the key changes on ACK |
| Crash resend | "Unsent" = the outbox. One source of truth | Needs a side list (`sm_tl`), which drifts → ghost rows, lost sends |
| Reading a chat | Merge two tables (messages + outbox) | One query |
| ACK | Move between tables | Update (or delete + insert, like Zalo) |
| Lost ACK + SYNC | History row has no `client_msg_id` → double bubble until the resend's ACK | Same problem, matched by `uidFrom_cliMsgId` |
| Save cost today | Whole outbox rewritten on every save | One row write |

**My take:** keep the outbox (the batching proposal makes it rows with a status). Fix its weak spots instead: do the ACK insert + outbox removal in one transaction, and return `client_msg_id` on history rows.

## 2b. One table vs two tables, measured (19 Nov 2026)

**In short:** at Zalo's scale (2B messages/day, ~80M users) speed doesn't pick the design. Both cost well under 0.1 ms per message on a device, and the choice changes nothing on the server. What decides it is **recovery after a crash**: every message you pressed Send on is either on the server or resent, with nothing lost, no doubles and no stuck "sending" bubble. Two tables aren't what gives you that. A **single durable list of unsent messages**, written before the app counts the message as sent, does. Zalo's style loses messages because it keeps that list in two places saved at different times, not because it uses one table.

**What the scale means for one device**

- 2B ÷ 80M ≈ **25 sends per user per day**. The server sees ~23k msg/s on average, maybe ~70k/s at peak.
- The outbox lives on each device, so a single client never sees 2B. A heavy PC user in big groups gets a few thousand messages a day, in bursts of 10–20/s.

**Speed (SQLite with our settings: WAL + `synchronous=NORMAL`, 500k history rows)**

| Operation | 2 tables (ours) | 1 table (Zalo style) |
| --- | --- | --- |
| Send (write the pending row) | 0.03 ms | 0.04 ms |
| ACK | 0.05 ms (insert + delete, one transaction) | 0.04 ms (update) / 0.07 ms (Zalo: delete + insert) |
| Open a chat (latest 50) | 0.05 ms (2 queries merged) | 0.08 ms |
| Receive 100 in a batch | 0.44 ms | 0.56 ms |
| Today's code: rewrite the whole outbox on every save | 0.02 ms (1 pending) → **1.4 ms (1000 pending)** | n/a |

- **No difference that matters.** A heavy device uses well under 1% of one core either way.
- **The one real cost is our whole-outbox rewrite.** It grows with the backlog, so it's quadratic when someone queues many messages offline. Writing one outbox row at a time fixes it; the batching proposal already does this.

**Crash test: does the Zalo style work?**

The app crashed at a random moment in the second after Send, 200k runs per case. The model follows the traced Zalo send path: the temp row write isn't awaited, and `sm_tl` is saved after a 400 ms debounce that restarts on every send. After a restart, Zalo resends only if **both** the temp row and the `sm_tl` entry reached disk.

| Case | Zalo style lost | Ours today lost | Ours + §8a marker lost |
| --- | --- | --- | --- |
| 1 message, offline | **40%** | 0.5% | 0 |
| 10 messages typed fast, offline | **74%** | 0.2% | 0 |
| Same, slow disk (200 ms) | **74%** | 8.5% | 0 |
| 1 message, online | 7.5%* | 0.5% | 0 |

- *Zalo also counts on the **phone** to return a message the server already accepted. A future phone app of ours would cover that row too. It can't help the offline rows, because the server never got those messages, so the phone has no copy either. In the broker design, the sender's own device queue can also hold the message until it acks, with no phone needed.
- **Why Zalo loses so many:** while you keep typing, the debounce never fires. `sm_tl` stays empty, and a crash drops the whole burst.
- **Ours today** loses only what was still waiting in the async save chain. The §8a marker closes that gap.
- **What it means at 2B/day:** these are percentages *of sends caught by a crash*. If 1 in a million sends is hit by one (an assumption, for illustration only), that's ~2,000 sends a day: Zalo style loses ~800–1,500, ours today ~10–170, ours + §8a about none.

**What two tables cost**

1. **Every read merges two tables.** Opening a chat, search, the chat list preview and the unread count must all include outbox rows, or a pending message vanishes from that view. It's fast, but it's code to remember in every query.
2. **An ACK moves the row** (insert + delete). Both must be in one transaction; today's code doesn't do that yet.
3. **The data is stored twice** (body, attachment, encryption AAD), so every schema change touches both tables.
4. **Pending and sent can't share an order key.** A pending message has no `seq`, so the UI decides where it goes.
5. **Lost ACK + SYNC = double bubble.** One table has the same problem; matching needs `client_msg_id` on history rows.

**What you get:** `messages` stays an exact copy of the server log (cursor, gap check and dedupe never skip local rows); "unsent" = the outbox, small, with no extra index; simple keys, with no nullable `seq` and no key change on ACK.

**One table can recover correctly too:** await the temp row write, drop `sm_tl`, and at startup run `SELECT … WHERE status = 'pending'` with a partial index. That's as reliable as an outbox. The price is that `messages` then mixes "the server has this" with "only this device has this".

**With a phone app later:** two tables still fit. Each device keeps its own `messages` + outbox, and phones get killed in the background far more often, so a durable outbox matters more there. On a phone, the history device keeps years of `messages`, and a small separate outbox means startup resend never scans it. Mobile SQLite can write the outbox row before the bubble is drawn, so the §8a marker may not be needed there. Open: the `(conv_id, seq)` key depends on whether per-conversation `seq` survives the broker design.

**My take:** keep two tables. Change the outbox to one-row writes, put the ACK in one transaction and add the §8a marker. Copying Zalo here would mean copying its weakest spot (`sm_tl`), not its table layout.

**Correction to §2:** the "Crash resend" row reads as if a status column itself causes lost sends. The cause is Zalo's separate, debounced `sm_tl` plus the temp row write that isn't awaited. A status column with an awaited write and a status index recovers as well as an outbox.

<details><summary>How it was measured</summary>

- Node 24 `node:sqlite`, same pragmas as `frontend/src/db/adapters/sqlite/database.ts:111-113`, 200-byte bodies (no encryption), 1000 chats, 500k history rows. Two-table schema copied from `schema.ts:13-18`; one-table schema = `client_msg_id` PK, nullable `seq` with a partial unique index `(conv_id, seq)`, partial index on pending rows.
- The first one-table chat read came out at 38 ms. That was a UNION query that stopped SQLite from applying the LIMIT; written properly, it takes 0.08 ms.
- Crash model: crash uniform in [0, burst + 1 s]; server has it after rtt/2 when online; temp row / outbox save lands after disk latency; `sm_tl` lands 400 ms after the last send before the crash. Zalo send path from `research_notes/2026-11-17-zalo-queues.md` §1.3, §1.9 and Part 3.
- Scripts were kept outside the repo (`bench.mjs`, `crash.mjs`); the parameters above are enough to rerun them.
</details>

## 3. Multi-device sync

```txt
Device A                    Server (Postgres, keeps history)          Device B
outbox: m1 (no seq)  ──SEND──▶ assign seq=42
◀── ACK(seq 42) ──           │
messages += 42, outbox -= m1 └──── push seq 42 ─────────────────────▶ messages += 42
                             ◀── SYNC(conv, fromSeq=cursor) ───────── B offline / saw a gap
                             ─── pages cursor+1..N + receipts ───────▶
```

- **Cursor per conversation:** the highest `seq` held with no holes below it. Messages that arrive early wait in `above`. If `lastSeq > cursor`, the device sends `SYNC fromSeq=cursor`.
- **Your own message from another device** is stored like any other and marked read for you.
- **A new device** starts at cursor 0 and pages the history in from the server. No phone hand-off is needed.

**Zalo:** the live path is the same (the server pushes to every device). History repair works differently. Zalo's server doesn't keep full history, so it asks the **phone** (the "master device"):
- The PC sends `SYNC_MESSAGE.REQUEST` (590) over the WebSocket, and the server relays it to the phone.
- If the phone is asleep, `REQUEST_MOBILE_WAKE_UP` (592) wakes it, with a 180 s timeout.
- The phone uploads batches as files, and the PC downloads each one from `msgUrl`.

This is **not a webhook**: the PC starts it, and everything travels over open connections plus file downloads. If the phone is offline or lost, the gap isn't repaired.

## 4. How Zalo finds gaps

1. **Small gaps (online):** each server delivery queue numbers events with `actionId`. Every 30 s, or once 22 ids have piled up, the client sends `VERIFY_MSG` (532) with up to 20 ids. The server pushes anything missed as `PUSH_MISS_MSG` (534). The list is kept in localStorage (last 200 per queue).
2. **Big gaps:** not detected, assumed. When one of these events happens, a time range is written to `Sync.missing_message_range` and filled from the phone:

| Trigger | Range |
| --- | --- |
| `first_login` | all conversations, 0 → now |
| `overflow_queue` (`evict == 1` on the **first page** of the login pull) | last online → now |
| `e2ee_change_device` | last online → now |
| `db_corruption` | everything, or that chat's file |
| `first_sync` | when `lastSyncConvSuccessTs == 0` |

Weak spots:
- The live `QUEUE_OVERFLOW` event is emitted, but nothing listens to it.
- Ranges are by time, so completeness is never proven.
- If the phone is offline, the range just waits.

## 5. The counter: `seq` vs Zalo's `actionId`

| | Zalo (inferred from the client) | Ours |
| --- | --- | --- |
| Counter | `actionId`, per delivery queue (per device) | `seq`, per conversation |
| Lives as long as | The queue, until delivered or evicted | Forever, with the history |
| Gap check | `VERIFY_MSG` → `PUSH_MISS_MSG` | `lastSeq > cursor` → `SYNC fromSeq` |
| Proves | "This device got every event the queue sent", until eviction | "This device has every message in this conversation" |

**If our server had no `seq`:**
- Gaps couldn't be proven, because time-based ids have holes by design.
- "Since time T" sync misses messages committed late.
- Order would rely on `(server_ts, server_msg_id)` and clock skew.
- The out-of-order buffer couldn't tell "late" from "never coming".

The alternative, per-device queues with acks and eviction, is still a counter, only per device. Zalo picked it because its server doesn't keep history. We keep history, so `seq` is the simpler choice.

**Cost of `seq`:** every message in a conversation has to take the next number in order, so a busy group becomes a hot spot (`conv_event_counter`). Batching helps: one `seq` range per batch instead of one per message.

## 6. Message order: Zalo vs ours

**Zalo orders by time, not a counter:**
1. At login, ask the server for the time (whole seconds) and keep the offset.
2. Stamp the bubble with the corrected "now" (`sendDttm`).
3. If the server's time is within 2 min, keep **your** time for display and store the server's aside (`serverTs`).
4. If another person's message has a server time between your (server, local) pair, move it to "your time + 1 ms" so it shows below yours.
5. Sort by `ts`, then `msgId`.

Result:
- Fast, and the bubble never jumps.
- But each device patches relative to its own sends, so members can see different orders.
- The patch memory (500 entries) is lost on restart.

**Ours:** order by the server's `seq`. Every member and device sees the same order. The open question is only where a **pending** bubble sits before its `seq` (the client-side ordering decision).

## 7. Order when a send fails, under batching (no `dev_seq`)

**Rule that replaces `dev_seq`:** never send a chat's next batch until the current one is confirmed (ACK, or asking the server). The server saves a batch in one transaction, in array order.

| What happens | Batching rule | Order |
| --- | --- | --- |
| No answer (network dies) | Rule 7: resend the **same** batch, never the next | ✅ kept |
| Saved, but the ACK was lost | Rule 4: the server returns the old `seq` | ✅ no duplicate |
| Whole batch refused, retryable | Rule 6: one resend after pause + jitter | ✅ kept |
| Crash with a batch in flight | Rebuilt from outbox rows in order. The server dedupes | ✅ kept |
| Attachment not uploaded | Rule 3: the batch stops before it | ✅ kept |
| One item refused for good | Rule 5: that item → failed, the rest saved in order | ⚠️ that item missing |
| Deadline (~30 s) | Ask the server first. If it doesn't have it → failed, and the chat moves on | ⚠️ same |
| Retry a failed message | New batch, behind what's already sent | ⚠️ B, C, …, A |

What protects the order:
- **ask before giving up** (rule 7)
- **the server refuses batches older than `sent_at`** (rule 8), so a late copy can't land behind newer messages

On `ACK_BATCH` the `seq`s come back ascending in array order, so no bubble jumps.

**My take:** keep a failed bubble where it was typed, clearly marked, until Retry (it moves to the end) or Discard. Zalo also lets a failed message fall behind newer ones.

## 8. The three failure cases, and where SYNC fits

| Case | Network | Local DB | Where the message survives | Lost when | SYNC helps? |
| --- | --- | --- | --- | --- | --- |
| 1. Local DB dead | ✅ | ❌ | Server (after ACK) + memory | The app dies before the ACK, unless there's a localStorage copy | ✅ It reached the server. The next SYNC brings it back |
| 2. Network dead | ❌ | ✅ | Outbox row on disk | Practically never. It waits | ⏳ After reconnect, catch-up SYNC runs **first**, then batches go out |
| 3. Both dead | ❌ | ❌ | Memory only → localStorage copy | Power cut within ~1 s of pressing send | ❌ It never reached the server |

**Case 1 details:**
- Text is sent in parallel with its save and kept in memory (`notSaved`) until the ACK.
- Attachments wait for their save. If the disk is full → `StorageFull`, never sent.
- A corrupt DB file can be rebuilt by SYNC from cursor 0, since our server keeps history (Zalo needs the phone). What our code does today when the canary check fails isn't checked yet.
- Incoming messages can't be saved either, so the cursor doesn't move and they're pulled again later. Today a quota failure restarts SYNC with no backoff (it loops). This needs a backoff and a stop on quota errors.

**Case 2 details:**
- The deadline says "ask the server before marking failed", but offline you **can't ask**.
- **My take:** show "waiting for network", don't mark it failed while offline, and start the deadline only once a send actually goes out. Rule 8 still guards against a late copy.

**Case 3 details:** the "when memory dies" proposal:
- On press, write a **synchronous** localStorage copy `pending_<clientMsgId>` with the body, before the engine gets the message.
- Remove it once the outbox save commits.
- At startup, submit the leftovers again, oldest first, with the **same** `clientMsgId`, so the server dedupes them.
- Order holds because the save chain is FIFO, so the leftovers are always the newest messages.

The full design, adapted to batching, is in the next section.

### 8a. Case 3 in full: the localStorage copy, with batching

**Why it's needed:** after a crash, every queue in memory is gone: the outbox `Map`, the in-flight batch and the `writes` chain. What comes back is only what reached the outbox table. A message is lost only if the crash hits **after** it entered memory, **before** its save landed, **and** before it reached the server (if it had, SYNC brings it back). Typical case: offline, with a slow disk or a backed-up save chain.

**Why batching makes it more important:** batching replies to the UI as soon as the message is in memory, not after the save. The bubble looks "sent" earlier, so the gap between "the user thinks it's safe" and "it's on disk" is wider. Messages gathering behind an in-flight batch also sit in memory longer before anything reaches the server.

**The flow**

```txt
press send (page)
  1. clientMsgId = page clock: max(now + offset, last + 1)
  2. localStorage.setItem("pending_<clientMsgId>", {clientMsgId, convId, body, ts}) + "lastClientId"   ← synchronous
  3. draw bubble, post to engine WITH that clientMsgId
engine (same tick): outbox row (pending) → save; joins the next batch (or leaves now if nothing is in flight)
  4. outbox save committed → engine replies "saved" → page removes "pending_<clientMsgId>"
startup (page, after the engine is up)
  5. leftover "pending_*", oldest clientMsgId first → submit again with the SAME clientMsgId
```

**Crash at each point**

| Crash at… | Marker | Outbox row | Result |
| --- | --- | --- | --- |
| Before the engine gets the message | ✅ | ❌ | Replayed at startup |
| Save waiting in the chain, offline | ✅ | ❌ | Replayed at startup ← **the gap this closes** |
| Batch reached the server, save not committed | ✅ | ❌ | Replayed with the same id → the server returns the old `seq` (batching rule 4), no duplicate |
| Save committed, marker not removed yet | ✅ | ✅ | Already in the outbox, marker ignored |
| After both | ❌ | ✅ | Normal outbox resend in the next batch |

**Rebuilding the queue at startup**

The engine loads `[A, B, C]` from the outbox; the page finds `[C, D, E]` in localStorage. C is already in the outbox, so its marker is dropped. D and E are added and saved, and their markers removed. The first batch after restart is built from the merged outbox: `[A, B, C, D, E]`.

The order is right because the save chain is one FIFO line: if D's save never landed, nothing after it did either, so the leftovers are always the newest messages. Sorting them by `clientMsgId` (which only grows) restores their order among themselves.

- **Same `clientMsgId` in both:** keep the outbox row, drop the marker.
- **Marker only:** submit with its id. If the server already has it, it returns the old `seq`.
- **Outbox only:** the normal resend.
- **Removing a marker:** only after a committed save. If the save failed (`notSaved`), it stays for the next start.
- **Who replays:** only the session-owning tab (`navigator.locks`) or the one desktop window.

**How it fits batching**

- Replayed messages go into the outbox **before** the first batch, so they're sent in order with the rest.
- Server dedupe has to outlive the marker. Batching keeps dedupe for a window (e.g. 7 days). A marker older than that window must not be replayed blindly: drop it, or ask the server first (SYNC with `client_msg_id`).
- Rule 8 (refuse batches older than `sent_at`) doesn't block a replay, because a replay is a new batch with a new `sent_at`.

**How it fits the client-id work**

The proposal has the **page** make the `clientMsgId`, so the marker can be written synchronously on press. The uncommitted `send-id-before-draw` worktree has the **engine** make it through a `newId` call. That's a round trip, so the marker would wait for it. Pick one: the page makes the id (the marker stays synchronous), or the marker is written after `newId` returns (a small gap before the marker exists).

**What has to change (client only)**

1. **Who makes the id:** see above. The page needs the server time offset from the engine, and keeps `lastClientId` in localStorage, written in the same synchronous step as the marker.
2. **Engine accepts a given id:** `submit` takes the page's `clientMsgId` and ignores one already in the outbox or in recent requests.
3. **Page marker lifecycle:** write on press, remove on `saved`, replay leftovers at startup after the engine is ready.
4. **Tests:** kill the engine while offline with the save stuck → the message comes back after restart. Kill it after the batch left but before the save → no duplicate.

**Limits**

- **Only the page has localStorage:** the engine runs in the `DeskFlow Chat` utility process (Node) on desktop and in a Web Worker in the browser.
- **Durability:** Chromium flushes localStorage to disk a little later. A renderer or engine crash keeps it (the browser process still holds it); a power cut can lose the last second or so.
- **Size and privacy:** about 5 MB per site; text stored in plain form; attachments only as references, never file bytes.

**Compared with Zalo `sm_tl`**

| | Zalo `sm_tl` | This proposal |
| --- | --- | --- |
| Reliability | Ids only, no text; written 400 ms after send; separate from SQLite, so lost / ghost / duplicate cases | Text included; written before anything else; same id on replay |
| Time | Written after a 400 ms debounce | One synchronous `setItem` on press, well under 1 ms for a small entry |
| Concurrency | One renderer, no ownership check | Only the session-owning tab writes or replays; the id prevents double sends |

**Not known yet:** whether this gap loses messages in practice. Settle it with the kill-while-offline test above.

**SYNC also answers "did you get it?"** (open question in the batching proposal). If history rows and pushes carry `client_msg_id`, a SYNC from the cursor tells the client which pending messages the server already has. That also removes the double bubble after a lost ACK.

**The four pieces together:**
- **outbox:** survives a network failure
- **localStorage copy:** survives an app crash before the save lands
- **ACK:** confirms the send
- **SYNC:** recovers anything the server has

## 9. Receipts: how Zalo knows a message was delivered and seen

**In short:** the receiver's device sends receipts to the server, and the server pushes them to the sender. "Delivered" goes out automatically when a message arrives; "seen" goes out when the receiver opens the chat. The sender writes them to its local DB in two places: a per-conversation watermark for each member, and the `status` on its own sent messages.

**Receiver side (sending receipts)**

| Receipt | When it's sent | How |
| --- | --- | --- |
| Delivered | As soon as a pushed message is handed to storage, **before** it's saved | `sendDelivered` → HTTP `/api/message/delivered` (1:1) or `/api/group/delivered`. Optional queue: batches of 50, 150 ms delay |
| Seen | When the chat is opened and its unread count is cleared | `clearUnreadConversation` → `sendSeen` → `/api/message/seen` or `/api/group/seen`, up to the latest 50 ids |

- Only messages from others, not already delivered or seen, with a valid server id get a receipt.
- **Trade-off:** delivered goes out before the insert. If the insert fails 3 times, the batch is dropped and the cursor still moves, so the sender sees "delivered" for a message this PC never stored.

**Sender side (receiving receipts)**
1. The server pushes a status update (502 for 1:1, 522 for group; 553/554 for E2EE) with `delivereds` and `seens`.
2. `RZHG` merges them into **per-member watermarks**, keeping the maximum, and saves one row per conversation: `MsgInfo.ConvMsgStatus {userId: convId, data: {uid: {seen, deliver, lastCheck}}}`.
3. For seen, it also updates `Core.Message.status` on **your own sent messages** that aren't marked seen yet.
4. Delivered updates received during offline sync wait until the sync finishes.

**Local DB writes in Zalo for receipts**

| Table | What | When |
| --- | --- | --- |
| `MsgInfo.ConvMsgStatus` | One row per conversation: each member's delivered/seen watermark | Every status push |
| `Core.Message.status` | Per message: sent → delivered → seen on your own messages | Status push |
| `MsgInfo.unreadInfo` | Your own unread point | Flushed every 10 min |
| `MsgInfo.MsgInfo.seenUids/deliveredUids` | Per-message lists | **Never written.** Leftover schema |

**Ours today**
- Receipts are cursors: we send `DELIVERED upToSeq=cursor` (batched, 150 ms) and `READ upToSeq`.
- Your own read position (`readSeq`) is saved in `conv_state`.
- Other people's receipts are kept **in memory only**. They're refetched once per connection from the last SYNC page.
- **Delivered can also go out before the save commits.** The cursor in memory moves as soon as a message is handed to storage, and `DELIVERED` is sent from it without waiting for the disk. The *saved* cursor does wait for the commit. The difference from Zalo is recovery: if the append fails, `recover` resets to the saved cursor and runs SYNC again, so the message comes back instead of being lost. The tick can still be early.

**Do we need a local DB change for receipts?**
- Not required: the server holds the truth, and SYNC brings it back.
- **My take:** add one small table, like Zalo's `ConvMsgStatus` but keyed by `seq`: `conv_receipts(conv_id, user_id, delivered_seq, read_seq)`. Ticks then show straight away offline and after a restart, without per-message status columns. Because `seq` only goes up, "seen up to 57" covers every earlier message, which Zalo can't do cleanly with time-based ids.
- It's a local schema change, so it needs a new migration. Proposal only.
- Better still, send `DELIVERED` up to the **saved** cursor, not the in-memory one, so a tick never covers a message that isn't on disk yet.

## Compared with Zalo PC: speed, reliability, time, concurrency

| | Zalo PC | Ours (today → batching) |
| --- | --- | --- |
| **Speed** | Bubble drawn at once. Temp save and HTTP send run in parallel; nothing waits for disk | Same draw-first. Save ∥ SEND. Batching sends as soon as nothing is in flight and replies to the UI before the save |
| **Reliability** | `sm_tl` ids only, 400 ms debounce, dropped if the temp row is missing. Gaps repaired from the phone only | Outbox rows + localStorage copy with the body. Gaps repaired from the server by `seq` |
| **Time / order** | Time-based, "+1 ms" local patch. Members can disagree | Server `seq`, the same everywhere. Order kept by one batch in flight |
| **Concurrency** | Temp insert vs success delete+insert can race → ghost rows | ACK write vs outbox rewrite on one queue. Batching: one local transaction per ACK |

## Open points

1. "Did you get it?": a SYNC that carries `client_msg_id`, or a new frame?
2. Deadline length (30 s?) and when it starts while offline.
3. Batch limits (N items / M bytes) and the dedupe window (longer than the longest client retry).
4. Return `client_msg_id` (+ device) on history rows and pushes (server change, proposal only).
5. SYNC backoff on quota failure.
6. What our client does today when the DB canary check fails.
7. Where a pending or failed bubble sits before its `seq` (client-side ordering decision).
8. Receipts: add a `conv_receipts` table (new migration), and send `DELIVERED` from the saved cursor instead of the in-memory one?
9. localStorage copy: does the page or the engine make the `clientMsgId` (sync marker vs. `newId` round trip)? And what happens to a marker older than the server's dedupe window?

## Not known

- Zalo's backend counter is inferred from the client verifier, not seen.
- How Zalo's server reaches a sleeping phone (push notification is a guess).
- Whether a Zalo gap range is retried or dropped after `WAKE_UP_TIMEOUT` / `USER_DONT_CONFIRM`.

## Evidence

- Our client: `frontend/src/db/adapters/sqlite/schema.ts:13-18` (tables), `frontend/src/db/adapters/sqlite/database.ts:122-180` (`INSERT OR IGNORE INTO messages`, `writeState` clears and rewrites the outbox), `frontend/src/chat/adapters/storage/indexeddb-store.ts:258-265` (same for IndexedDB), `frontend/src/chat/application/engine.ts:9-18` (cursor/`above`), `:85-92, 257` (SYNC from cursor), `:31-34, 120-161` (window, `dev_seq`, go-back-N), `:441-462` (`sendRejected` → failed, renumber), `:406-428` (ACK), `:557` (retry).
- Zalo: `research_notes/zalo-pc-db-guide.md` (send delete+insert §, gap-sync §8b), `research_notes/zalo-send-verification.md` (startup clean-up), `research_notes/2026-11-17-zalo-queues.md` (§1.3 `sm_tl`, §2.5 verifier, §2.10 overflow), `research_notes/zalo-phone-sync-transport.md`, `research_notes/zalo-timestamps-and-regions.md`.
- Proposals (Notion, v2 hub): "Proposal: send in batches, one batch in flight per chat, no dev_seq (draft, 17 Nov 2026)", "Our chat client: when memory dies — crash gap and a localStorage copy (proposal, 18 Nov 2026)".
- Race cases: `research_notes/2026-11-16-send-storage-race-cases.md`.
- Receipts, ours: `frontend/src/chat/application/engine.ts:62` (others' receipts in memory), `:76-82` (`store` moves the in-memory cursor before the disk), `:216-235` (`flushDelivered`, 150 ms), `frontend/src/chat/application/persistence.ts:139-165` (saved cursor held back until the append commits).
- Receipts, Zalo: `research_notes/zalo-pc-db-guide.md` §8 and §8a, `research_notes/zalo-sync-receipts-evidence.md`, `research_notes/zalo-receive-verification.md` §5.
