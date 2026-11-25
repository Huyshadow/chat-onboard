# v2 sync: Snowflake server_id + per-device queue (design)

Date: 25 Nov 2026 · Branch: `v2/1-db` → next branch stacked on it · Source of truth: the "v2" pages of
`Sequence-Chat Diagram for Onboard v2_final.drawio` (High Level Design v2, Client DB (ERD) v2,
Send/sync/receipts v2, Reaction Sequence Diagram v2, State machines v2). Copy in the repo:
`research_notes/2026-11-25-onboard-v2-final.drawio`. Every v2 page is followed strictly.

## 1. Intent

Move the chat app (Go backend + DeskFlow desktop/browser client + Go CLI) from per-chat `seq` ordering and
per-chat SYNC to the v2 design drawn in the diagram, which copies Zalo PC:

- order = a Snowflake `server_id` minted on any core node (no sequencer, no partition owner per chat);
- delivery = one queue per device, numbered by `action_id`, filled by a fan-out worker after the save;
- the client keeps ONE cursor (`last_action_id` + `verify_list`) for messages and reactions together.

Why: the per-chat sequencer (partition leases, fencing, SYNC per chat, gap hold buffers) is the part that
is hardest to reason about and differs most from Zalo. The user works at Zalo; Zalo PC is the reference.

## 2. Decisions already made (by the user)

| # | Decision | |
|---|---|---|
| D1 | Start fresh: wipe old Postgres volume and old local DBs; no data migration | done in step 1 (commit 4b47f6e) |
| D2 | `server_id` is a **53-bit Snowflake**, a plain JS `number` / Go `int64` / SQLite `INTEGER` everywhere | drifts from Zalo (string msgId), accepted |
| D3 | **Cut `seq` now**: no period where both ids run | steps 2 + 3 of the old plan become one change |
| D4 | **Reactions move to v2 in the same change**: they ride the device queue (`kind = 'react'`), the per-chat event log goes | step 4 joins too |
| D5 | Stacked draft PRs (CLAUDE.md default) | see §9 |

## 3. Goals, non-goals, anti-goals

Goals
- Every `seq` / `event_seq` / `upToSeq` / `ref_seq` / `since_seq` / `message_seq` use is gone from server, wire,
  desktop, browser and CLI. `conv_state`, `conv_event_counter`, `observation_events`, the chat-partition rows of
  `partition_epoch` and the Sequencer/OwnershipManager/lease code are deleted. `server_msg_id` (uuid v7) is dropped;
  `server_id` replaces it everywhere.
- Send: draw → save → send ∥; server dedupes by (sender, device, clientMsgId), returns the old `server_id` on dup.
- Receive: PUSH `(action_id, item)`; draw ∥ save; cursor in the same tx as the rows; verifier fills holes;
  PULL from the ack point on reconnect/crash.
- Reactions: Reaction Sequence v2 + State machines v2 exactly (taps in localStorage, apply only if
  `rev > reaction_rev`, own REACT comes back through the queue and clears the overlay).
- Receipts by id: DELIVERED / READ carry `upToId` (a `server_id`); `conv_receipts` rows only go up.

Non-goals (this change)
- **Eviction / EVICTED refill** (old step 5). The queue is never trimmed here; `evicted_upto` stays 0. Step 5 adds
  trimming + the per-chat refill. `EVICTED` does not exist in the code today: this change adds the error code
  (carried on the PULL reply when `fromActionId < evicted_upto`, never sent yet) and a client handler that logs and
  fully reloads the open chats, so step 5 only adds the server side and the nice refill.
- Server-as-broker (deleting bodies after delivery). Diagram v2 says history is kept, 1 copy per chat.
- Edit / recall redesign. Recall keeps working, only re-keyed (`ref_server_id`).
- Splitting reactions into their own stream (Zalo does; diagram notes it as a later option).

Anti-goals (failure even if it "works")
- A cursor that moves past a row that was not saved (diagram rule: never past a failed save or a hole).
- Counting a reaction tap twice after a crash or a late ack.
- Bubble order that changes after refresh (order must come from `server_id` only, ties broken by nothing else
  being possible since Snowflakes are unique).
- Weakening existing test assertions to make the cut pass (CLAUDE.md).

## 4. Constraints

