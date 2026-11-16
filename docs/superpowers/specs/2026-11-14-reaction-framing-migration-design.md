# Migrate the chat app to the message-flow and Reaction Framing proposal

Date: 2026-11-14 · Status: draft for review (nothing implemented) · Scope: client and server

Source design: Notion "Proposal: our message flow and Reaction Framing design (draft for review, 13 Nov 2026)"
(`417c53c1d44c819685b2f17794803d71`) and its details page (`417c53c1d44c81fabcb6faf5e229c880`).
Working notes: `research_notes/2026-11-13-reaction-framing-proposal-handoff.md`.

## 1. Intent

Move the app on `main` to the 13 Nov proposal, all of it: Reaction Framing end to end, parallel send,
the offline chat list, and the reaction harness rules. The 19 Nov milestone is the Reaction send/receive
prototype. The user judges chat design on two metrics, fast and reliable, so every part says what it does
for speed, reliability, time/order and concurrency.

## 2. Goals, non-goals, anti-goals

Goals
- A member clicks a frame on a message; everyone in the chat sees it; two members clicking at once end on the
  same frame. Works after a reconnect, including frame changes on old messages.
- Several sends in flight per conversation, order kept by `dev_seq`.
- The chat list shows names and titles with no network.
- The harness encodes the decided rules (owner rule, retry on conflict) and runs against the real client.

Non-goals (this migration)
- Pending frame clicks surviving a reload (stay in memory for now; outbox `kind` comes later).
- Delivered receipts from the web client.
- Per-user reactions (`message_reactions` stays unused).
- Animation performance work for KR1 (A1-A3 rules) beyond "no autoplay, static fallback".
- Detecting corruption while the app runs.

Anti-goals (a failure even if it works)
- Any DDL run by Claude against a real database, or any Postgres/Redis change outside this migration.
- Reusing the archived client-first design (`cf/*` branches): per-user reactions, `messages` keyed by `local_id`.
- A frame click that rolls back silently, or two clients that end on different frames.
- Parallel send that can reorder a user's own messages.

## 3. Constraints

- Postgres and Redis: for this migration only, the user allowed Claude (14 Nov) to write the migration and the
  Postgres/Redis adapter code in the PRs. Claude runs no DDL against any real database; `go test` against the
  `internal/testenv` containers is fine. The user reviews and applies.
- Wire contract: `proto.Type` values are append-only (`backend/internal/contract/proto/frame.go:23`).
- The client has two storage adapters that must change together: SQLite
  (`frontend/src/db/adapters/sqlite/schema.ts`, `SCHEMA_VERSION = 3`) and IndexedDB
  (`frontend/src/chat/adapters/storage/indexeddb-schema.ts`, `CHAT_DB_VERSION = 1`).
- Branch from `origin/main` after a fetch. One stacked draft PR per step (CLAUDE.md).
- Clean build before e2e (`rm -rf .vite out .run`); `reaction/*` e2e failures are the current baseline.

## 4. Approaches considered

| | Approach | Trade-off | Picked |
|---|---|---|---|
| A | Fresh from `origin/main`, one stack of small PRs in dependency order; `cf/*` left unmerged | Re-does some work (IndexedDB mirror, v3→v4 upgrade tests), but every change matches the decided design and each PR is reviewable | **Yes** (user, 14 Nov) |
| B | Build on `cf/*` (its v4 schema, `client_outbox`, event envelope) and bend it to the shared frame | Reuses tests, but brings a `messages` rebuild and a per-user reaction model the proposal rejected, then undoes it; too risky before 19 Nov | No |
| C | Layer by layer: all DB first, then server, then client | Nothing demoable until the end | Dropped |

Note: `cf/c2-sqlite-v4` already uses `SCHEMA_VERSION = 4` for its own design. Approach A takes v4 for this
design; `cf/*` must not be merged afterwards without a rewrite.

## 5. Decisions already made (13 Nov, by the user)

- One shared frame per message, with a revision counter: 0 = no frame, +1 on every select or remove.
- Owner rule: only the member who set the frame may replace or remove it. An empty frame is open to any active
  member; after the owner removes it, it is open again. Owner = `message_frames.updated_by`.
- On `CONFLICT` the client retries once on the new revision with a new `op_id`. It wins only on its own frame or
  an empty one; otherwise the server answers `FORBIDDEN` and the client shows the owner's frame.
