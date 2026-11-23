# Move the code onto "Ver Final (hopeso)" diagram — design

Date: 23 Nov 2026 · Source: `~/Downloads/Ver Final (hopeso).drawio.xml`, pages **High Level Design**,
**Client DB (ERD)**, **Send, sync, receipts**, **Reaction**. The other three pages (Telegram sequence,
state machines, reaction animation) are research, not in scope.

## Intent

The user wants the client (Electron desktop + browser) and the Go server to **match the diagram exactly**,
box for box. The diagram is the spec; where code and diagram disagree, the code moves. Zalo PC stays the
reference for anything the diagram leaves open (CLAUDE.md).

## Goals

- Every table, column and index on the Client DB page exists in desktop SQLite **and** browser IndexedDB.
- Every frame, limit, timer and rule on Send/Sync/Receipts and Reaction is implemented with the diagram's
  numbers (listed below so nobody has to reopen the drawio).
- The server matches the High Level Design server lane: gateway, rate limiter, dedupe, sequencer,
  inline delivery + receipts, message store + receipt store.

## Non-goals

- Telegram pages, reaction animation canvas (separate work).
- Server-as-broker / retention (18 Nov decision still open). The server **keeps** its message store,
  because SYNC from `synced_seq` needs it.
- Backward compatibility with the old wire protocol: no old clients exist, old frames are deleted.

## Anti-goals

- A PR that leaves the app broken or e2e red (beyond the known `reaction/*` baseline failures).
- Losing a user's local data on upgrade.
- Applying Postgres/Redis changes directly — they go to the user as a proposal; the user applies.
- Editing an already-shipped migration (client schema v1–v5, server `001_init.sql` content that is applied).

## Constraints

- Stacked draft PRs, one per step, each based on the previous (CLAUDE.md). Branch from fresh `origin/main`.
- Client schema: add **v6** in `frontend/src/db/adapters/sqlite/schema.ts` and the matching IndexedDB
  version in `indexeddb-schema.ts`; never edit v1–v5 steps.
- Server DB: new migration file proposed to the user, not applied by us.
- No `git stash` / `reset --hard` / `checkout .`.

## Approaches considered

- **A. One flow at a time, client + server together (picked).** Each PR moves one diagram area end to end and
  ships green. Lets the user check each PR against one diagram page. Cost: ~7 stacked PRs.
- B. New engine beside the old one behind a flag, then switch. Rejected: one huge review at the end, two
  engines to maintain, nothing checkable against the diagram until the end.
- C. Layer by layer (client DB, then client, then server). Rejected: app broken between layers; no flow can be
  verified against its page until everything lands.

## Where the code is today (origin/main 3391399)

| Area | Today | Diagram |
|---|---|---|
| Client messages | `messages` PK `(conv_id, seq)` WITHOUT ROWID + separate `outbox` table | one `messages` table, `local_id` PK, `seq` NULL until sent, `status`, `attempts`, `sender_device_id` |
| conv_state | `cursor`, `last_seq`, `read_seq`, `event_cursor` | `synced_seq`, `server_seq`, `event_cursor` |
| Receipts | memory only | `conv_receipts` table (per member) |
| Ordering on wire | `dev_seq` + `inc` pipelining, one SEND per message | `SEND_BATCH` per chat, 1 batch in flight, dedupe by `(sender, device, clientMsgId)` |
| Sync | socket SYNC per chat, 200 rows/page | HTTP `SYNC_BATCH` ≤ 50 chats, `SYNC_NEEDED` socket signal |
| Server delivery | Postgres `outbox` + fan-out scheduler/sweeper + Redis | inline delivery for groups ≤ 50, no fan-out queue |
| Reactions | `op_id`, memory-only taps | `client_react_id`, pending in localStorage, events-only writes |
| Rate limit | `rate_limited` error code | per device + account limiter, `RATE_LIMITED` + `retry_after_ms` |

## The design (decided by the user via the diagram)

### Architecture (High Level Design page)

- Each device: **Page (renderer)** → **Chat Engine** (worker / utility process) → **DAL** → **Local DB**.
  Every engine runs both a send side and a receive side.
- Engine queues: **Send queue ↑** per chat, keyed by clientMsgId (my sends not ACKed yet, retry until ACK).
  **Inbound queue ↓** per chat, serial, keyed by seq — everything from the server, ACKs included. An ACK sets
  seq, then drops the message from the send queue.
- DAL: **1 writer queue, 1 tx at a time**, own read connection (reads never block), **DB lock + epoch** so only
  one writer exists. Write queue flushes at **50 items or 5 ms**.
