# Onboard v1: make main work like the v1 diagram

Date: 26 Nov 2026 · Branch: `feat/onboard-v1` from origin/main `3092435`

Spec source: `Sequence-Chat Diagram for Onboardv3_finale.drawio`, **v1 pages only**:
High Level Design, Client DB (ERD), Send/sync/receipts, Reaction Sequence Diagram,
State machines. A copy is committed as `research_notes/2026-11-26-onboardv3-finale.drawio.xml`.
The v2 pages and the v2 drafts (#218→#221) are out of scope.

## 1. Intent

The user designed the v1 diagram and wants the code to do **exactly what it shows**: the same
names, the same rules, the same numbers. This is not a "close the important gaps" pass. When
the code and the diagram disagree, the diagram wins. When the diagram is silent, follow Zalo PC
(research_notes/), then the calls listed in §8.

The 26 Nov gap check found main about one third aligned. Main uses a per-chat `seq`, a per-chat
socket `SYNC`, one message per frame, an outbox table, and in-memory reaction ops. None of the
v1 names (`pts`, `getDifference`, `SYNC_NEEDED`, `MSG_BATCH`, `SEND_BATCH`, `ACK_BATCH`,
`pending_reacts`) exist yet.

## 2. Goals, non-goals, anti-goals

**Goals**
- Every rule on the five v1 pages is implemented and covered by a test, using the diagram's names.
- Desktop (Electron, SQLite) and web (IndexedDB) both follow it.
- Each PR runs end to end: app starts, e2e passes, except the known baseline `reaction/*` failures.

**Non-goals**
- Data migration. The user approved a wipe (26 Nov): one fresh client DDL (older version → wipe),
  Postgres volume dropped, v1 tables written into `backend/migrations/001_init.sql`.
- Server infra redesign beyond what v1 needs (CS/core split, Redis presence, media pipeline stay).
- The v2 design (Snowflake, device queue, verify_list).
- Telegram-style extras not on the pages.

**Anti-goals**
- Keeping the old protocol "for compatibility". The old frames (`SEND`/`ACK` per msg, `SYNC`,
  `INBOX`, `DELIVER`, `EVENT_SYNC`, `REACT_ADD`/`REACT_CLEAR` single ops) are removed, not kept
  alongside the new ones.
- Renaming to look aligned while keeping per-chat cursors (approach C below).
- Showing "sent" before ACK, sending READ past `last_msg_id`, or sending DELIVERED/READ while a pts gap is open.
- Weakening tests to get green.

## 3. Constraints

- Already-applied migrations are normally immutable. The wipe is the one-time exception, and the user approved it.
- Every Postgres or Redis change still has to be listed in the PR description for the user.
- Engine runs in a worker / Electron utility process. Only the DAL writes to the local DB.
- Web runs one tab at a time (`navigator.locks`, "Use here").
- zsh, `pnpm install --frozen-lockfile`. `backend/.env` comes from the main checkout.
- Clean build before e2e (`rm -rf .vite out .run`).

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| A | Layer by layer: DB → server → wire → client → UI | Small PRs, but nothing runs end to end until the last one, because old and new protocols can't both run |
| **B** | **Flow by flow, sync first** | **Each PR runs end to end and passes e2e. Sync goes first because everything else uses `pts`** |
| C | Rename the current code to the diagram's names | Looks close but isn't exact: cursors stay per chat. Rejected |

**Picked: B** (the user picked it on 26 Nov: "B bro").
The v2 drafts are not reused because they use a different model.

## 5. PR stack (stacked drafts, each based on the previous)

1. **v1/1-sync**: the base of the receive path.
2. **v1/2-send**: send path and crash recovery.
3. **v1/3-receipts**: DELIVERED / READ and `conv_receipts`.
4. **v1/4-reactions**: reaction send/receive with `pending_reacts`.
5. **v1/5-reaction-states**: receiver unread/notify (C2–C6) and the reacts catalogue with `react_uploads`.
6. **v1/6-ui**: toasts, 🕒 "sending…", "Waiting for network", "Sending too fast", and anything else still open.

Each PR edits the DDL in place and bumps the client schema version (wipe on mismatch).

## 6. Design by area (the diagram's rules mapped to code)

### 6.1 Server

- **Sequencer**: `server_id` per chat (the current per-chat `seq` lock logic, renamed) **and**
  `pts` per user. Writing a message appends one update-log row per member user,
  `(user_id, pts, pts_count, kind, conv_id, server_id, payload)`, in the **same tx** as the message.
  Kinds: message, REACT, READ (mine on other devices), receipt.
- **Dedupe**: unique `(sender, device, client_msg_id)`. A duplicate returns the old `server_id`
  (already on main). Drop the `dev_seq` `out_of_order` check, which isn't in v1.
- **SEND_BATCH → ACK_BATCH**: each message gets OK / DUP / REJECTED, or the whole batch gets
  `RATE_LIMITED` + `retry_after`. A batch is saved in 1 tx, and if that tx fails nothing is saved.
  Missing pts in the ACK means the client calls getDifference after 500 ms.
- **Rate limiter**: per device + per account (main has per session only).
- **Push**: `PUSH MSG_BATCH` in pts order, carrying `pts` and `pts_count`. When a device is ≥ 20 behind,
  send one `SYNC_NEEDED(pts)` instead of the updates.
- **Delivery**: groups of ≤ 50 are delivered directly to every device of every member, with no queue.
- **getDifference(pts)**: HTTP, paged ("more → call again"), all chats in one call.
  `429 + Retry-After`. When the client is too far behind: return a "too far" result, and the client
  clears its cache (keeps unsent rows) and reloads.
- **Receipt store**: per member `upToId`. delivered/read only go up (already on main).

### 6.2 Client DB (ERD v1, exactly)

Tables: `account_store(user_id, device_id, pts)` (file scope), `conversations`,
`conv_state(conv_id, history_from)`, `conv_receipts(conv_id, user_id, delivered_id, read_id, read_at)`,
`members`, `drafts`, `messages`, `message_reacts(conv_id, server_id, user_id, react_key, count)`,
`reacts(react_key, static_path, animation_path, owner_id, name, rev, deleted)` with an index on owner_id,
and `react_uploads(...)`.

`messages` is **one table** for sent and unsent rows: `server_id` NULL while unsent, `status`
(uploading · pending · failed · sent), `attempts` (max 5), `reaction_rev`.
- PK `(sender, sender_device_id, client_msg_id)`.
- Unique `(conv_id, server_id)`.
- Partial index on status ≠ sent.
- Remove the `outbox` table and the full-outbox rewrite.

Reaction-play bookkeeping that main already needs and the ERD doesn't list
(`reaction_played_rev`, `reacts_base_rev`) is kept; see §8.

### 6.3 Client engine and DAL

- **DAL**: one writer queue that commits every 50 items or 5 ms, 1 tx at a time. Reads use their
  own connection and never wait for writes. That means adding a read-only SQLite connection on
  desktop, and readonly IDB transactions on web.
- **DB lock + epoch**: desktop gets a lock file plus an epoch fence in SQLite (main has none).
  Web keeps `navigator.locks` and `writerEpoch`.
- **Inbound queue ↓ in pts order** (pushes, getDifference pages, ACKs):
  - Already have it → drop.
  - Next in line → apply and move pts.
  - Gap → apply now and keep pts. Still missing after 500 ms → getDifference.
  - Missing ≥ 20 (`pts − pts_count − my pts`) → getDifference now.
  - Only one getDifference at a time.
  - 1 tx saves msgs + pts.
  - pts never skips a gap; remove the hole-skip in engine.ts:360-377.
- **getDifference triggers**: login, reconnect, idle 15 min, app back to front, a gap still open
  after 500 ms, `SYNC_NEEDED`. If a save fails, pts stays and getDifference retries with backoff,
  not in a tight loop.
- **Send queue ↑ per chat**:
  - One batch in flight per chat; chats don't block each other.
  - A batch is ≤ 12 msgs or 64 KB. The next batch goes right after the ACK.
  - The send doesn't wait for the save.
  - No ACK in 10 s → resend the **same** batch after 1, 2, 5, 10, 30 s. 5 fails while online → `failed` (tap to retry).
  - Offline → "Waiting for network" with no limit: the send state, drawn as 🕒 on each unsent bubble and in the status badge (no banner on the composer).
  - `RATE_LIMITED` → pause this chat for `retry_after`, then send in order with the same ids. Never drop a message.
  - ≥ 50 pending → toast "Sending too fast", and the text stays in the input.
  - Status only moves forward (pending → sent).
  - If a save fails, keep the msgs in memory and retry on the next flush.
- **clientMsgId** is made in the **Page**: `max(server now, last + 1)`. The Engine never changes it.
  This moves the current engine-side generator to the Page. The Page needs `last`, from the
  account store, plus the server time offset.
- **Crash recovery**:
  1. Restart the Engine with backoff 1, 2, 5 s.
  2. Lock the DB and wait for the old Engine.
  3. `SELECT unsent ORDER BY client_msg_id`, then send `ENGINE_READY(unsent)`.
  4. Call getDifference first, then resend only what the server doesn't have.
  While this runs the Page holds new msgs, and once it finishes it sends them in id order.
  The same id is never sent twice.
- **Catch up first, then send.**

### 6.4 Receipts

- Gap open (pts held) → hold DELIVERED/READ. Gap closed → send up to `last_msg_id` (committed, not in memory). One call covers all chats.
- READ (markRead) is debounced 300 ms, never goes past `last_msg_id` and is held while a gap is open. The server sends it to my other devices
  and returns a pts.
- Other members' receipts are saved to `conv_receipts`. `delivered_id` and `read_id` only go up.
  They are grouped and saved in the next flush.
- ✓✓ and seen never go back.

### 6.5 Reactions (Reaction Sequence v1 + State machines v1)

- **Tap**: show at once, then save to `pending_reacts` in **localStorage, owned by the Page**.
  Each tap gets a new `client_react_id`; taps are not merged.
- **Sending**: every 300 ms, ≤ 12 per chat, one REACT batch in flight per chat.
- **Server**:
  - Seen id → skip.
  - New → apply, rev + 1, save the REACT event with pts.
  - Message not on the server yet → map it to its `server_id`, so reacting to an unsent message works.
  - Message gone or not a member → REJECTED.
- **ACK `{client_react_id, rev, pts}` saves nothing.** It only removes the tap from `pending_reacts`.
  **Only REACT events** (push or getDifference) write `message_reacts` + pts, and they skip if
  the rev isn't newer.
- The +1 overlay is removed only after my own event is saved, so there's no +2 and no flicker.
  ACK and event can arrive in either order; they're matched by `client_react_id`.
- REJECTED → remove the +1 and the tap. No DB rollback is needed.
- Network error → retry with the same id. Pending taps are dropped after 1 day.
- **Restart (A8)**: getDifference first, show the DB state with "sending…" and no +1, then resend
  in tap order with the same ids.
- **Too far behind** → the server sends the full reaction list and the client replaces its own.
- **Unknown react_key** → look it up in `reacts`. If it's missing or old, download it and show a placeholder until it's ready.
- **Receiver C0–C6**:
  - Unread reaction → badge, the pill is drawn with no animation.
  - Notify at most once per message per hour (optional state).
  - Seen → play once. While still unread, more taps only change the count.
  - READ is sent once and synced to my other devices.
  - Removal → the unread is gone and the badge goes −1.
  - A new reaction after READ → back to C2 and one new animation.
  - My own reaction (any of my devices) → just show the pill.
- **Catalogue**: `reacts.rev` + 1 on replace → re-download. `deleted` hides it in the picker.
  The "My reacts" tab uses the index on `owner_id`. `react_uploads` goes uploading → processing →
  rejected, and ready → one tx that upserts `reacts` and deletes the upload row.
  The server skips a known sha256.

### 6.6 Reaction state machines (v1 "State machines" page: every edge is one test)

**Sender (one tap).** The tap lane is implemented as an explicit state per tap.

| From | Event | To | What happens |
|---|---|---|---|
| A0 IDLE | hover / right-click / dbl-click | A1 PICKING | small hover animation only; nothing sent |
| A1 | cancel (Esc / click outside) | A0 | — |
| A1 | click emoji / long press 400 ms | A2 SHOWN LOCALLY + A3 ANIMATION (same tap, parallel) | +1 on screen only (not in DB), new `client_react_id`; A3 small (click) / big (long press), UI only, never waits for the server, plays once, not undone if rejected |
| A0 | tap existing pill (add / remove) | A2 | same as above |
| A2 | send (debounced) | A4 QUEUED | tap saved to `pending_reacts` (localStorage); sent every 300 ms, ≤ 12 per chat |
| A2/A4 | tap again | A2 (new tap) | new `client_react_id`, queued after the first; no cancel |
| A4 | socket write | A5 SENDING | 1 batch at a time per chat; +1 stays on screen |
| A5 | ACK | A6 ACKED | remove from `pending_reacts` and stop resending; nothing saved to DB; +1 stays |
| A5 | no network / no ACK / server error / RATE_LIMITED | A5b OFFLINE/RETRY | tap stays in `pending_reacts`; retry with the SAME id; older than 1 day → drop |
| A5b | reconnect | A5 | getDifference first, then resend in tap order |
| A5 | REJECTED | A6' REJECTED | remove the +1 and the tap → show DB state; DB never changed so nothing to undo; animation already played is fine |
| A6' | +1 removed | A0 | back to idle |
| A6 | my REACT comes back (push / getDifference) | A7 DONE | save, skip if not newer; +1 overlay removed; screen = DB |
| A5 | my event comes before ACK | A7 | save + remove from `pending_reacts` |
| (start) | app restart with `pending_reacts` not empty | A8 RESTART AFTER CRASH | getDifference first, show DB state; no +1 for old taps, show "sending…"; then resend SAME ids in tap order → A5 |

Sender rules: only REACT events save to the DB. The ACK only stops resending and removes the tap; it saves nothing. ACK and event can arrive in either order. The +1 is removed only after my event is saved (no +2, no flicker). No rollback is ever needed.

**Receiver (message author).**

| From | Event | To | What happens |
|---|---|---|---|
| C0 NOT LOADED / OFFLINE | open / reconnect / idle 15 min / back to front | getDifference(pts) | — |
| C0 | someone else reacts (push) | C1 REACTION SAVED | 1 tx (reaction + rev + pts) → show |
| C1 | immediately | C2 UNREAD | badge, pill drawn, no animation |
| C2 | notifications allowed | C3 NOTIFIED (optional) | at most 1 per message per hour |
| C2/C3 | scroll into view / open chat / tap notification | C4 SEEN | pill on screen, window active |
| C4 | immediately | C5 PLAY ANIMATION | remember it was played |
| C5 | send read | C6 READ | read sent once (a retry won't replay the animation) |
| C2 | Mark all read / read on another device | C6 | READ, no animation |
| C2–C5 | more taps | same state | count changes only (10 taps → 1 animation) |
| C6 | new reaction after READ | C2 | one new animation |
| C2–C5 | reaction removed | REACTION REMOVED | unread gone, badge − 1 |
| any | reactor = me (any of my devices) | OWN REACTION | show the pill only; stays read; no unread, badge, notify or animation |

## 7. Testing

- Unit tests for the inbound pts state machine, covering dup, next, gap, ≥ 20, the 500 ms timer and the one-getDifference guard.
- Unit tests for the send queue, covering batch caps, the 10 s timer and backoff ladder, 5 fails → failed, and RATE_LIMITED.
- Unit tests for the reaction lane, covering ACK/event order and restart.
- Go tests for the sequencer, which writes pts per user in the same tx, and for getDifference paging, 429 and too-far.
- e2e for each PR covering its flow: send A, B, C; crash and resend; offline catch-up; a missing message filled in later; receipts; reaction restart.

## 8. Calls made where the diagram is silent (mine, open to correction)

1. **`server_id` type**: the ERD says `text`, but it must sort as "always increasing". I store it as an
   integer column named `server_id`, to avoid sorting digits as text.
2. **getDifference page size**: 100 updates per page, which I picked. Message history pages stay at 50 per the diagram.
3. **getDifference endpoint**: `GET /difference?pts=` (and `GET /history?conv_id=&before=`) on the existing public HTTP API (the same
   auth as media upload). The socket gateway only signals.
4. **Update-log retention**: keep 7 days. Past that → "too far behind".
5. **`pending_reacts` key**: one localStorage key per user and device. On desktop it lives in the renderer's localStorage.
6. **Extra play columns** (`reaction_played_rev`, `reacts_base_rev`) are kept. The C5 "remember it was played" state needs them.
7. **Notification (C3)**: OS notifications go through Electron `Notification` on desktop and the web Notification API on the web, only when allowed.
8. **A REACT event carries the message's full reaction set at its `rev`.** That is every member's count per react_key. "Apply only if newer rev" then replaces the message's `message_reacts` rows as a whole, so an older event that arrives late (through a gap) can be skipped safely. This matches the ERD: there is no per-row rev, no "cleared" marker row, and only `messages.reaction_rev`. A message has at most 50 members, so the payload stays small. The "too far behind" full list uses the same shape.
9. **Merged features outside the v1 pages stay** as extra columns and kinds:
   - attachments/media (`attachment_enc`, `media_id`; this is the `uploading` status)
   - recall (its own update-log kind `recall`)
   - encrypted local columns (`body_enc`)
   - search index
   - E2EE sealed bodies
   - reacts-catalogue renderer fields (`renderer`, `sha256`)
   Dropping any of them would break merged work, which is an anti-goal.
10. **Receipts in the update log:**
    - My READ writes one update (kind `read`) to **my own** log, so my other devices get it, and it returns that pts.
    - Another member's DELIVERED/READ writes a `receipt` update **only to the senders of the messages it covers**, as main's RECEIPT does today.
    - DELIVERED writes nothing to my own log.
11. **Reaction unread (C2–C6):**
    - Stored on the client per message as `reaction_seen_rev` (an extra column, like the play columns).
    - The badge is per chat: the number of my messages with an unread reaction.
    - The reaction READ is a `REACT_READ{conv_id, server_id, rev}` frame. The server writes a `react_read` update to my own log only, so my other devices clear it.
    - The chat's "Mark all read" sends REACT_READ for each one.
13. **Groups are capped at 50 members** (the user decided, 26 Nov). Change `conv_members_admit`, seed data and the sim/load tools to 50. Each message writes at most 50 update rows.
14. **Custom reacts (`react_uploads`)**: the user decided on 26 Nov, "can chunk and upload more, why need ≤ 512".
    - Upload: the bytes go through the existing chunked media upload (`POST /media` → `PUT /media/{id}/chunks/{n}` → `complete`), with a **10 MB** cap per custom react (the user decided, 26 Nov: "can make 10mb").
    - Formats: PNG, GIF and Lottie JSON.
    - Processing: sha256 dedupe (the server skips a known hash), a format check, and a still image (`static_path`).
    - Rejected reasons: `bad_format` and `too_big`, the latter above 10 MB.
    - Visibility: everyone in a chat where the react is used can see and download it.
    - Replace: `rev` + 1, so old messages show the new version, as the ERD says.
12. **Server schema during the stack:** PRs 2–6 edit `001_init.sql` in place and drop the dev Postgres volume, under the same one-time wipe approval. Nothing outside local dev runs this DB.

## 9. Left to the builder

- File and module layout inside the existing hexagonal packages.
- Exact JSON field names on new frames, beyond those the diagram names.
- Which old tests to delete with the old protocol. A rule that still exists in v1 keeps its assertion.

## 10. Design review fixes (26 Nov; independent review against Zalo PC)

These override the earlier sections where they conflict. Diagram rules are unchanged unless §11 says the user decided.

**F1. Push order.**
- The CS keeps a per-session reorder buffer keyed by pts. It holds an out-of-order update up to 200 ms waiting for the missing pts, then flushes.
- The outbox sweeper grace drops from 500 ms to 200 ms, so a redelivered push lands before the client's 500 ms gap timer.
- Test: 2 cores × 2 conversations × 1 user → no getDifference.

**F2. Server write cost and locking.**
- (a) Other members' DELIVERED/READ are **not** in the pts log. They are pushed best-effort as idempotent watermarks, and getDifference/history return the current `conv_receipts` state for the conversations they touch. My own READ stays in my log (the diagram's "READ … returns pts"). This replaces §8.10.
- (b) A SEND_BATCH takes **one pts range per user** (`pts_count = n`), not one pts per message.
- (c) The global lock order is: conversation sequencer mutex → content rows (message, receipt) → `user_pts` rows sorted by user_id, last, just before COMMIT.
- (d) `user_updates` stores no payload; getDifference joins current state.
- Concurrency test: send + react + recall + receipt on overlapping members, no deadlock. Measure append p99 with 10 groups of 50 that share members.

**F3. clientMsgId reuse after a crash.**
- `HELLO_OK` carries the server time and this device's highest accepted `client_msg_id`. The server offset is saved in `account_store`.
- `ENGINE_READY` carries `last = max(DB, server)`. The Page mints ids for held messages only after it.
- A DUP whose conv_id or body hash differs from the original → `REJECTED id_reused`, never "sent".

**F4. Inbound queue keeps `committedPts` and `pendingPts`.**
- On a failed save, rewind to `committedPts`, drop the applied-ahead map, and getDifference again.
- `pts = max(current, page.pts)`, so pts never moves backwards.
- Test: apply(106) fails while apply(107) is queued → 106 is not lost.

**F5. SYNC_NEEDED and getDifference sizing.**
- SYNC_NEEDED fires when ≥ 20 updates have stayed unwritten to the socket for > 1 s (writer stalled), not when the queue length is 20. ACK, ERROR and receipt frames are never dropped.
- getDifference pages hold ≤ 1000 updates or 512 KB (replaces §8.2's 100).
- `more` continuation pages of the same loop are not rate-limited.
- pts = 0 (a new device) goes straight to the too_far snapshot.

**F6. Retention.**
- `user_pts.pruned_upto` is tracked. too_far only when `client_pts < pruned_upto` (or `client_pts > server pts`, see below), so a quiet account is never wiped.
- A client pts AHEAD of the server's (the server lost state, e.g. a wiped dev database) is too_far too: the client takes the snapshot's pts (it may move backward) and reloads. The CS clamps its push dedupe base to the server's pts for the same reason, or every push up to the client's stale pts would be dropped.
- Prune **by pts** below the cutoff pts of the 7-day mark, never by `created_at`.
- The too_far snapshot reads `pts` and the conversation heads in one REPEATABLE READ tx.

**F7. Reacting to a message that isn't ACKed yet.** Taps on a message with `server_id NULL` stay in A4 until the message is ACKed (client-side gate). This replaces "the server maps it to its server_id".

**F8. History and too_far keep reaction state.**
- History and too_far rows carry reactions + `reaction_rev`. Rows loaded from history set `reaction_seen_rev = reaction_rev`, so nothing replays.
- A REACT event for a message not stored locally is skipped; history brings it later.

**F9.**
- When v1/2 removes `outbox`, `clearCacheKeepUnsent` becomes `DELETE … WHERE status = 'sent'`.
- A pts gap of any kind holds DELIVERED/READ for every conversation. That is safe; it can delay them by up to the gap fill.

**Gaps filled (mine):**
- **G1. Conversation and membership updates:** update kinds `conv`, `member_add`, `member_remove`. A new member's history starts at the join server_id. Kicked → the device stops receiving and the chat shows read-only.
- **G2. Logout:** stop the Engine, close the DB (one file per user), clear the user-scoped localStorage keys (`pending_reacts`).
- **G3. Revoked device:** HTTP 401 / `device_revoked` / `session_revoked` → stop all queues, keep rows, go to the login state.
- **G4. Attachments:** text batches skip `uploading` rows. The attachment is sent when its upload finishes, so it gets a later server_id (Zalo-like). An upload that fails 5 times → `failed`.
- **G5. Recall:** recall is a new row (kind `recall`) pointing at its target (Zalo 26.11.10). Applying it marks the target recalled and lowers unread if the target was unread.
- **G6. Unread:** unread = count of others' messages with server_id > my `read_id`. It is recomputed in the same tx as every apply.
- **G7. History paging:** writes only `history_from`, never pts.
- **G8. A core killed between COMMIT and fan-out:** the sweeper redelivers, and the F1 reorder buffer plus pts dedupe handle it. Test it.
- **G9. Web device_id:** stable per browser profile (stored in IDB), not per tab.
- **G10. Storage full on receive:** stop retrying and show "Storage full".
- **G11. List order:** `(server_id NULLS LAST, client_msg_id)`, so unsent rows sit at the bottom.
- **G12. Receipts:** ✓✓ / seen per member come from `conv_receipts` (F2a), on all my devices.
- **G13. C-states:** derived by diffing the old vs new reaction snapshot per reactor (add → C2, remove → REACTION REMOVED, badge −1).

## 11. Diagram changes the user decided (26 Nov)

- **D1. +1 overlay:** the +1 is removed when the saved `reaction_rev` ≥ the rev my tap got (from the ACK), or when an event with my `client_react_id` is saved. The server stores `client_react_id → rev`, so a resend that hits "seen id → skip" returns the original rev.
- **D2. Too far:** clear only the chats whose head moved past my last saved `server_id`: reset their `history_from`, delete their sent rows, and reload 50 per page. Keep the other chats, the search index and the seen/played state.
- **D3. Catch-up gate:** only unsent rows recovered after a crash wait for catch-up. New messages are sent right away; dedupe and server_id keep them safe and ordered.
- **D4 (my call):** keep the 500 ms gap timer and lower server redelivery to 200 ms (F1).
- **D5 (my call):** "≥ 20 behind" means ≥ 20 updates the server could not write to the socket within 1 s (F5).
