# Reaction Framing migration: implementation plan

Spec: `docs/superpowers/specs/2026-11-14-reaction-framing-migration-design.md` (approved 14 Nov 2026).
Steps 3-4 are lower priority ("we will not focus but can go for this"): build them after 5-8 if time is short.

## Status (15 Nov 2026)

All eight steps are built on stacked local branches (not pushed): client-schema-v4 → server-schema-frames →
reaction-harness-owner-rule → reaction-wire-domain → reaction-postgres → reaction-engine → reaction-picker-ui →
parallel-send → offline-chat-list. `frontend/scripts/reaction-e2e.sh` runs the shipped client code against a real
core + CS (concurrency, order, reliability, speed, parallel send): 6/6 pass. Differences from this plan:

- 6a: schema appended to `001_init.sql` (repo rule), not a `002` file.
- 5: no dev flag for an in-memory store; Postgres followed directly. Frame events go to the actor's device too
  (an ACK never moves the event cursor; found by the e2e).
- 7: the harness reference client *is* the engine (`src/chat/application/frames.ts`); no message fetch, events carry
  the whole frame state; message creations (DELIVER, own ACK, history) feed the cursor.
- 3: `inc` drawn per conversation per session, not kept in `ids`. Send before save: Huy chose the proposal on
  15 Nov, so a text message is sent beside its outbox save (`feat/send-before-save`); an attachment still waits for
  its save (its upload resumes from the saved path). A failed save keeps the row in memory, marked not saved.
- 4: web app only; desktop needs the `conversations` table over the DAL channels. Client `reacts` is not filled
  (no server catalogue call).

Table design vs the proposal: `research_notes/2026-11-15-current-db-vs-reaction-framing-proposal.md` (main checkout).

## Ground rules

- One branch and one stacked draft PR per step, each based on the previous branch. Before opening PRs, run
  `gh pr list --head <branch>` for each branch and report what exists.
- Test first: write the failing test, run it, make it pass, commit.
- Before any e2e run: `rm -rf .vite out .run`. `reaction/*` e2e failures before step 7 are the baseline.
- Postgres/Redis code may be edited for this migration; no DDL against a real database. `go test` uses
  `internal/testenv` containers.
- Each step ends with: `cd backend && go test ./...` (server steps), `cd frontend && npm test` and the
  type check (client steps), then a commit.
- Execution order (user, 14 Nov: DB changes for client and server first):
  2 (client DB) → 6a (server DB schema) → 1 (harness) → 5 → 6b (Postgres/Redis code) → 7 → 8, then 3 → 4.
  The PR stack follows this order; the spec's step numbers are kept as names.

## Step 1. Harness rules (`test/reaction-harness-owner-rule`)

Files: `frontend/tests/helpers/reaction/spec-core.ts`, `reference-client.ts`, harness unit tests,
`frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md`.

1. Tests (Vitest sim): owner replaces own frame → APPLIED; non-owner on a set frame → FORBIDDEN with `current`;
   owner removes, then another member sets → APPLIED; stale `base_revision` on an empty frame → CONFLICT then
   retry → APPLIED; stale revision on someone else's frame → CONFLICT, retry → FORBIDDEN, client shows owner's
   frame and marks the click failed; owner left → anyone may set; recalled message → frame cleared.
2. `spec-core.ts` `decide()`: track `owner` per message; after the membership check, FORBIDDEN when owner is set,
   owner ≠ actor and owner is still a member. Clear frame and owner on recall.
3. `reference-client.ts` `onReply`/`settle`: on CONFLICT resend the head once with a new `op_id` and
   `base_revision = current.frame_revision`; drop the "orphan dependent fails" path. Second CONFLICT or
   FORBIDDEN → settle to server state, status failed.
4. Update the harness spec's conflict rule and the owner rule. Run the sim suite; commit.

## Step 2. Client schema v4 (`feat/client-schema-v4`)