- Server: realtime gateway (WebSocket/HTTP) → rate limiter (per device + account) → dedupe
  `(sender, device, clientMsgId)` → sequencer (seq per chat) → delivery + receipts → message store (msgs +
  events) + receipt store (per-member upToSeq). Group ≤ 50 → deliver inline. Dupes → return old seq.

### Client DB v6 (ERD page) — all columns exactly as drawn

- `account_store` is **not a table**: the signed-in `user_id` + `device_id` scope the file
  (`userData/chat/user@device/chat.db`, encrypted) / IndexedDB name (`chat-user-device`).
- `conversations(conv_id PK, kind direct|group, title_enc, member_count ≤ 50, updated_at)`.
  Today's `peer_user`, `peer_name_enc` columns are not on the diagram → dropped in v6.
- `members(conv_id, user_id PK, name_enc)` — name filled lazily.
- `conv_state(conv_id PK, synced_seq, server_seq, event_cursor)`.
- `conv_receipts(conv_id, user_id PK, delivered_seq, read_seq, read_at)` — my own row = my read seq.
- `messages(local_id PK, conv_id, seq NULL, server_id NULL, client_msg_id INTEGER, sender_device_id, sender,
  body_enc, ts, reaction_rev, reacts_base_rev, status, attempts)`;
  `UNIQUE(conv_id, seq)` (NULLs allowed), `UNIQUE(conv_id, sender, sender_device_id, client_msg_id)`,
  partial index `(status, client_msg_id) WHERE status <> 'sent'`.
  Saved statuses: `uploading, pending, failed, sent`. `in_flight` / `throttled` are Engine memory only.
- `drafts(conv_id PK, text_enc)`.
- `message_reacts(conv_id, seq, user_id, react_key PK, count, rev)` — empty key = clear marker, count 0 only there.
- `reacts(react_id PK, react_key UQ, renderer, static_path, animation_path, sha256, source builtin|custom,
  owner_id IDX, name, rev, deleted)`.
- `react_uploads(upload_id PK, name, file_path, sha256, replaces_key, status, error, created_at)`.
- **Why one table, not outbox + messages** — the ERD's own table: one read, one UPDATE on ACK, `seq NULL`
  keeps unsent rows out of sync queries, partial index keeps crash-resend cheap.

### Send (page part 1 + 2)

- **clientMsgId** is made in the Page at send time, as the idempotency key (not order). Engine never
  regenerates it, only fills one if missing (forward, resend). Rule: `now = Date.now() + (serverTime −
  deviceTime)`; re-sync if the clock jumps; `lastId = MAX(now, last used id)`. Local order = `localSeq` from
  the Engine.
- Flow: Page takes id → draws bubble (🕒 pending) → gives to Engine → Engine **saves ∥ sends**
  (`enqueueWrite(INSERT pending, seq NULL)` without awaiting; send doesn't wait for save).
- Engine send queue per chat: own order, **1 batch in flight**, chats don't block each other, shared pacing.
  **Batch max 12 msgs or 64 KB.** D, E typed while a batch is in flight wait for the next batch; the next
  batch goes after the ACK, without waiting for the save.
- Page: **≥ 50 pending → toast "Sending too fast"**, text stays in the input. Otherwise always draw, no toast.
- Server: reserve seq range + insert + event in **1 tx** per batch (counter rolls back with the tx; members of a
  chat wait on the chat lock). Dedupe by `(sender, device, clientMsgId)`, smaller wins.
- **ACK_BATCH**: whole batch `OK` or `RATE_LIMITED`; per message `OK` / `DUP(seq, server_id)` /
  `REJECTED(reason)`. On ACK (no await): OK/DUP → set seq, server_id, `sent` (not saved yet → insert as sent);
  `server_seq = max(server_seq, seq)`; no gap → move `synced_seq`; gap → keep, missing after 1 s → dirty → SYNC.
  REJECTED → `failed`, no retry.
- RATE_LIMITED: pause **only that chat** until `retry_after_ms` (persisted, survives restart); new msgs show
  🕒; unpause → resend in order with same ids; never dropped. Rate limit is per device + account, SEND and SYNC
  counted separately; dupes are free.
- Retry: no ACK in **10 s** → `attempts + 1`, resend the **same** batch, don't send the next.
  Offline → "waiting for network", attempts not counted; 5xx counts; RATE_LIMITED doesn't.
  **Max 5 attempts → failed.** Backoff **1 → 2 → 5 → 10 → 30 s**. Tap resend → attempts 0. Failed rows are never
  auto-resent.
- Local DB save fails: keep in memory, still send, retry next flush (skip already-sent). Known MVP risk
  (save failed + crash before ACK → lost) is accepted; UI never shows Sent before ACK; log + count failures.

### Crash recovery (page alt blocks)

- Only 1 Engine: kill old → confirm exit (SIGKILL after 2 s) → restart with backoff 1 → 2 → 5 s; DB lock +
  epoch++, older epoch ignored. WAL keeps committed work.
- On start: read `status IN ('pending','uploading') ORDER BY client_msg_id` → `ENGINE_READY(unsent)`; uploading →
  resume upload; resend in id order; **SYNC first, resend only what the server lacks**.
- No sends while recovering: Page holds new msgs, `RECONCILE_DONE` → send in id order; same id never queued twice.
- Engine-only crash: Page detects (IPC closed / 3 missed heartbeats); unsaved D, E → failed (tap retry).

### Sync (page "Sync" block + Receive part)

- Socket = live + signal: pushes new msgs; **≥ 20 behind → only `SYNC_NEEDED {convId, server_seq}`**.
- HTTP = catch-up data: `SYNC_BATCH [(convId, fromSeq)…]` → per chat **≤ 50 msgs, ≤ 200 total**, `hasMore` /
  `nextSeq` per chat (+ server_id, device_id, client_msg_id). Repeat while hasMore. **≤ 50 chats / request, open
  chat first.** 429 + Retry-After → retry the same request.
- Save each response in 1 tx: my pending → UPDATE, others → INSERT (`ON CONFLICT DO NOTHING`), move synced_seq.
- Login: HTTP sync ∥ socket connect → get server time + each chat's server_seq → catch up page by page (1 tx
  each, crash → resume) → hold live pushes until done (old seq drop, gap → 1 more SYNC) → resend unsent same id →
  receipts. **Catch up first, then send.**
