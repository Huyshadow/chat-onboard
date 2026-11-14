# Handoff: message flow + Reaction Framing proposal (13 Nov 2026)

Read this first in a new session. It is the working knowledge behind the Notion proposal page.

## Current state (end of 13 Nov) — read this before the history below

Huy reviewed the page and decided. Sections further down are the history of the day; where they disagree with this section, this section wins.

Decided:
- Shared frame: one frame per message, with a revision counter. 0 = no frame yet; every select or remove adds 1.
- Owner rule: only the member who set the frame may replace or remove it. Empty frame is open to any active member; after the owner removes it, it is open again. Owner = `message_frames.updated_by`. (My reading of "their own create the frame"; not yet confirmed back.)
- Conflict: retry once on the new revision with a new `op_id`. It wins only on your own frame or an empty one; otherwise `FORBIDDEN` and the client shows the owner's frame.
- Parallel send and offline chat list: start today (13 Nov), beside the reaction work.
- Speed is the axis Huy most wants to learn from Zalo. Compare speed, reliability, time, concurrency in every design.

Next work, in order (no code changed yet):
1. Parallel send (client only). Send `dev_seq` and `inc` on SEND, handle `out_of_order` (resend from `Expect`), drop the one-per-conv wait in `pump()` (`engine.ts:24-26`, `:75`), start SEND without awaiting the outbox save (`queueSend`, `:348-359`). Keep `inc` in the `ids` table, new when the outbox is empty. Server check already exists (`postgres/messages.go:79-131`). Time send→ACK p50/p95 before and after with the `stage` hooks.
2. Offline chat list. New client `conversations` table (SQLite + IndexedDB, schema below), filled from `chatConversationTitles`; chat list reads `conversations` JOIN `conv_state` JOIN last message. Client schema change only, no Postgres.
3. Reaction prototype for 19 Nov. Postgres changes are proposals for Huy to apply.
4. Update the harness to the new rules: owner check in `tests/helpers/reaction/spec-core.ts:110`, retry instead of roll back in `reference-client.ts:306-318`, harness spec line 55, plus an owner-rule test.

Branch from `origin/main` after a fetch.

Still open: autoplay for receivers (proposed: no); PO: spam limit per message or per user, and what the "noise scenario" is; a `users` name cache for group sender names offline.

## Where things are

- Proposal page (reviewed and shortened 13 Nov): https://app.notion.com/p/417c53c1d44c819685b2f17794803d71
  "Proposal: our message flow and Reaction Framing design (draft for review, 13 Nov 2026)"
- Parent hub: "Chat Board — DB & Flow (v2, Zalo PC-based)", id `417c53c1d44c81118bb3df6bfa1dda21`. Its "Message flows" and "Database design" sections are still empty.
- MVP requirements: id `407c53c1d44c81c69734ea00fc64eefe`. Milestones: 13 Nov basic chat demo (done), 19 Nov Reaction send/receive prototype.
- Zalo PC reference pages (children of the hub): Database Table Design `417c53c1d44c8179aad4d44c7ea1c37c`, Message Sequence Flows `417c53c1d44c81529982f90fb452be6a`, Design Trade-offs `417c53c1d44c81f4a608f463508638fd`, Send flow verification `417c53c1d44c8174a98ac20ad331823c`, Receive flow verification `417c53c1d44c8141a036ee247bb569ff`.
- Not read yet: time/server routing `417c53c1d44c81f1b67ac8adf8b0926e`, reliability `417c53c1d44c81539b05c7aa3188ec9d`, why history lives on device `417c53c1d44c8107875ad226276590e7`.

## What the proposal page contains

In one minute; 1. what we have today; 2. what we will deliver (19 Nov, beside/after, KR status); 3. what we learned from Zalo (keep, change, speed/reliability/time/concurrency, speed table); 4. decisions; then folded details (reaction diagrams + 13 checks, tests, DB changes, send/receive diagrams, KR rules, sources). The long first version is in `research_notes/2026-11-13-reaction-framing-proposal-full-version.md`.

## What Zalo PC does (static reading of Zalo macOS 26.11.10)

Messages, the part we follow:
- The UI reads only the local DB. Sending draws a temporary local row at once and does not wait for the server.
- Send is an HTTP POST; the confirmation arrives as a WebSocket echo. Success replaces the temp row (DELETE + INSERT).
- Dedupe key is `uidFrom_cliMsgId`, held in memory; the smaller msgId wins.
- The delivered receipt is sent before the local write.
- The read cursor lives in `localStorage` and moves on even after 3 failed writes.
- Gaps are filled from the phone, not the server. Per-member watermarks track delivered/read.
- One SQLite file per conversation, 17 logical DBs, no foreign keys.