Files: `frontend/src/db/adapters/sqlite/schema.ts`, `queries.ts`, `database.ts`,
`frontend/src/chat/adapters/storage/indexeddb-schema.ts`, `indexeddb-store.ts`, the storage port types, DB tests.

1. Upgrade tests: a real v3 SQLite profile and a v1 IndexedDB profile open as v4/v2 with all messages, outbox,
   drafts and cursors intact; new columns default (`frame_rev = 0`, `event_cursor = 0`).
2. SQLite: `SCHEMA_VERSION = 4`, the DDL from spec step 2 as a v3→v4 upgrade and in the fresh schema.
3. IndexedDB: `CHAT_DB_VERSION = 2`, stores `conversations`, `reacts`; frame fields on message records,
   `eventCursor` on `convs`.
4. Port methods (both adapters, same tests run against each): `setFrame(conv, seq, frameId, rev)`,
   `eventCursor(conv)` / `advanceEventCursor(conv, n)` (only forward), `upsertConversations`, `conversations()`,
   `upsertReacts`, `reacts()`. Titles and names use the existing body encryption.
5. Commit.

## Step 5. Server: wire, domain, application (`feat/reaction-wire-domain`)

Files: `backend/internal/contract/proto/frame.go`, `messages.go`, `compatibility_test.go`;
`backend/internal/domain/reaction/frame.go` (+ test); `backend/internal/core/application/reaction/` (service,
ports, in-memory fake); core HTTP endpoint under `backend/internal/core/adapters/http/chat`; CS client in
`backend/internal/cs/adapters/corehttp/client.go`; routing in `backend/internal/cs/adapters/tcp/server.go`.

1. Proto: append `FrameSelect, FrameRemove, FrameAck, FrameReject, Event, EventSync, EventSyncResult` after
   `Receipt`, extend `typeNames`. Payload structs with the `contract.ts` field names. Expose `event_seq` on
   messages (drop `json:"-"`, `omitempty`). `ProtocolVersion = 4`; compatibility test: v3 sockets never get
   frame types or the new field breaks nothing.
2. Domain `Decide(state FrameState, op Op, actor Actor) Outcome`: table tests for checks 3-8 in order, the owner
   rule, owner left, recalled, no-op, revision +1.
3. Application `ApplyFrameOp` and `EventsAfter` on the `FrameStore` port (spec step 5); in-memory fake with the
   same semantics; service tests on the fake, including two concurrent ops on one message → one APPLIED,
   one CONFLICT.
4. Core HTTP endpoints for frame ops and event sync; CS routes `FrameSelect/FrameRemove/EventSync` to core and
   writes `FrameAck/FrameReject/EventSyncResult`. Rate limit with the existing `session/rate.go`.
5. Server dev flag to use the in-memory store until step 6 (off by default). Commit.

## Step 6a. Server DB schema (`feat/server-schema-frames`), built second, right after step 2

Files: `backend/migrations/001_init.sql` (a guarded "Reaction Framing (RF-1)" section appended: `backend/CLAUDE.md`
keeps one idempotent schema file, no second migration system), `internal/testenv/testenv.go` (TRUNCATE
`message_frames`), `internal/core/adapters/postgres/frames_migrate_test.go`.

1. Schema (additive): `message_frames`, `observation_events.kind` CHECK extended, two frame CHECKs, dedupe index
   extended, frame usage index. Tests: schema rules on a fresh DB, upgrade from the pre-RF-1 schema
   (`testdata/001_init_pre_frames.sql`) keeps per-user reactions, a rerun changes nothing.
2. No Go code reads the table yet. Commit.

## Step 6b. Server: Postgres and Redis code (`feat/reaction-postgres`)

Files: `backend/internal/core/adapters/postgres/frames.go` (+ test), `events.go`, `outbox.go`, `messages.go`
(`blankRecalled`), `backend/internal/core/adapters/redis/publisher.go`, `backend/internal/cs/adapters/redis/subscriber.go`.