- Receiver: duplicate seq → ignore; next in order → save + show; **gap → hold (max 20), wait 1 s**, still
  missing → "need sync" list; **every 1–2 s (+0–500 ms jitter) one SYNC_BATCH for the list**, 1 at a time.
  `synced_seq` never jumps a gap. Draw only after commit. Save fails → no draw, no DELIVERED, retry with backoff.
- Show the list: reads on own connection, **50 msgs / page**, older from server, unsent at bottom of page 1, list =
  messages + Engine memory deduped.

### Receipts

- `DELIVERED_BATCH [(convId, upToSeq)…]` — 1 call for all chats, 1 per flush, max seq, always ≤ `synced_seq`.
- `READ upToSeq` debounced **~300 ms**, never above synced_seq; server sets delivered = MAX(delivered, read)
  and sends my READ to my other devices (unread = 0).
- Sender: merge receipts (max per chat) → UPDATE `conv_receipts` next flush; ✓✓ / seen keep max, never go back.
  Group: per member.

### Reaction v1 (Reaction page)

- Tap → show now + save pending to `localStorage pending_react:<userId>` with a new UUID `client_react_id` and a
  local tap counter → give to Engine. sendQueue flushes **every 300 ms, ≤ 12 per chat, 1 batch in flight**.
- `REACT batch [client_react_id, seq | client_msg_id, emoji, op]`. Server: seen client_react_id → skip; new →
  apply, bump `reaction_rev`, log REACT event; no seq yet → map client_msg_id → seq.
- **Ack writes nothing to the DB** — it only drops the id from `pending_react` (stop resending).
- **Only REACT events write `message_reacts`**, in 1 tx with `reaction_rev` + `event_cursor`, applied only if
  `event.rev > local reaction_rev`. Ack and event may arrive in either order.
- **2b:** my own REACT event comes back to my device → 1 tx → then clear the ❤️ overlay for that
  client_react_id. No +2, no flicker, no late-ack undo. SYNC events also carry client_react_id.
  Server already pushes REACT events to the sender's own device (`Fanout.DeliverEvent` skips no device; only
  `Deliver` for messages skips the sender device) — keep that, no server change needed for 2b.
- Catch-up: reconnect or gap → `SYNC_EVENTS_BATCH` from each chat's `event_cursor`, ≤ 50 chats / request, open
  chat first; ≤ 50 events per chat, ≤ 200 total, hasMore. Server lost old events → full reaction set, continue
  from new cursor.
- Restart after crash: SYNC first, then read localStorage → resend in original tap order with the **same**
  client_react_id, show "sending…", **no +1**; real count arrives with ack/push.