- Postgres schema is one idempotent file `backend/migrations/001_init.sql`; since D1 we edit it in place and drop the
  volume (`docker compose down -v`) — no ALTER ladders for the removed tables. The obsolete upgrade sections and
  the `testdata/001_init_pre_*.sql` fixtures with their tests go.
- Client schemas (SQLite `schema.ts` v6, IndexedDB `indexeddb-schema.ts` v4) are "one layout, wipe on older" (step 1).
  This change edits them in place and bumps to SQLite v7 / IDB v5.
- Field encryption stays: `body_enc` etc. are sealed with AAD. Today sent rows seal with `seq`, `server_msg_id`
  and `ts` (`frontend/.../database.ts:90`, `queries.ts:70`), so switching AAD on ACK would mean re-sealing and break
  "ACK = one UPDATE". New AAD = `(conv_id, client_msg_id)` for every row, sent or not, for its whole life;
  `client_msg_id` is added to `WireMessage` so received rows have it too.
- 53-bit ids must survive JSON, `node:sqlite` (`INTEGER` read as number is exact below 2^53) and IDB keys.
- Zalo PC is the reference for any behaviour the diagram does not pin down (`research_notes/`).

## 5. Approaches considered

**Ordering id** (D2): A) Zalo string msgId, 64-bit — exact, Zalo-like, needs string compare + padded IDB keys.
B) 53-bit Snowflake as number — simplest code. **Picked B** (user).

**When `seq` goes** (D3): A) run both ids, cut later — every PR runnable, temporary dual code.
B) cut now — one larger change, no throwaway code. **Picked B** (user).

**Reactions** (D4): A) re-key to `server_id` only, keep per-chat event log for reactions until later.
B) move reactions onto the device queue now. **Picked B** (user).

**One appender per device** (my call, not asked): the diagram says "fan-out worker split by device_id".
- (a) Postgres row lock: any core does `UPDATE device_queue_head … RETURNING` inside the fan-out tx. Simple, but a
  200-member group locks hundreds of head rows in one tx (lock-order care, long tx).
- (b) Device partitions with leases (first pick, rejected in review): hash `(user_id, device_id)` into `P = 16` device partitions; reuse
  the existing lease + fencing machinery (`OwnershipManager`, `LeaseBackend`, epochs) so exactly one core owns each
  device partition and is its only appender. Matches the diagram and reuses tested code; the chat-partition use of
  that machinery goes away, the device-partition use replaces it.
  Caveats found in review: the lease code is hard-wired to `conversation.Partitions` and `seq:owner:<p>`
  (`leases.go`, `ownership.go` Tick/shares) and needs a key prefix + partition count; Redis only hands out epoch
  numbers, the refusal of a stale owner is the Postgres `UPDATE partition_epoch … WHERE epoch <= $2`
  (`messages.go:88,149`), so a device-partition epoch table must stay; and fan-out stalls ~4 s (TTL + renew) when
  a core dies.
- (c) **Postgres `fanout_partition` rows + `FOR UPDATE SKIP LOCKED` (picked, user 25 Nov)**: same 16 device
  partitions (hash of `(user_id, device_id)`); each fan-out tx locks one partition row, drains its tasks in order,
  commits. One appender per partition at a time, the row lock is the fence (no epochs), no TTL stall when a core
  dies, no lease code. The whole lease/ownership machinery (`OwnershipManager`, `LeaseBackend`, `leases.go`,
  `partition_epoch`) is deleted with the chat partitions.

## 6. Design

### 6.1 Ids

- **Snowflake (53 bits)**: `41 bits ms since 2026-01-01T00:00:00Z | 4 bits node | 8 bits sequence`. ~69 years,
  16 core nodes, 256 ids/ms/node; sequence overflow waits for the next ms; a clock that goes backwards waits until it
  passes the last issued ms (and logs `snowflake.clock_back`); a jump back of more than 5 s fails fast instead of
  waiting. Node id 0–15 comes from config `CHAT_NODE_ID` (required for core; `demo.sh` sets 1–3, it can start
  `core-3`). At start the core claims its node id with Redis `SET snowflake:node:<id> NX` + TTL renewed with the
  heartbeat, and refuses to start if another live core holds it (two cores with one id = duplicate ids).
  Package: `backend/internal/platform/snowflake`.
- `server_id` = Snowflake. Bubble order everywhere = `server_id` ascending; unsent rows (no `server_id`) sort after
  all sent rows by local `ts` (the clientMsgId clock from the send-id-before-draw commit).