- Hover plays on the local device only. Receivers see a static image (no autoplay; proposed, not confirmed).
- Pending clicks are in memory for 19 Nov. Fast taps are merged; at most one request per 600 ms per message.
- Parallel send and the offline chat list are in scope.

## 6. The stack

Each step is one draft PR based on the previous one. Steps 3 and 4 are not needed for the 19 Nov demo and may
land after it; the rest are.

| # | Branch | What | Side |
|---|---|---|---|
| 1 | `test/reaction-harness-owner-rule` | Harness rules | client tests |
| 2 | `feat/client-schema-v4` | Client schema v4 (SQLite + IndexedDB) | client |
| 3 | `feat/parallel-send` | Parallel send | client |
| 4 | `feat/offline-chat-list` | Offline chat list | client |
| 5 | `feat/reaction-wire-domain` | Wire types, reaction domain, application service, port | server |
| 6 | `feat/reaction-postgres` | Migration, Postgres frame store, outbox lookup, Redis fan-out of `Event` | server |
| 7 | `feat/reaction-engine` | Client reaction engine and event sync | client |
| 8 | `feat/reaction-picker-ui` | Frame picker and states | client |

If the chat UI v2 branches (`refactor/shared-thread`, `refactor/chat-css-split`) merge first, step 8 is
rebased on them.

### Step 1. Harness rules

- `frontend/tests/helpers/reaction/spec-core.ts` `decide()` (around :110): after the membership check, refuse
  with `FORBIDDEN` (with `current`) when the message has a frame whose owner is not the actor.
- `reference-client.ts` `onReply`/`settle` (:300-320): on `CONFLICT`, retry the head once with a new `op_id` and
  `base_revision = current.frame_revision`; no dependent is failed. A second `CONFLICT` or a `FORBIDDEN` shows the
  server state and marks the click failed.
- Update the harness spec (`frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md`, the
  "conflict never silently rebases" rule) to the new rule.
- New tests: owner may replace; non-owner gets `FORBIDDEN`; owner removes, then anyone may set; conflict then
  retry wins on an empty frame.

### Step 2. Client schema v4

Same change in both adapters, with an upgrade from v3 (SQLite) / v1 (IndexedDB) that keeps existing data.

```sql
ALTER TABLE messages   ADD COLUMN frame_id  TEXT;
ALTER TABLE messages   ADD COLUMN frame_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conv_state ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
  static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
```

IndexedDB: `CHAT_DB_VERSION = 2`, new stores `conversations` (key `convId`) and `reacts` (key `reactId`); frame
fields live on the message record, `eventCursor` on the `convs` record. Titles and names are encrypted like other
bodies (`db/adapters/crypto`). Storage ports gain: set/read frame on a message, read/advance `event_cursor`,
upsert/read conversations, upsert/read reacts.

### Step 3. Parallel send

Client only; the server check already exists (`postgres/messages.go:79-131`, `OutOfOrderError{Expect}`).

- `inc` (incarnation) is kept in the `ids` table; a new one is drawn when the outbox is empty at start.
- `dev_seq` per `(conv, inc)` is assigned when the row is built and sent on SEND with `inc`.
- `engine.ts`: replace `inFlight: Map<conv, id>` (:26) and the one-per-conv guard in `pump()` (:74-75) with a
  per-conv list of in-flight ids. All outbox rows of a conv go out in `position` order without waiting.
- `queueSend` (:339-359): draw the bubble and start the SEND at once; the outbox save runs beside it. A failed
  save keeps the row in memory (case 1 on the page).
- On `ERROR out_of_order (Expect = n)`: stop sending that conv, resend every in-flight row from `dev_seq = n`
  in order with the same ids. Duplicates are answered with the original ACK by the server's dedupe.
- Order: the server stores by `dev_seq`, so A, B, C stay in that order even if B arrives first.
- Measure send→ACK p50/p95 before and after with the existing `stage` hooks; put the numbers in the PR.

### Step 4. Offline chat list

- Fill `conversations` from `chatConversationTitles` (account service `/conversations`) on every successful
  call; on failure (`E_CHAT_UNAVAILABLE`) read from the table instead of showing an error.
- The chat list query is `conversations JOIN conv_state` plus the last message (extends the query at
  `sqlite/queries.ts:55`), and the same in IndexedDB.