- localStorage rules: only un-acked taps, ordered by counter, keyed by userId, size cap, drop after 1 day; Page
  saves then hands to Engine. Accepted loss: crash before Chromium flushes localStorage.
- Open a chat: draw from local DB → add this session's pending taps → cursor behind → SYNC → pushes keep it live.
- This replaces the 19 Nov "reactions in memory only" decision.

## Calls made by Claude (user can override)

1. **Data upgrade:** v6 migrates in place — `outbox` rows become `messages` rows with `status = pending`
   (attachment rows → `uploading`); `conv_state.cursor → synced_seq`, `last_seq → server_seq`; old `read_seq`
   seeds my `conv_receipts` row. `ids` table → `last used id` kept in the same place the id clock persists it.
2. **`localSeq` = `messages.local_id`**, assigned by the Engine from an in-memory counter seeded from
   `MAX(local_id)` at start (not SQLite rowid — the row is saved in parallel with the send, so the rowid isn't known
   in time). IndexedDB uses the same number as its key.
3. **clientMsgId becomes an INTEGER** on the wire and in the DB (ERD type), still from the clock rule above.
   `dev_seq` and `inc` are deleted from client and server.
4. **Old protocol is removed**, protocol version bumped; no dual support.
5. **Server outbox / fan-out scheduler / sweeper are removed** in PR 5 (inline delivery). The Postgres migration
   is written as a proposal file and handed to the user to review and apply.
6. **Server message store stays** (needed for SYNC); retention is out of scope.
7. **Uncommitted `send-id-before-draw` worktree** is folded into PR 2.
8. **Id high-water mark:** the Page mints ids with the clock rule, seeded at start from the Engine
   (`ENGINE_READY` carries `MAX(client_msg_id)` of this device's rows, and the id clock's persisted `last`); the
   Page reports each new `lastId` to the Engine, which persists it in the same DAL flush as the row. Since ids are
   `MAX(now, last)` on a server-corrected clock, a restart can only reuse an id if the clock goes backwards past
   the last flushed value — the persisted `last` closes that. Web: one tab only (diagram ⚠), so no cross-tab clock.
9. **"Smaller wins" in dedupe** = the first committed copy wins: a DUP answers with the existing seq + server_id;
    inside one batch a repeated clientMsgId is committed once, at its first position.
10. **Custom react uploads (PR 7) flow is Claude's proposal**, since the diagram only has the table:
   pick file → `react_uploads` row `uploading` (file_path kept for resume) → HTTP upload via the existing media
   API, skipped if the server has the `sha256` → `processing` → server answers `ready` (1 tx: insert `reacts`,
   delete upload row) or `rejected(error)`. `replaces_key` set → owner update → server bumps `reacts.rev` → other
   devices see the higher rev on the next reacts directory refresh and re-download. Owner delete → `deleted = 1`.
   The user may redraw this before PR 7 starts.

## PR order (stacked, each green)

1. **Client DB v6** — schema + IndexedDB + DAL (writer queue 50 items / 5 ms, lock + epoch) + migration of
   existing data; engine adapted just enough to keep today's protocol working on the new tables.
2. **Send** — Page-made id, save ∥ send, SEND_BATCH / ACK_BATCH, per-chat queue, retry/backoff/attempts,
   RATE_LIMITED pause, ≥ 50 toast, crash recovery (ENGINE_READY / RECONCILE_DONE). Server: batch commit, dedupe,
   rate limiter. Delete dev_seq / inc.
3. **Sync** — HTTP SYNC_BATCH API, SYNC_NEEDED, hold buffer + dirty list + jittered sync loop, login order.
4. **Receipts** — `conv_receipts`, DELIVERED_BATCH, READ debounce, receipt store on server.
5. **Server delivery** — inline delivery for groups ≤ 50, remove outbox/scheduler/sweeper (DB proposal to user).
6. **Reaction v1** — client_react_id, localStorage pending, events-only writes + 2b overlay, sender-device push,
   SYNC_EVENTS_BATCH.
7. **Custom react uploads** — `react_uploads`, new `reacts` columns in use, upload/processing flow.

Each PR: unit tests for the new rules (numbers above are test cases), clean build then e2e
(`rm -rf .vite out .run` first), and a short "diagram box → code file" table in the PR body.

## Left to the builder

- File/module layout inside the existing hexagonal folders (`application/`, `adapters/`).
- Exact HTTP routes and JSON field names for SYNC_BATCH / SYNC_EVENTS_BATCH (follow existing `proto/` style).
- Rate-limiter algorithm and bucket sizes (token bucket is fine; numbers come from current `rate_limited` config).
- Test layout.