Reactions, the weak part we learn from:
- Counts are additive, batched every 300 ms, and the 11th item in a batch is dropped.
- One retry; the cache is never reverted on failure.
- Flushed to localStorage about every 60 s and to SQLite every 5 min.
- No endpoint to fetch past reactions. A reaction whose target message never arrives is parked forever.

Limit: Zalo's server was never readable. Our server DB follows Zalo's ideas, not its tables.

## Our design

Messages:
- `client_msg_id` makes sends idempotent. The server assigns `(conv_id, seq)` per conversation.
- The client saves to a local `outbox` and sends at the same time (today's demo: save first, then send), and keeps the cursor in SQLite beside the messages. The ACK is saved in two transactions in a fixed order; safe because of dedupe.
- A delivered receipt would go out after the commit, but it is out of scope for now (the web client sends none). The server is the archive; the client catches up with SYNC after its cursor.

Reaction Framing (shared frame confirmed by Huy, 13 Nov):
- One shared frame per message, with a revision number. Owner rule and retry: see "Current state" at the top.
- Ops `FRAME_SELECT` / `FRAME_REMOVE` carry `op_id` and `base_revision` (compare-and-set).
- Server answers `ACK` (APPLIED or NOOP) or `REJECT` (`CONFLICT`, `ID_REUSE`, `FORBIDDEN`, `UNKNOWN_MESSAGE`, `UNKNOWN_FRAME`).
- Server `EVENT`s go into a per-conversation event log (`event_seq`); the client keeps an `event_cursor`. A no-op event still consumes an `event_seq`.
- Client coalesces clicks and throttles to one op per 600 ms per message. Hover is local only.
- No autoplay for receivers. Missing asset falls back to the static image.

KR1 thresholds (`frontend/tests/helpers/reaction/contract.ts`): throttle 600 ms, max 2 req/s under spam, convergence p95 1000 ms over 200 reactions, offline 50 peer changes + 5 local ops, 50 fps min in 95% of windows.

## Proposed schema changes (nothing applied)

Client SQLite (`frontend/src/db/adapters/sqlite/schema.ts`, currently `SCHEMA_VERSION = 3`):

```sql
ALTER TABLE messages   ADD COLUMN frame_id TEXT;
ALTER TABLE messages   ADD COLUMN frame_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conv_state ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
  static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
```

Revised after review (13 Nov): no `frame_ops` table. For 19 Nov pending frame clicks stay in memory, like Zalo. At the offline/reload milestone they become `outbox` rows with a `kind` (harness spec lines 99, 105); that needs a table rebuild because `outbox.body_enc` is NOT NULL.

Postgres (`backend/migrations/001_init.sql`; the maintainer applies, never me):
- New `message_frames`, PK `(conv_id, message_seq)`, with `react_id, react_key, updated_by, updated_at`.
- Allow `frame_selected` / `frame_removed` in `observation_events.kind`; extend `observation_events_dedupe` to them.
- Usage index `(actor_user, react_key)` for non-noop `frame_selected`.
- Reuse `messages.reaction_revision` as the frame revision. Leave `message_reactions` unused.

## State of the repo

- Two reaction models conflict: the server has per-user `message_reactions`; the client harness assumes one shared frame. I recommended the shared frame (matches the requirement wording and the harness; the server has no write path yet, so nothing is thrown away).
- `backend/internal/contract/proto/frame.go` has no reaction frames. `postgres/events.go` only has `nextEventSeq` and `appendCreatedEvent`. `postgres/reacts.go` only handles the catalogue.
- `frontend/src/chat/browser-runtime.ts:155` has `TODO(reactions)`.
- Harness design: `frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md`.
- No repo code was changed in this session.

## Review corrections (13 Nov, applied to the Notion page)

- Client has 5 tables today (`messages`, `conv_state`, `outbox`, `drafts`, `ids`), all pre-existing. The old diagram hid `drafts`/`ids`.
- Client `outbox` is our choice, not Zalo's: Zalo keeps a pending send as a `MSG_LOCAL` row in `Core.message`. It is needed because `messages` is keyed by server `seq`. Keep it.
- Earlier claim "Zalo loses in-flight sends on reload" was wrong. Second correction (13 Nov, later): "stays stuck as sending, no startup sweep" was also wrong. Zalo resends them 2 s after start from a `localStorage` list (`FQUQ`, key `sm_tl`, 1000 entries, 24 h), same client id, and deletes leftover "sending" rows.
- `conv_state` is small on purpose: one file lets the chat list JOIN the last message (`queries.ts:55`), unread = `last_seq - read_seq`, watermarks are server-side. The missing local `conversations` table is now proposed (below).
- Server has 20 tables, all pre-existing (Huy's ZL-M2..M9 commits). Auth = `users`, `devices`, `auth_sessions` (line 289). Server `outbox` is keyed `(conv_id, event_seq)` with a lease, not `(conv_id, seq)`; it is a non-negotiable invariant, keep it. Out of scope: `partition_epoch`, media*, e2e_*, `audit_log`.

- Offline chat list: DECIDED yes (Huy, 13 Nov). New client `conversations` table caches what `chatConversationTitles` (account service `/conversations`, authsvc.go:64) returns: kind, title, peer, memberCount. Today that call fails offline (`E_CHAT_UNAVAILABLE`) and INBOX carries no titles. Not yet decided: 19 Nov or next milestone; a `users` name cache for group sender names offline.

## Page shortened (13 Nov, later)

Huy found the page too long and redundant. The Notion page is now: in one minute, 1. what we have today, 2. what we will deliver (19 Nov + later + KR status), 3. what we learned from Zalo, 4. decisions needed, then folded details (reaction diagram + 13 checks, tests, DB changes, send/receive diagrams, KR rules, sources). Removed from Notion: ER diagrams, table-by-table tables, the "changes after review" table, file:line evidence. All of that is kept in `research_notes/2026-11-13-reaction-framing-proposal-full-version.md`. The checks were renumbered 1-13 (the old "local save of the op" check was dropped because clicks are in memory for 19 Nov).

## Speed axis added (13 Nov, later, Notion page only)

Huy: speed is the metric he most wants to learn from Zalo. Section 3 of the page now has a Speed row and a "Speed: what makes Zalo feel fast, and what we copy" table. Three gaps in our demo: save-then-send, one send at a time per chat, chat names need the network. Sources: `zalo-send-verification.md`, `zalo-receive-verification.md` (100 ms pump that merges batches, INSERT not awaited), `zalo-local-history-tradeoffs.md`. Nothing is timed yet on either side; four measurements are proposed on the page.

## Decisions by Huy (13 Nov, later, Notion page updated, no code changed)

- Shared frame: yes.
- Who may replace or remove: only the member who set the frame (his words: "their own create the frame"). My reading: an empty frame is open to any active member; after the owner removes it, it is open again. Owner = `message_frames.updated_by`. Not yet confirmed back by Huy.
- After a `CONFLICT`: retry (once, on the new revision, with a new `op_id` because the content changed). With the owner rule it can only replace your own frame or fill an empty one; otherwise the server answers `FORBIDDEN`.
- Revision: a counter that starts at 0 (no frame) and goes 1, 2, 3 on every select or remove ("for easy to control"). My reading: "no frame" is a real state.
- Parallel send and offline chat list: start today (13 Nov).
- Harness impact, not yet done: `tests/helpers/reaction/spec-core.ts:110` only checks membership (any member may change); `reference-client.ts:306-318` and harness spec line 55 roll back on CONFLICT ("a conflict never silently rebases the queued intent"). Both must change to the owner rule and the retry.

## Open

Still open:
- Autoplay for receivers (proposed: no).
- PO: spam limit per message or per user; what the "noise scenario" is.

Settled since: the ACK is two transactions, and the web client sends no `DELIVERED` (see "Send flow revised").

My interpretation, unconfirmed: "reaction check" = the ordered checks a click passes through (client, server, receiver).

Offered, not started: fill the hub's two empty sections; turn this note into a full repo copy of the page after review.

## Send flow revised (13 Nov, later, Notion page updated)

Huy's point: copy Zalo's parallel send for speed. Decided: page updated (Notion only, no code yet).
- Demo today: one send in flight per conv (`engine.ts:24-26`, `pump()`), and the outbox save is awaited before SEND (`queueSend`, :348-359).
- Proposal now: draw + outbox save + SEND at the same time; many in flight per conv; order kept by `dev_seq` + `inc` on SEND. The server already checks it (`postgres/messages.go:79-131`, `out_of_order` with `Expect`). The web client sends neither field yet; Go sim/load clients do.
- Checked: the ACK is saved in 2 transactions (appendPage, then saveState), not 1. Safe because of dedupe. The web client sends no DELIVERED at all.
- Receipts explained to Huy (delivered = reached device, seen = opened). Delivered left out of scope for now.
- Open: when to build the parallel send (proposed before/beside 19 Nov); keep `inc` in the `ids` table.

## Reliability / time / concurrency section added (13 Nov, Notion page updated)

Huy marked this as important. New section after Part 4 on the proposal page.
- Reliability: better than Zalo (failed save keeps cursor + refetch, `persistence.ts:99-103`; DB dedupe; SYNC from server; outbox resent on start). Gap: web client sends no DELIVERED.
- Time: order by `seq` (`queries.ts:115`), label only from ts in viewer timezone (`MessageRow.tsx:44`). Clock offset from every server ts in ms, no round-trip correction (`client-id.ts`), low priority.
- Concurrency: send is 1 in flight per conv (fix = dev_seq, Part 3). Incoming saves share ONE write queue for all convs (`persistence.ts:56,66`), like Zalo. The page previously said "per conversation"; corrected.
- Open: measure write-queue delay under load and send-to-ACK p50/p95 before/after.

## Reaction diagram split (13 Nov, later, Notion page only)

Huy found the single reaction sequence diagram hard to read and asked why it differs from send message. It is now two small diagrams: 1. normal click (same shape as send: pending, `op_id`, ACK, EVENT), 2. conflict (`base_revision` → CONFLICT → retry → ACK or FORBIDDEN). Hover, the Postgres column, `event_seq`/`event_cursor` and the reconnect note moved to a short list under the diagrams, which also says what differs from send for 19 Nov (no outbox, no `dev_seq`).

## KR check added (13 Nov, Notion page only, no code)

New "KR check" section before "What has to be built for 19 Nov".
- KR3 sync + KR4 O2O covered; KR2 spam covered per message only; KR1 animation not covered; KR5 DAL partly covered.
- Added rules: A1-A3 (decode off the UI thread ahead of time, play only visible reactions with a cap, no layout work per frame), S1 (per-user 2 req/s, only if the KR means per user), C1-C2 (catch-up keeps the latest frame per message + one transaction per page; batch live events, update the screen once per frame), D1 (no DB from UI code; `cache-db.ts` must not gain reaction data).
- Part 1 now says the schema changes also apply to the IndexedDB adapter.
- Open for the PO: spam per message or per user; definition of "noise scenario".

## Local save failure and broken database added (13 Nov, later, Notion pages + full-version note, no code)

Huy noticed the send diagram had no retry branch like Zalo's for a corrupt local DB.
- Zalo's retry is not in its send flow: it is in receive (3 tries, 1 s apart, then the batch is dropped and the cursor moves) and in gap fill (`db_corruption` missing range, refilled from the phone).
- Proposal page now has: an "Outbox save failed" branch in the send diagram; the receive "Local save failed" branch drawn as hole + SYNC; a new section "When the local database is broken" with a diagram and a Zalo comparison. Details page has one new row in each of the two tables.
- Already built on PC (I first said "nothing", that was wrong): open failure → state `db_failed` → Try again / Reset chat data (`chat-session.ts:180-192`). Reset sets the old files aside (`key-store.ts` `setAside`) and syncs again from the server. Unsent messages and drafts are lost.
- Gaps, proposed not decided: corruption while running is not detected (only failed saves); web/IndexedDB not checked.
- Not verified: how much history comes back after a reset; whether a partly damaged file fails at open.
- Later the same day: both "not verified" points settled and written on the page. A partly damaged file opens and fails later with SQLite errcode 11 (probe). A reset brings back full history, page by page (`engine.ts:56-63`, `:244-247`). The running-corruption fix is now a drawn proposal (close DB, stop chat, same reset screen), not planned for 19 Nov. Huy wants this as Notion work only: I started a code branch and he stopped it; nothing was kept.

## Send failure cases checked against the Zalo build (13 Nov, later; repo copy and Notion updated)

Huy asked how the send flow handles three cases (local DB dies, network dies, both die), checked against the real Zalo build, and wanted step 15 of the send diagram ("Keep the message in memory") to show the mechanism as a check list, like step 5. He also wants the reaction flow placed below the message send flow on the proposal page.
- Done in `2026-11-13-reaction-framing-proposal-full-version.md`, Part 3: the send diagram now has Case 1/2/3 branches with check-list notes, a three-column table (Zalo / demo today / proposal), and evidence. The "No ACK in time" branch was removed: our client has no per-message ACK timer; a dead socket (closed, or silent 25 s) triggers reconnect, catch-up, then resend.
- Zalo correction: a startup resend exists (see "Review corrections"). `zalo-send-verification.md` and `zalo-reliability.md` are corrected in the repo; their Notion pages are not yet.
- Published to Notion the same day (via plugin:engineering:notion after OAuth): the proposal page has the new send diagram, the three-case table and evidence toggle; the reaction flow now sits at the end of section 2, after send, receive and broken-database; the Zalo send-flow and reliability pages carry the startup-resend correction. The new Mermaid was not rendered by me; Huy to confirm it draws.
- Proposed, not decided: in case 3 the bubble says "not saved on this device".

## Build / schedule / memory-row steps added to the send diagram (13 Nov, later; repo copy and Notion updated)

Huy noticed the send diagram skipped Zalo's steps 2 to 4 (STAGE_3 build row, schedule `C(msg)` as a microtask, STAGE_4 show temp row from `cacheMessageLocalSend`).
- Added three engine self-steps before the "at the same time" block, plus a small Zalo / ours / status table under the diagram, in the full-version note (Part 3) and on the proposal page.
- Ours: `client_msg_id` exists (`message-submission.ts`); `dev_seq`/`inc` are the parallel-send work; the memory row is the `outbox` map + `unsaved` set in `engine.ts`; "send does not wait for the save" is not built (`queueSend` awaits the save, then `pump()`).
- Not re-verified: the microtask itself. It is only on the Zalo sequence-flows page; `zalo-send-verification.md` confirms only that save and send do not wait for each other.
- The new Mermaid was not rendered by me; Huy to confirm it draws.

## Send diagram split into five small ones (13 Nov, later; Notion page only)

Huy found the single send diagram too long. On the proposal page it is now five small diagrams: 1. normal send, 2. second send arrives first (`out_of_order`), 3. case 1 local database dies, 4. case 2 network dies, 5. case 3 both die. The server check list and the ping/redial numbers moved to one line of text under diagrams 1 and 4. Dropped from the drawing: HELLO_OK, "clear waiting-for-ACK marks and retry timers". The one long diagram is kept in the full-version note (Part 3). Not rendered by me; Huy to confirm the five draw.

## Zalo: SQLite file already broken at startup (13 Nov, later; repo note + Notion)

Huy asked how Zalo handles a SQLite file that is dead before the app starts.
- Write-up: `research_notes/zalo-db-broken-at-startup.md`, Notion child of the hub: https://app.notion.com/p/417c53c1d44c8139bcadcffc94281535
- Main points: no startup check (likely); only `SQLITE_CORRUPT` / `SQLITE_NOTADB` count; the file is deleted, never repaired; partial impact (a chat's message file) is silent with one retry; full impact (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState) deletes all full-impact DBs and forces a restart; SQLite backup/restore code is compiled off.
- Proposal page changed: pointer line added under "When the local database is broken"; the two Zalo cells in its comparison table ("How much breaks", "Repair starts") corrected. The repo snapshot `2026-11-13-reaction-framing-proposal-full-version.md` still has the old cells.
- Corrected in the repo on 14 Nov 2026: `zalo-pc-db-guide.md`, `zalo-reliability.md`, `zalo-local-history-tradeoffs.md`, the Database Table Design copy and the full-version note's two cells. The matching Notion pages (Database Table Design, reliability, why-history-lives-on-device) were updated the same day too.
- Open: reopen-limit trigger, what `restartByZAM` deletes, SQLite process crash, wrong key treated as corruption.

## Zalo decisions and trade-offs page (14 Nov 2026; Notion + repo)

Huy asked for Zalo PC's current decisions and trade-offs as its own page, not added to the proposal.
- Notion: new child of the v2 hub, "Zalo PC vs our proposal: decisions and trade-offs for the MVP (checked 14 Nov 2026)", https://app.notion.com/p/418c53c1d44c817d910cd000c5b10d92. Scoped to the MVP requirements: tables for messaging (order, send status), history/reconnect, Reaction Framing, plus a speed table. Each row: Zalo decision / gain / cost / our proposal (copy, avoid or different, and whether the demo has it). Out-of-MVP items (17 DBs, E2EE, media, large groups) listed only.
- Repo copy: `zalo-pc-decisions-tradeoffs.md`.
- A first version was briefly added as section 4 of the proposal page and the full-version note; both were removed at Huy's request.
- Re-checked against installed Zalo 26.11.10: all numbers match. Precision: the reaction drop is the 11th tap to the same chat within 300 ms (`batch_size:10`); the one reaction retry is only for 112, timeout or no network.
- Details page correction kept: the "Pending send" row no longer says Zalo's send "stays stuck as sending"; it describes the startup resend (`sm_tl`, 2 s, 1000 entries, 24 h).