- Group sender names offline (a `users` cache) are out of scope.

### Step 5. Server: wire, domain, application

Wire (`backend/internal/contract/proto`): append frame types, never renumber.

| Type | Direction | Payload (JSON, field names as `frontend/tests/helpers/reaction/contract.ts`) |
|---|---|---|
| `FrameSelect` | C→S | `op_id, conversation_id, message_seq, frame_asset_id, base_revision` |
| `FrameRemove` | C→S | `op_id, conversation_id, message_seq, base_revision` |
| `FrameAck` | S→C | `op_id, outcome (APPLIED/NOOP), conversation_id, message_seq, event_seq, frame_asset_id, frame_revision` |
| `FrameReject` | S→C | `op_id, code, current {frame_asset_id, frame_revision}` |
| `Event` | S→C | `conversation_id, event_seq, kind, message_seq, actor_user_id, actor_device_id, op_id, frame_asset_id, frame_revision, is_noop` |
| `EventSync` / `EventSyncResult` | C→S / S→C | `conversation_id, after_event_seq` / a page of `Event`s in `event_seq` order, plus `has_more` |

Matching the harness field names lets `ws-bridge.ts` drive the real server.

Event numbering (Claude's call, after the builder check): every message already takes an `event_seq` from the
same per-conversation counter as frame events (`postgres/messages.go:206`), but `Message.EventSeq` is hidden from
clients (`proto/messages.go:134`, `json:"-"`). Expose it as an additive `event_seq` field on `Deliver`/`SyncResult`
messages and the `Ack`. The client advances `event_cursor` for every `event_seq` it applies, message or frame, so a
normal message never looks like a gap. `EventSyncResult` returns frame events plus bare `message_created` markers
(no body) so the cursor can pass them. Protocol version bumps from 3 to 4; frame types are only sent on v4 sockets.

E2EE (Claude's call): frames are allowed in sealed conversations. `frame_asset_id` is a catalogue id, not message
content, and the server must know it to enforce the owner rule.

Domain (`backend/internal/domain/reaction`, next to `manifest.go`): a pure `Decide(state, op, actor)` that runs
server checks 3-8 from the page in order (dedupe/`ID_REUSE`, membership + owner/`FORBIDDEN`, message exists and
not recalled/`UNKNOWN_MESSAGE`, published frame/`UNKNOWN_FRAME`, `base_revision`/`CONFLICT`, same frame/no-op)
and returns the outcome and the new revision. Unit-tested without a database.

Application (`backend/internal/core/application/reaction`): `ApplyFrameOp` loads state, calls `Decide`, and
saves through a port in one transaction. Port, defined here and implemented in step 6:

```go
type FrameStore interface {
    // InTx locks the message row, returns its frame state and any prior result for (user, device, op_id),
    // then runs fn; fn's writes (frame, revision, event, outbox) commit together.
    InTx(ctx context.Context, conv, seq int64, actor Actor, opID string, fn func(FrameState) (FrameWrite, error)) (Result, error)
    EventsAfter(ctx context.Context, conv, afterEventSeq int64, limit int) ([]Event, bool, error)
}
```

An in-memory fake implements it for tests. The connection server session (`internal/cs`) routes the new types
to the core and sends the reply. Fan-out of `Event` reuses the existing event outbox (`(conv_id, event_seq)` with
lease), so frame events reach other members the same way `message_created` does. History (`SyncResult`)
messages carry `frame_asset_id` and `frame_revision`.

### Step 6. Server: Postgres and Redis

Claude appends a guarded "Reaction Framing (RF-1)" section to `backend/migrations/001_init.sql` (the repo keeps
one idempotent schema file, `backend/CLAUDE.md`), writes the adapter and the fan-out change in this PR (allowed
by the user, 14 Nov). Until it merges, steps 7-8 can run against the in-memory `FrameStore` on the real server.
The Redis fan-out gains an `Event` branch so frame events reach other members' sockets.

- `message_frames (conv_id, message_seq) PK, react_id, react_key, updated_by, updated_at`.
- `observation_events.kind` also allows `frame_selected`, `frame_removed`; `observation_events_dedupe` extended to them.
- Usage index `(actor_user, react_key)` on non-noop `frame_selected`.
- `messages.reaction_revision` is the frame revision.
- Purely additive: `message_reactions`, the `reaction_added/removed/cleared` kinds and their CHECKs stay as they
  are (Claude's call; the proposal keeps them for a possible per-user model).
- Fan-out: the outbox sweeper today joins outbox rows to `messages` and calls back with a `chat.Message`
  (`postgres/outbox.go:57-77`). It must look up the `observation_events` row by `(conv_id, event_seq)` and hand
  frame events to the fan-out as an `Event`, not as the message.
- Adapter: `FrameStore` on `Pool`, `SELECT ... FOR UPDATE` on the message row, event via `nextEventSeq`
  (`postgres/events.go:16`), outbox row, `pg_notify` like `Append`. A no-op event still takes an `event_seq`.

### Step 7. Client reaction engine

A new module beside `engine.ts` (`frontend/src/chat/application/frames.ts`), wired at the `TODO(reactions)` in
`browser-runtime.ts:155` and in the desktop runtime.

- Pending clicks: `Map<(conv, seq), latest intent>` in memory. Client checks 1-2: a new tap replaces the unsent
  one; one request in flight per message and at most one per 600 ms.
- Replies: `APPLIED`/`NOOP` → save frame + revision, confirmed. `CONFLICT` → retry once (step 1 rule).
  `FORBIDDEN`/`UNKNOWN_*` → show server state, mark failed. Lost reply → resend with the same `op_id`.
- Events: receiver checks 9-13. Apply only if revision is newer; only the next `event_seq` after `event_cursor`,
  else `EventSync`; unknown message → move the cursor, the frame comes with the history page; missing asset →
  static image; failed save → cursor stays, event is fetched again. Catch-up keeps the latest frame per message
  and writes one transaction per page.
- After every reconnect: message SYNC, then `EventSync` per conv from `event_cursor`.
- `reacts` is refreshed from the existing catalogue call.
- The harness `ReactionHarnessClient` contract is implemented by this module so the KR1 suite runs against it.

### Step 8. Picker UI

Frame picker on a message, hover plays locally, pending / confirmed / failed states, the owner's frame shown
read-only to others, static image when the animation file is missing. UI code reads through the chat runtime,
never the DB (rule D1).

## 7. Speed, reliability, time, concurrency (compared with Zalo PC)

| Axis | This migration | Zalo PC |
|---|---|---|
| Speed | Send no longer waits on the disk or on the previous ACK; a frame click shows at once | Same tricks (parallel send, temp row first) |
| Reliability | Failed save keeps the cursor and refetches; frame state is server-authoritative with revisions; catch-up by `event_cursor` | Drops a batch after 3 tries; reaction counts drift; no fetch for past reactions |
| Time / order | Messages ordered by server `seq`, own sends by `dev_seq`; frames by revision | Smaller msgId wins; reactions batched every 300 ms |
| Concurrency | Compare-and-set on one row lock per message; conflict retry once | Additive counts, last write wins locally |

## 8. Testing

- Step 1: harness unit tests (Vitest sim) for the new rules.
- Step 2: SQLite and IndexedDB upgrade tests from a real v3 / v1 profile, round-trip tests for the new ports.
- Step 3: engine unit tests for out-of-order resend; e2e: three fast sends arrive in order; send→ACK timing.
- Step 4: e2e: chat list renders with the account service down.
- Step 5: `Decide` table tests for every check; application tests on the fake store; proto compatibility test.
- Step 6: adapter tests against Postgres (run by the maintainer); concurrent select test (two clients, one winner).
- Step 7-8: KR1 harness suite against the real client and server; e2e for click, conflict, reconnect catch-up.

## 9. Left to the builder

- Exact Go and TS names, file splits inside each layer, `EventSync` page size.
- How `inc` is drawn (random 32-bit or counter) as long as it is new when the outbox is empty.
- Whether `FrameAck` reuses the existing `Ack` type with a kind field or is its own type (own type preferred).

## 10. Open (not blocking the build)

- Receiver autoplay: proposed no.
- PO: spam limit per message or per user; what the "noise scenario" is.
- Owner-rule reading ("empty frame open to anyone, owner removal reopens it") not yet confirmed back.
- Claude's call, not yet confirmed: when the owner leaves the chat, the frame opens to any member (as after a
  removal); when the message is recalled, its frame is cleared with it. `Decide` checks the owner's
  `conv_members.left_at`; `blankRecalled` clears `message_frames`. Both get tests in step 5.