- `client_msg_id` stays the idempotency key (made in the Page, never re-generated).
- `action_id` = per-device counter, starts at 1, no holes (the appender increments in the same tx as the insert).

### 6.2 Server data (Postgres, `001_init.sql`)

- `messages`: PK becomes `(conv_id, server_id)`; drop `seq`, `epoch`, `dev_seq`, `inc`, `ref_seq`
  → `ref_server_id`; keep dedupe unique `(sender_user, sender_device, client_msg_id)`; `reaction_revision` stays
  (it is the per-message `rev`).
- `fanout_tasks (task_id bigserial PK, part int, conv_id, server_id, kind 'msg'|'react', rev bigint NULL,
  created_at)`, index `(part, task_id)` — written in the SAME tx as the message / reaction change, one row per
  device partition that has at least one target device (target partitions come from the member/device cache,
  `conversation/cache.go`, not a DB read per send). The worker handles a partition's tasks strictly in `task_id`
  order; the in-process fast path only wakes the worker, it never hands over a task out of order.
  This replaces `outbox` (per-conv, seq) and the Kafka/sweeper path.
- `device_queue_head (user_id, device_id, last_action_id, evicted_upto)` and
  `device_queue (user_id, device_id, action_id, kind, conv_id, server_id, rev NULL, created_at)` — from step 1,
  plus `rev` (set for `react`: the message's reaction rev this entry announces).
- Reactions: `message_reactions` re-keyed `(conv_id, server_id, user_id, react_key)`; a new
  `reaction_changes (conv_id, server_id, rev, user_id, react_key, op, count, client_react_id)` keeps what one rev
  changed, so a PUSH/PULL of a `react` entry can carry the change + `client_react_id` (needed for 2b "my own react
  comes back → clear overlay"). Drop `observation_events`, `conv_event_counter`. The reaction usage ranking and the
  RC-30 prune (`prune.go`) read `observation_events` today; they move to `reaction_changes` (pruned by the same job).
  Reaction ops follow the diagram: `react(msg, emoji, add / remove, client_react_id)`; clear = ERD clear marker
  (`react_key = ''`, taps 0 on clear). Today's code has add(delta)/clear (`react.go`) and is changed to this.
- Receipts: Redis receipt store keeps per-member `upToId` (a `server_id`) instead of `upToSeq`; only goes up.
  Postgres too: `conv_members.delivered_seq/read_seq` (+ CHECK) → `delivered_id/read_id`, written by `cursors.go`
  and `cursor_flusher.go`.
- E2EE: `e2e_convs.since_seq` → `since_server_id`.
- Drop the old `outbox` and `partition_epoch`; add `fanout_partition (part int PK)` with 16 rows, locked
  `FOR UPDATE SKIP LOCKED` by the fan-out tx (§5 (c)). The partition-count startup check moves to it; touches
  `cmd/chat/core.go:80`, `pool.go:81`, `testenv.go:75`.
- Devices: today a device row is created only at login or send (`sessions.go:169`, `identity.go:33`). HELLO
  registers the device and its `device_queue_head` row, or a receive-only device (CLI) gets nothing.

### 6.3 Server flow

Send (any core, no routing to an owner):
1. CS receives `SEND_BATCH` (diagram: ≤ 12 msgs or 64 KB, 1 batch in flight per chat), rate limiter per device +
   account (RATE_LIMITED + retry_after_ms; dupes are free).
2. Core, per message: membership check → dedupe `(sender, device, clientMsgId)` → dup = old `server_id`.
3. Mint Snowflake → 1 tx: insert `messages` row + one `fanout_tasks` row per target device partition
   (targets = all members' devices + the sender's other devices; not the sending device). Commit →
   `ACK_BATCH` with per message `OK | DUP (old server_id) | REJECTED | RATE_LIMITED`.

Fan-out worker (diagram: "split by device_id", "1 appender per device → in order"), any core:
1. Poll / get woken for partitions with `fanout_tasks` (fast path: wake-up when the same core wrote it; slow path:
   poll every 100 ms like today's sweeper).
2. ONE tx: `SELECT … FROM fanout_partition WHERE part = p FOR UPDATE SKIP LOCKED` (skip if another core holds it),
   then for its tasks in `task_id` order, for each target device of partition `p`: `last_action_id += 1`, insert
   `device_queue` row, delete the task. Commit releases the lock.
3. After commit: PUSH `(action_id, item)` to the device's CS node via the existing Redis pub/sub `cs:<node>`
   (group by CS node as today). Best effort; the queue is the truth.

PULL (HTTP, `fromActionId`, limit, e.g. 200): returns queue entries `> fromActionId` joined with message rows
(`msg`) or `reaction_changes` row (`react`), `hasMore`, and the device's `last_action_id`. The device's ack point is
`fromActionId` itself (what the client has verified): nothing is deleted in this change (eviction is step 5).

VERIFY → PUSH_MISS (socket), as the diagram: client sends `VERIFY {ranges}` = the action_id ranges it is missing
between its ack point and its highest seen id; server answers `PUSH_MISS {entries}` with those entries (same shape
as PULL items). Trigger: ≥ 22 held ids → VERIFY now, else after 30 s; VERIFY early when the chat comes to the
foreground and always before READ (else a hole gets marked seen). When a device is ≥ 20 entries behind, the socket
sends only `SYNC_NEEDED` (no data) and the client PULLs.
Heartbeat: PONG is built in the CS with no core call (`server.go:366-372`). The fan-out worker writes the device's
`last_action_id` to Redis after each commit; the CS reads it in the same round trip as `Presence.Refresh` and puts
it in PONG, so a lost LAST push is found without waiting for another one (no DB read per PING).

Reactions, as the diagram: `REACT batch [client_react_id, server_id | client_msg_id, react_key, add | remove]` →
server: seen `client_react_id` → skip; new → apply, `rev + 1` on the message (every applied op, so my own entry
always comes back), write `reaction_changes` + `fanout_tasks(kind react, rev)` in the same tx; unsent msg → map
`client_msg_id` → `server_id`. Reply `ACK {client_react_id, rev}`. Targets = all members' devices **including the
sender's own device** (2b). Dedupe by `(user, device, client_react_id)` replaces `observation_events_dedupe`.

History (diagram: "Chat history, 1 copy per chat, never deleted"; "SYNC_BATCH per chat"): `SYNC_BATCH` per chat
returns `msgs + hasMore` by `server_id`, outside the queue. Used for the EVICTED refill (step 5) and for loading
older messages of a chat. INBOX (chat list) is not in the diagram and stays as today, re-keyed to `server_id`.

Receipts: DELIVERED `{conv_id, upToId}` after the client's commit; READ `{conv_id, upToId}` debounced 300 ms; stored
per member, only up; pushed to members as today (receipts are not queue entries in this change — they are state,
the client re-reads them with the chat on PULL/open).

### 6.4 Client data

SQLite v7 / IDB v5 (edit in place, wipe on older):
- `messages`: `seq` is dropped. The exact primary key is left to the builder (§10), within these rules: one row per
  message (sent or unsent), ACK = one UPDATE of the same row (sets `server_id`, `status = 0`), unique
  `(conv_id, server_id) WHERE server_id IS NOT NULL`, unique `client_msg_id WHERE NOT NULL`, partial index
  `WHERE status <> 0` for resend.
- Columns per ERD v2: `status` (0 sent · 1 pending · 2 uploading · 3 failed), `attempts` (max 5 → failed),
  `error_code`, `error_param`, `reaction_rev`. The `outbox` table/store is removed (merged into messages).
- `message_reacts` per ERD v2: keyed `(conv_id, server_id, user_id, react_key)`, `count` (taps · 0 on clear),
  `react_key = ''` = clear marker; `reaction_rev` on `messages`; drop `reacts_base_rev`.
- Drop `conv_state` / IDB `convs`. `sync_cursor('msgs')`, `conv_receipts`, `meta` from step 1 are used.

### 6.5 Client flow (Engine = utility process on desktop, worker in browser; one module for the cursor)

- **Send**: as the diagram: Page makes clientMsgId → draw → save pending row ∥ SEND_BATCH. Send queues per chat:
  1 batch in flight, ≤ 12 msgs or 64 KB, chats don't block each other. No ACK in 10 s → attempts + 1, resend the
  SAME batch; retry 1 → 2 → 5 → 10 → 30 s, max 5 → failed. ACK_BATCH: OK / DUP → sent (UPDATE row), REJECTED →
  failed, RATE_LIMITED → pause this chat until retry time, then send in order, same ids. Resend after crash =
  `status IN (1,2) ORDER BY client_msg_id`; failed rows are never auto-resent.
- **Receive**: PUSH / PULL / PUSH_MISS all go into the inbound queue keyed by `action_id`. Per batch: draw ∥ save;
  the save tx writes messages / reaction rows AND the new cursor (`last_action_id = max(cur, ids)`, `verify_list`
  updated). Dup `server_id` → ignore row, still advance cursor. Unknown message for a `react` entry → hold the
  reaction change in memory until the message arrives (or drop after the PULL that should have brought it).
- **verify_list**: JSON array of `[from, to]` ranges of action_ids saved above the ack point. Ack point = highest id
  with no hole below it. PULL always starts at the ack point, never past a hole; pulled pages = verified. VERIFY
  timing as the diagram (§6.3): ≥ 22 ids now, else 30 s; early on foreground; before READ. The PONG
  `last_action_id` > highest seen also triggers it (author's call, not drawn).
- **Reconnect / start**: PULL from the ack point until `hasMore = false` (1 tx per page: page + cursor +
  verify_list, `ON CONFLICT DO NOTHING`, my pending → mark sent), then one `DELIVERED_BATCH` (all chats, 1 call),
  then live pushes; open chat drawn from DB first (diagram "Why this order").
- **Engine crash recovery** (diagram): lock DB + `meta.engine_epoch++` → read unsent rows → `ENGINE_READY` (unsent
  list); the Page holds new msgs while recovering → `RECONCILE_DONE` → send. Page sees 3 missed Engine heartbeats →
  Engine dead → restart. Recover: in_flight (memory) → still pending, uploading → resume upload, resend in id order.
- **Reactions**: Reaction Sequence v2 as drawn — taps in localStorage, sendQueue flush 300 ms / ≤ 12 per chat,
  resend same ids same order after crash, no +1 on resend, ack writes nothing, only REACT entries write
  `message_reacts`: `applyReactChanges(page)` in action_id order, 1 tx (reacts + `reaction_rev` + cursor +
  verify_list), skip if `rev ≤ reaction_rev`; overlay cleared after the commit of my own entry.
- **Receipts / unread**: unread = count of rows with `server_id > my read_id` (cap the count at 99+ like today);
  DELIVERED after commit, READ debounced 300 ms; `delivered_id` / `read_id = max(old, new)`; the server sends
  delivered to the sender and my READ to my other devices.

### 6.6 Wire

Frames change in `backend/internal/contract/proto/frame.go` and `frontend/src/chat/adapters/server/protocol.ts`
together; no compatibility with old clients (D1): `PROTOCOL_VERSION` 4 → 5 (`protocol.ts:14`) and
`cs/adapters/tcp/compat.go` is deleted. Frame numbers are only appended, never renumbered (`frame.go:23`); removed
frames keep their number as reserved. Field names on the wire stay snake_case (`protocol.ts:24`).
Today's frames: SEND, ACK, DELIVER, SYNC/SYNC_RESULT, INBOX/INBOX_RESULT, DELIVERED, RECEIPT, REACT_ADD/CLEAR/ACK/
REJECT, EVENT*, REACTS (`frame.go:27-49`).
New (names from the diagram): `SEND_BATCH`, `ACK_BATCH`, `PUSH {action_id, kind, item}`, `VERIFY {ranges}`,
`PUSH_MISS {entries}`, `SYNC_NEEDED {}`, `REACT` batch + its `ACK {client_react_id, rev}`, `SYNC_BATCH` per chat
(history), HTTP `PULL (fromActionId)` → `GET /pull?from_action_id=&limit=`.
Changed: `RECEIPT {conv_id, user_id, up_to_id, kind}`, `DELIVERED {conv_id, up_to_id}`, new `DELIVERED_BATCH`
(all chats, after a PULL), PONG `+ last_action_id`,
INBOX re-keyed to `server_id`.
Removed: `SEND`/`ACK` (single), `DELIVER` (seq), `SYNC`/`SYNC_RESULT` (seq), `REACT_ADD/CLEAR/ACK/REJECT`, `EVENT*`.

### 6.7 Go CLI + tools

`backend/internal/client` (zcli), `backend/internal/tools/{sim,load}`, `backend/e2e` move to the same protocol: CLI
keeps its JSON state file with `lastActionId` + `verifyList` instead of per-chat cursors; `recall <conv> <server_id>`.
Also: fixtures in `internal/core/adapters/postgres/testdata`, `internal/architecture/dependencies_test.go` and
`legacy.json`. The load/sim devices' queues grow forever until step 5 (accepted).
`backend/README.md`: the three "break it" demos are rewritten (demo 1 shows the same `server_id`, demo 2 recovers
by PULL, demo 3 becomes "kill a core mid fan-out → another core takes the partition row and finishes"); the frame tables (ZL-M4/M6) and the
code-reading map rows that point at seq-era files (sequencer, ownership, inbox, state.go Next/Gap, …) are updated.

## 7. Errors and edge cases

- Clock skew between cores → Snowflakes from a slow node sort earlier; accepted (Zalo too). Log skew > 1 s.
- Fan-out worker crash mid-task → tx rolled back, row lock released, task still there; the next core to lock the
  partition row redoes it.
- Known risk (found in review, diagram rule kept): a `react` entry saved above a hole (rev 5) makes the late one
  (rev 4, brought by VERIFY / PULL) skip by `rev ≤ reaction_rev`. Logged as `react.rev_skipped_late` so we can see
  how often it happens; a fix (e.g. per-row rev) is a later decision.
- PUSH for an action_id the client already has → dedupe by action_id (cursor) and by server_id/rev (rows).
- Save fails on the client → cursor not moved; the bubble stays (draw ∥ save), retry the save; never ACK past it.
- Reaction for a message the client doesn't have yet (out-of-chat or before history load) → held; see §6.5.

## 8. Testing

- Unit: Snowflake (layout, overflow wait, clock back), verify_list (ranges merge, ack point, holes), apply rules
  (rev, dup server_id, dup action_id), fan-out tx (SKIP LOCKED: one appender, no-hole counter).
- Contract: both client stores pass the same persistence contract (existing suite, re-keyed).
- Server integration (Postgres + Redis via Docker): send dedupe, fan-out to N devices, PULL paging, VERIFY/PUSH_MISS,
  core kill during fan-out.
- e2e (Playwright, clean build first; reaction/* failures are a known baseline): send/receive two users, reaction
  2b, crash-resend.
- Existing tests that assert seq behaviour are rewritten to the v2 behaviour, not deleted silently; tests of removed
  features (sequencer handover, SYNC gaps, event_cursor) are removed with their feature and listed in the PR.

## 9. Delivery

One logical change on stacked draft PRs (each based on the previous branch, merged together since intermediate ones
do not run end to end): (1) step-1 schema [exists], (2) server data + Snowflake + fan-out worker + PULL/VERIFY,
(3) wire protocol + CS gateway + Go CLI/tools, (4) client stores (SQLite/IDB) + Engine cursor/inbound queue + send
merge, (5) reactions v2 client + server, (6) UI (order by server_id, receipts by id, unread) + docs/README.

## 10. Left to the builder

- Exact local message key in SQLite/IDB (§6.4) within the stated rules.
- Partition count (16 suggested), PULL page size, worker poll interval. (VERIFY timing is fixed by the diagram.)
- Module/file names, how the Engine's existing queues are reshaped, test file layout.
- How held reactions (§6.5) are bounded (size / time).

## 11. Review questions — resolved (25 Nov)

Rule: the v2 diagram pages are followed strictly; a question is only asked where the diagram is silent.

| # | Question from review | Answer | Source |
|---|---|---|---|
| Q1 | New device / old messages / scroll-back | new device starts at server head; history by `SYNC_BATCH` per chat; INBOX (chat list) unchanged, re-keyed | diagram (Send/sync v2 "new device → server head", HLD "Chat history", "SYNC_BATCH per chat"); INBOX not drawn |
| Q2 | Reaction entry saved above a hole | `skip if rev ≤ reaction_rev`, applied in action_id order; edge case kept as a known risk (§7) | diagram (Reaction v2) |
| Q3 | Own message order on send failure | per chat 1 batch in flight, resend SAME batch, resend in id order | diagram (Send/sync v2 send queues) |
| Q4 | Reaction that changes nothing | every applied op does `rev + 1` + fan-out, so my entry always comes back; `ACK {client_react_id, rev}` | diagram (Reaction v2 "apply, rev + 1, fan-out") |
| Q5 | Reaction ops | add / remove + ERD clear marker | diagram (Reaction v2, ERD v2) |
| Q6 | How to keep 1 appender per device | `fanout_partition` rows + `FOR UPDATE SKIP LOCKED` | user (diagram only says "split by device_id, 1 appender per device") |