1. (Migration is done in 6a.)
2. `FrameStore` on `Pool`: `FOR UPDATE` on the message row, owner/left check data, prior result by
   `(user, device, op_id)`, write frame + `reaction_revision` + event (`nextEventSeq`) + outbox row + `pg_notify`
   in one transaction. Adapter tests reuse the step-5 service tests against Postgres.
3. Recall clears `message_frames` in `blankRecalled`.
4. Outbox sweeper: look up `observation_events` by `(conv_id, event_seq)`; frame kinds are handed to fan-out
   as an `Event`, `message_created` as today. Test both kinds.
5. Redis publish/subscribe: an `Event` branch so the CS writes `Event` frames to v4 member sockets. Fan-out test.
6. Remove the dev in-memory default path from e2e config. Commit.

## Step 7. Client reaction engine (`feat/reaction-engine`)

Files: `frontend/src/chat/application/frames.ts` (+ tests), the server adapter
(`frontend/src/chat/adapters/server/`), `browser-runtime.ts` (`TODO(reactions)` at :155), the desktop runtime
wiring, the harness client adapter.

1. Unit tests with a fake server: coalesce 20 taps → ≤ 2 requests; 600 ms throttle; ACK saves frame + revision;
   CONFLICT retry once; FORBIDDEN shows owner's frame; lost reply resent with same `op_id`; events apply only if
   revision newer; gap → `EventSync`; unknown message → cursor moves; failed save → cursor stays.
2. Implement `frames.ts` (spec step 7). Cursor advances for every `event_seq` applied, message or frame.
3. Reconnect: after message SYNC, `EventSync` per conv from `event_cursor`, one transaction per page, latest
   frame per message.
4. Refresh `reacts` from the catalogue call.
5. Implement `ReactionHarnessClient` on top of it; run the KR1 suite against client + real server. Commit.

## Step 8. Picker UI (`feat/reaction-picker-ui`)

Files: thread message components under `frontend/src/renderer` (rebased on the chat UI v2 branches if merged).

1. Component tests: picker opens on a message; hover plays locally and sends nothing; pending / confirmed /
   failed states; another member's frame is read-only; missing animation → static image; receivers never
   autoplay.
2. Implement through the chat runtime only (no DB access from UI). e2e: two browsers, click, both see it;
   simultaneous clicks end on one frame; offline peer catches up after reconnect. Commit.

## Step 3. Parallel send (`feat/parallel-send`)

Files: `frontend/src/chat/application/engine.ts`, `client-id.ts`, `message-submission.ts`, the SEND encoder in
the server adapter, engine tests.

1. Record send→ACK p50/p95 on the current code with the `stage` hooks.
2. Tests: three fast sends all in flight before the first ACK; `out_of_order (Expect n)` resends from n in order
   with the same ids; failed outbox save keeps the row in memory and still sends; restart with an empty outbox
   draws a new `inc`.
3. `inc` in the `ids` table; `dev_seq` per `(conv, inc)` on the row; send both on SEND.
4. Replace `inFlight` single id with a per-conv list; `pump()` sends all rows in `position` order;
   `queueSend` starts SEND without awaiting the save.
5. e2e: A, B, C arrive in order. Re-measure p50/p95; put both numbers in the PR. Commit.

## Step 4. Offline chat list (`feat/offline-chat-list`)

Files: the directory adapter calling `chatConversationTitles`, `sqlite/queries.ts` (:55), IndexedDB store, chat
list hook.

1. Tests: successful titles call upserts `conversations`; failure reads from the table; chat list query joins
   `conversations`, `conv_state` and the last message in both adapters.
2. Implement. e2e: chat list renders names with the account service down. Commit.

## Hand-off

After the last step: run the full test suites and the KR1 report, list `gh pr list --head` for all eight
branches, then push and open the stacked draft PRs (the `stacked-prs` skill) once the user says go.
