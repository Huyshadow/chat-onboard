# Current DB (client and server) vs the Reaction Framing proposal (checked 15 Nov 2026)

> **Scope.** The table design as it stands after the Reaction Framing migration (stacked branches in worktree `.claude/worktrees/reaction-spec`, top branch `feat/offline-chat-list`), read from the schema code, compared with the DB design in the 13 Nov proposal (Notion `417c53c1d44c819685b2f17794803d71`, repo copy `2026-11-13-reaction-framing-proposal-handoff.md`). Static reading of the schema files plus the real-server e2e run. Left out: tables the proposal never touched (server media, E2EE, audit, auth sessions, partition epochs; client drafts).

## The short version

- **Server: built exactly as proposed.** One new table, `message_frames` (one row per framed message, owner in `updated_by`), two new event kinds in `observation_events`, frame op ids in the same dedupe index, and a usage index. Purely additive: per-user `message_reactions` is still there, unused.
- **Client: the v4 schema is exactly the proposal** in both stores: `frame_id`/`frame_rev` on messages, `event_cursor` on `conv_state`, new `conversations` and `reacts` tables (SQLite v4, IndexedDB v2).
- **Three places where the code differs from the proposal, on purpose.** The migration lives in `001_init.sql`, not a new `002` file (repo rule). `inc` is drawn per conversation per session instead of being kept in the `ids` table. A message still waits for its own outbox save before it is sent.
- **Two tables exist but are not filled yet.** Client `reacts` (the server has no catalogue call; the web picker uses the six seeded reacts). Desktop SQLite `conversations` and frames (the desktop app's store is behind DAL channels that do not expose them; the web app fills both).
- **The wire now carries what the tables hold.** Messages and ACKs carry `event_seq`; history pages carry each message's frame, so a device that missed events still shows the right frame.

## How it fits together, in plain words

You click a frame on a message. The server locks that message's row, checks the rules (are you a member, is someone else the owner, is your `base_revision` current), then in one transaction writes the frame into `message_frames`, bumps `messages.reaction_revision`, appends a row to `observation_events` (the per-conversation log of everything that happened to messages), and adds an `outbox` row keyed by that event. After the commit the event is pushed to every member's device. If the push fails, the outbox sweeper delivers it later.

Each device keeps `conv_state.event_cursor`, the last log entry it applied. It applies entries strictly in order, message or frame. After a reconnect it asks for everything after its cursor. The frame it shows lives on the message row itself (`frame_id`, `frame_rev`), and a higher revision always wins.

## Server (Postgres)

| Table | Status vs proposal | Key | What it holds |
|---|---|---|---|
| `messages` | unchanged; `reaction_revision` is now the frame revision | `(conv_id, seq)` | the conversation log; also `dev_seq`, `inc` for ordered parallel send |
| `message_frames` | **new, as proposed** | `(conv_id, message_seq)` | `react_id`, `react_key`, `updated_by` (= owner), `updated_at`; no row = no frame |
| `observation_events` | **extended, as proposed** | `(conv_id, event_seq)` | kinds now include `frame_selected`, `frame_removed`; one CHECK each (select names a react, remove names none) |
| `observation_events_dedupe` (index) | **extended** | `(actor_user, actor_device, client_event_id)` | frame op ids join reaction ops: a resent op can never become a second event |
| `observation_events_frame_usage` (index) | **new** | `(actor_user, react_key)` | "which frames does this user pick most", for picker order |
| `conv_event_counter` | unchanged | `conv_id` | next `event_seq`; one row lock per conversation, no gaps |
| `outbox` | unchanged | `(conv_id, event_seq)`, leased | a frame event is delivered as an event, never as the message |
| `reacts` | unchanged | `react_id` | the catalogue; six seeded (like, heart, haha, wow, sad, angry) |
| `message_reactions` | unchanged, **unused** | `(conv_id, message_seq, user_id, react_key)` | kept for a possible per-user model |
| `conversations`, `conv_members`, `users`, `devices` | unchanged | | membership (`left_at` is how "owner left" is detected) |

```mermaid
erDiagram
  conversations ||--o{ conv_members : has
  conversations ||--|| conv_event_counter : numbers
  conversations ||--o{ messages : holds
  messages ||--o| message_frames : "framed by"
  reacts ||--o{ message_frames : "is the frame"
  messages ||--o{ observation_events : "logged in"
  observation_events ||--o| outbox : "delivered via"
  devices ||--o{ observation_events : "actor"
  users ||--o{ message_frames : "owner (updated_by)"
```

## Client

| Store | SQLite (desktop) v4 | IndexedDB (web) v2 | Status vs proposal |
|---|---|---|---|
| messages | + `frame_id`, `frame_rev` | frame fields on the record | **as proposed**; web fills them, desktop not yet |
| conv_state / convs | + `event_cursor` | `eventCursor` | **as proposed**; web fills it, desktop not yet |
| conversations | **new**: `kind`, `title_enc`, `peer_user`, `peer_name_enc`, `member_count`, `updated_at` | **new** store | **as proposed**; web fills it from the account service, desktop not yet |
| reacts | **new**: `react_key`, `renderer`, `static_path`, `animation_path`, `sha256` | **new** store | as proposed; **not filled** (no server catalogue call yet) |
| outbox | unchanged | unchanged | pending frame clicks stay in memory for 19 Nov, as decided |
| ids | unchanged | `meta` | proposal: keep `inc` here; **code: not used for `inc`** (see below) |

```mermaid
erDiagram
  conv_state ||--o{ messages : "cursor over"
  conversations ||--|| conv_state : "names"
  messages }o--o| reacts : "frame_id"
  outbox }o--|| conv_state : "queued in"
```

## Where the code differs from the proposal

### Migration file: Different (on purpose)
**What we thought:** a new `backend/migrations/002_message_frames.sql`.
**What the code does:** a guarded "Reaction Framing (RF-1)" section appended to `001_init.sql`; rerunning it changes nothing.
**Why it matters:** `backend/CLAUDE.md` forbids a second migration system. Side effect: a shared test database migrated by this branch can no longer be reset by older branches (`TRUNCATE messages` is blocked by the new foreign key).
**Evidence ▸** `backend/migrations/001_init.sql`, section "Reaction Framing (RF-1)"; tests `frames_migrate_test.go`.

### Where `inc` lives: Different
**What we thought:** keep `inc` in the client `ids` table, draw a new one when the outbox is empty.
**What the code does:** the engine draws a new `inc` per conversation each session (and again after a final send failure), kept in memory only.
**Why it matters:** safe because the server deduplicates by `client_msg_id` before it checks `dev_seq`, so a resent message keeps its first ACK under any `inc`. No schema change was needed. Cost: none measured.
**Evidence ▸** `frontend/src/chat/application/engine.ts` `newInc`, `pump`; tests "parallel send" in `chat-engine.test.ts`.

### Send before the outbox save: Not done (on purpose)
**What we thought:** start SEND without waiting for the outbox save (Zalo's trick).
**What the code does:** a message still waits for its own save; only the wait for earlier ACKs is gone (8 in flight per conversation).
**Why it matters:** `docs/architecture.md` promises that a crash never sends an id the device then forgets, and 12 tests pin it. Measured on loopback: a 30-message burst took 99 ms instead of 133 ms with the window alone. **Needs your decision** if you want the disk wait gone too.
**Evidence ▸** `engine.ts` `pump` (`unsaved` check); `.run/reaction-e2e/parallel-send.json`.

## What we would do differently (opinion)

- Add a catalogue call (`GET /reacts` or a frame in HELLO_OK) so the client `reacts` table is filled and new reacts need no app update.
- Expose `conversations`, frames and `event_cursor` over the desktop DAL channels, so the desktop app gets the offline list and durable frames like the web app.
- When pending clicks must survive a reload, add `kind` to `outbox` as the proposal planned (needs a table rebuild: `body_enc` is NOT NULL).

## Still unknown

- Speed on a real network: all numbers are loopback (round trip ~4 ms). An e2e run with injected latency would settle it.
- Whether "owner left → frame open to anyone" and "recall clears the frame" match what the PO wants (built and tested, not confirmed).

## Corrections to earlier pages

- Proposal "DB changes" (Notion and handoff note): the server migration is in `001_init.sql`, not a `002` file; `inc` is not stored in `ids`.
- Migration spec step 6 and plan step 6a: already corrected in the repo (commit `6222e3b`).

## Evidence

- Server schema: `backend/migrations/001_init.sql` (RF-1 section at the end); store `backend/internal/core/adapters/postgres/frames.go`.
- Client schema: `frontend/src/db/adapters/sqlite/schema.ts` (`V4_DDL`), `frontend/src/chat/adapters/storage/indexeddb-schema.ts` (`CHAT_DB_VERSION = 2`).
- Behaviour: `frontend/scripts/reaction-e2e.sh` against a real core + CS; report `.run/reaction-e2e/report.json` (15 Nov: 6/6 pass).
