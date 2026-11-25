# v2 Device-Queue Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace per-chat `seq` ordering and per-chat SYNC with the v2 diagram: a 53-bit Snowflake `server_id` for order, one queue per device numbered by `action_id` for delivery, and one client cursor (`last_action_id` + `verify_list`) for messages and reactions.

**Architecture:** Any core mints the Snowflake and saves the message together with one `fanout_tasks` row per target device partition, in one tx. A fan-out worker on any core locks a `fanout_partition` row (`FOR UPDATE SKIP LOCKED`), appends `device_queue` rows in `task_id` order, then PUSHes. Clients save each inbound batch with their cursor in one tx, find holes with `verify_list`, fill them with VERIFY → PUSH_MISS, and PULL from the ack point on reconnect. Reactions ride the same queue (`kind = 'react'`).

**Tech Stack:** Go 1.x (pgx, go-redis), Postgres, Redis; TypeScript (Electron utility process + browser worker), `node:sqlite`, IndexedDB, zod, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-25-v2-device-queue-sync-design.md` (read it with this plan). Diagram: `research_notes/2026-11-25-onboard-v2-final.drawio`, v2 pages. **The diagram wins over this plan and the spec.** Where the diagram is silent, the spec wins.

## Global Constraints

- `server_id` = 53-bit Snowflake: `41 bits ms since 2026-01-01T00:00:00Z | 4 bits node | 8 bits sequence`. A plain JS `number`, Go `int64`, SQLite `INTEGER`.
- Node id 0–15 comes from `CHAT_NODE_ID`. It is required for core and claimed with Redis `SET snowflake:node:<id> NX` + TTL, renewed with the heartbeat.
- Clock goes back ≤ 5 s → wait, and log `snowflake.clock_back`. More than 5 s → fail fast.
- Device partitions: `P = 16`, `hash(user_id, device_id)`. 16 `fanout_partition` rows.
- SEND_BATCH holds ≤ 12 msgs or 64 KB, with 1 batch in flight per chat. ACK timeout is 10 s. Retry waits 1 → 2 → 5 → 10 → 30 s, max 5 attempts → failed.
- VERIFY fires now at ≥ 22 held ids, else after 30 s. It also fires early on foreground and always before READ. A device ≥ 20 entries behind gets `SYNC_NEEDED`, not data.
- READ is debounced 300 ms. The reaction sendQueue flushes every 300 ms, ≤ 12 per chat.
- Client message `status`: 0 sent · 1 pending · 2 uploading · 3 failed. Max `attempts` is 5.
- AAD for every sealed client field = `(conv_id, client_msg_id)` for the row's whole life.
- `PROTOCOL_VERSION` goes 4 → 5. Frame numbers are only appended, and removed frames keep their number as reserved. Wire fields stay snake_case.
- Postgres: edit `backend/migrations/001_init.sql` in place, then `docker compose down -v`. Clients: SQLite `SCHEMA_VERSION` 7 and IDB `CHAT_DB_VERSION` 5, edited in place (wipe on older).
- CLAUDE.md: never `git stash` / `git reset --hard` / `git checkout .` (say so in every subagent prompt). Use `set -o pipefail` when piping test output. Never weaken assertions. No direct Postgres/Redis changes on shared instances: test DBs only (`chat_test`, Redis DB 1).
- Tests that assert seq behaviour are **rewritten** to v2. Tests of removed features are deleted with the feature and listed in that PR's description.

## Decisions this plan makes (please review)

1. **`verify_list` = the action_ids not yet verified (the holes), as `[from, to]` ranges.** This follows the diagram ("ack = first id in verify_list · PULL starts there") and the step-1 schema comment. Spec §6.5 says "saved ids above the ack point"; that version cannot recover a hole just above the ack point, so the diagram's version is used. Rules:
   - The ack point (PULL `from_action_id`, exclusive) = `verify_list[0][0] - 1`, or `last_action_id` when the list is empty.
   - Held ids = `last_action_id - ackPoint - holeCount`.
   - VERIFY sends `verify_list` as its ranges.
2. **Local message key:** SQLite `messages` gets `PRIMARY KEY (conv_id, client_msg_id)`. IDB uses keyPath `['convId','clientMsgId']`. Received rows carry `client_msg_id` on the wire, so one key covers sent, unsent and received rows, and the ACK is one UPDATE. Order index: `(conv_id, server_id)`.
3. **"≥ 20 behind" is checked by the worker per drain.** When one drain appends ≥ 20 entries for one device, it publishes one `SYNC_NEEDED` for that device instead of the PUSHes.
4. **The server reaction write path is removed in PR 2 and rebuilt in PR 5.** PR 2 does all Postgres DDL in one go. Reactions don't work between PR 2 and PR 5, which is accepted: the stack merges together (spec §9).
5. **Build gates per PR:** PR 2 is green on `./internal/core/... ./internal/domain/... ./internal/platform/...`. `go build ./...` is green from PR 3. Frontend `pnpm typecheck` is green from PR 6. Each PR's own tests must pass.

## Review Focus

1. **A crash between a client's save and its cursor write.** Both are in one tx, so after a restart the PULL from the ack point re-brings those ids and they dedupe. *Test: Task 4.3 `crash after save keeps cursor and row together`.*
2. **The same message arrives by PUSH, PUSH_MISS and PULL** (reconnect during a live burst). It must show one bubble, the cursor must only go up, and no hole may be closed by an id never saved. *Test: Task 4.4 `same action_id from push, push_miss and pull saves once`.*
3. **My own message comes back through PULL before its ACK** (ACK lost, then reconnect). The pending row must be marked sent with no second bubble, and the later ACK/DUP must be a no-op. *Test: Task 4.5 `pull before ack marks the pending row sent`.*
4. **A core is killed mid fan-out.** Another core must take the partition row and finish, with no hole and no duplicate action_id. *Test: Task 2.5 `TestDrainAfterHolderDies`.*
5. **A reaction tap resent after a crash after the server applied it.** It must not count twice and must clear the overlay. *Test: Task 5.3 `resent tap after crash does not +2`.*

---

## Branches and PRs

Branches stack on `v2/1-db` (3359735), in the worktree `.claude/worktrees/onboard-v2`:
`v2/2-server` → `v2/3-wire` → `v2/4-client` → `v2/5-reactions` → `v2/6-ui`. Each gets a draft PR based on the previous branch (use the `stacked-prs` skill). Run `gh pr list --head <branch>` first, and read the real PR numbers from `gh pr create` before writing "Depends on #N".

Test commands used below:
- Go (needs `docker compose up -d --wait` in `backend/`; `.env` is symlinked from the main checkout): `cd backend && set -o pipefail && go test -p 1 -race ./<pkgs>`
- Frontend: `cd frontend && pnpm vitest run <paths>`; `pnpm typecheck`; `pnpm lint`
- e2e (clean build first): `cd frontend && rm -rf .vite out .run && pnpm e2e`. `reaction/*` failures are a known baseline.

---

## PR 2 — `v2/2-server`: server data, Snowflake, send, fan-out, PULL/VERIFY

### Task 2.1: Snowflake generator + node claim

**Files:**
- Create: `backend/internal/platform/snowflake/snowflake.go`, `snowflake_test.go`
- Create: `backend/internal/core/adapters/redis/nodeclaim.go`, `nodeclaim_test.go`
- Modify: `backend/cmd/chat/config.go` (`CHAT_NODE_ID`), `backend/cmd/chat/core.go` (claim before serving, renew with the peer heartbeat), `backend/scripts/demo.sh` or wherever `demo.sh` lives (`CHAT_NODE_ID` 1–3)

**Interfaces:**
- Produces: `snowflake.Epoch = time.Date(2026,1,1,0,0,0,0,time.UTC)`; `snowflake.New(node int, now func() time.Time) (*Generator, error)` (error if node ∉ [0,15]); `(*Generator).Next() (int64, error)`; `snowflake.ErrClockBack`; `snowflake.Parts(id int64) (ms int64, node, seq int)`.
- Produces: `redis.NewNodeClaim(rdb, ttl time.Duration) *NodeClaim`; `Claim(ctx, node int, holder string) error` (returns `ErrNodeTaken`); `Renew(ctx, node int, holder string) (bool, error)`; `Release(ctx, node int, holder string) error`.

- [ ] **Step 1: Write failing tests**
  - `TestLayout`: at `Epoch+5ms`, node 3, first id → `Parts` = (5, 3, 0), and `id < 1<<53`.
  - `TestSequenceOverflowWaitsNextMs`: with a frozen clock that steps once it is read 257 times, the 257th id has ms+1 and seq 0.
  - `TestClockBackWaits`: the clock goes back 2 ms, then forward. `Next` blocks until it passes the last ms, and ids stay strictly increasing.
  - `TestClockBackOver5sFails`: going back 6 s → `errors.Is(err, ErrClockBack)`.
  - `TestMonotonicConcurrent`: 8 goroutines × 10k ids give no duplicates.
  - `TestNodeClaimExclusive` (Redis): holder A claims node 2, holder B gets `ErrNodeTaken`; after A's TTL runs out B succeeds; `Renew` by B on A's claim → false.
- [ ] **Step 2: Run** `go test ./internal/platform/snowflake ./internal/core/adapters/redis -run 'Layout|Sequence|Clock|Monotonic|NodeClaim'`. Expected: FAIL (package missing).
- [ ] **Step 3: Implement.** The generator holds a mutex with `lastMs` and `seq`; the wait is a sleep loop on `now()`. NodeClaim: `SET NX PX`, and renew/release via a compare-and-act Lua script (same pattern as `leases.go`).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): 53-bit Snowflake ids and node-id claim`

### Task 2.2: Postgres schema v2 + domain types

**Files:**
- Modify: `backend/migrations/001_init.sql`
- Delete: `backend/internal/core/adapters/postgres/testdata/001_init_pre_frames.sql`, `001_init_pre_m9.sql`, `001_init_rf1_draft.sql`, and the tests that load them (`migrate_test.go`, `frames_migrate_test.go`; check `rollback_test.go`). List them in the PR.
- Modify: `backend/internal/domain/chat/message.go`, `backend/internal/domain/chat/inbox.go`
- Create: `backend/internal/domain/queue/queue.go`, `queue_test.go`
- Delete: `backend/internal/domain/conversation/partition.go`, `owner.go` (+ tests) once nothing imports them (finish in 2.3)

**Interfaces:**
- Produces (SQL), in final form:
  - `messages`: PK `(conv_id, server_id)`. Drop `seq`, `epoch`, `dev_seq`, `inc`, `server_msg_id`. `ref_seq` → `ref_server_id`. Keep `messages_dedupe` and `reaction_revision`. `messages_recall_once` is re-keyed on `ref_server_id`.
  - `fanout_tasks(task_id bigserial PK, part int NOT NULL, conv_id bigint, server_id bigint, kind text CHECK IN ('msg','react'), rev bigint NULL, created_at)` + index `(part, task_id)`.
  - `fanout_partition(part int PK)` seeded 0..15.
  - `device_queue` gets `rev bigint NULL`.
  - `message_reactions` re-keyed `(conv_id, server_id, user_id, react_key)` with FK → `messages(conv_id, server_id)`.
  - `reaction_changes(conv_id, server_id, rev, user_id, device_id, react_key, op CHECK IN ('add','remove','clear'), count, client_react_id, created_at)`, PK `(conv_id, server_id, rev)`, plus unique `(user_id, device_id, client_react_id)`.
  - `conv_members.delivered_seq/read_seq` → `delivered_id/read_id` (+ CHECK).
  - `e2e_convs.since_seq` → `since_server_id`.
  - Drop `outbox`, `partition_epoch`, `observation_events`, `conv_event_counter`, and every `ALTER … upgrade` block that only served old volumes.
- Produces (Go):
  ```go
  // domain/chat
  type NewMessage struct { ConvID int64; SenderUser, SenderDevice, ClientMsgID, Body string
      Attachment *Attachment; Kind string; RefServerID int64; Sealed []byte }
  type Message struct { ConvID, ServerID int64; ClientMsgID, Sender, SenderDevice, Body string; TS int64
      Attachment *Attachment; Kind string; RefServerID int64; Recalled bool; Sealed []byte
      Reactions []Reaction; ReactionRevision int64 }
  // domain/queue
  const Partitions = 16
  func PartitionOf(user, device string) int            // fnv-32a of user+"\x00"+device, mod 16
  type Device struct{ User, Device string }
  type Range struct{ From, To int64 }                    // inclusive
  type Entry struct { ActionID int64; Kind string; ConvID, ServerID, Rev int64
      Msg *chat.Message; React *reaction.Change }       // React is nil until Task 5.1 fills it
  // domain/reaction (struct only here; Task 5.1 adds the behaviour)
  type Change struct { ConvID, ServerID, Rev int64; User, Device, ReactKey, Op, ClientReactID string; Count int64 }
  ```
  `TS` stays: it is the server's commit ms (`snowflake.Parts(ServerID).ms + Epoch`). It is not stored separately.

- [ ] **Step 1: Write failing tests:**
  - `TestPartitionOfStable`: `PartitionOf("alice","pc")` returns the same value twice and lies in [0,16).
  - `TestPartitionSpread`: 10k random devices land in every partition.
  - Adapt `backend/internal/core/adapters/postgres/pool_test.go` so the startup check counts the `fanout_partition` rows (16) instead of `partition_epoch`.
- [ ] **Step 2: Run** `go test ./internal/domain/... ./internal/core/adapters/postgres -run 'Partition|Pool'`. Expected: FAIL.
- [ ] **Step 3: Edit the SQL and domain types.** Point `pool.go:81`, `testenv.go:75` and `cmd/chat/core.go:80` at `fanout_partition`. Then `cd backend && docker compose down -v && docker compose up -d --wait` (local dev volume only).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): v2 server schema: server_id key, fan-out tasks, reaction changes`

### Task 2.3: Message store + SEND_BATCH use case (delete the sequencer)

**Files:**
- Rewrite: `backend/internal/core/adapters/postgres/messages.go`, `recall.go`, `reads.go`, `helpers_test.go`, `messages_test.go`, `recall_test.go`
- Rewrite: `backend/internal/core/application/chat/send.go`, `ports.go`, `send_test.go`
- Modify: `backend/internal/core/application/conversation/cache.go` (+ test): member **devices** per conversation
- Delete: `chat/sequencer.go`, `chat/ownership.go`, `chat/sync.go` (+ tests), `redis/leases.go` (+ test), `postgres/outbox.go`, `events.go`, `outbox_*_test.go`, `delivery/sweeper.go`, `delivery/scheduler.go` fan-out parts, the Kafka path, `cmd/chat/corewire` wiring for them. Delete `chat/senders.go` if only the seq-range receipt lookup used it.

**Interfaces:**
- Consumes: `snowflake.Generator`, `queue.PartitionOf`, `chat.NewMessage`.
- Produces:
  ```go
  // postgres
  func (s *Messages) Save(ctx, m chat.NewMessage, id int64, parts []int) (chat.Message, bool /*dup*/, error)
  func (s *Messages) History(ctx, conv, beforeServerID int64, limit int) ([]chat.Message, bool /*hasMore*/, error)
  // conversation cache
  func (c *Cache) TargetPartitions(ctx, conv int64, sender queue.Device) ([]int, error) // every member device + sender's other devices, minus sender device
  func (c *Cache) Devices(ctx, conv int64) ([]queue.Device, error)
  // application/chat
  type SendOutcome struct { ClientMsgID string; Status string /*OK|DUP|REJECTED|RATE_LIMITED*/; ServerID, TS int64; Code string; RetryAfterMs int64 }
  func (s *SendService) ExecuteBatch(ctx, caller identity.Caller, conv int64, msgs []chat.NewMessage) []SendOutcome
  ```
  `Save` inserts the message and one `fanout_tasks(kind 'msg')` row per partition in one tx, then sends `NOTIFY fanout, '<part>'`. On a dedupe hit it returns the stored row and `true`, without inserting tasks. A recall locks the target by `(conv_id, ref_server_id)`.
  Limits: batch ≤ 12 msgs and ≤ 64 KB of bodies, else `ErrBadRequest`. The rate limiter is per device + account (reuse `cs/application/session/rate.go` shapes on the core side); dups are not charged.

- [ ] **Step 1: Write failing tests** (Postgres):
  - `TestSaveWritesTasksInSameTx`: Save with parts [3,7] → 1 message row, 2 `fanout_tasks` rows with `server_id` = id.
  - `TestSaveDedupeReturnsOldID`: the same (sender, device, clientMsgId) saved with a new id → `dup == true` and the returned `ServerID` is the first id; still one row and no new tasks.
  - `TestRecallByServerID`: a recall blanks the body, sets `Recalled`, and a second recall → dedupe/refused as today.
  - `TestHistoryPaging`: 5 rows, `History(conv, 0, 2)` → the 2 newest, `hasMore=true`; ordered by `server_id`.
  - App unit (fakes): `TestExecuteBatchOutcomes`: a non-member → all `REJECTED forbidden`; an E2EE conv with plaintext → `REJECTED bad_request`; one dup in the batch → `DUP` with the old id, others `OK`; over the limiter → `RATE_LIMITED` with `RetryAfterMs > 0`.
  - `TestTargetPartitionsExcludesSendingDevice`: alice{pc,phone}, bob{pc}; sender alice/pc → partitions of alice/phone and bob/pc only.
- [ ] **Step 2: Run** `go test -p 1 ./internal/core/adapters/postgres ./internal/core/application/... -run 'Save|Recall|History|ExecuteBatch|TargetPartitions'`. Expected: FAIL.
- [ ] **Step 3: Implement**, then delete the sequencer/ownership/outbox/sweeper code and its wiring.
- [ ] **Step 4: Run** `go vet ./internal/core/... ./internal/domain/... ./internal/platform/... && go test -p 1 -race ./internal/core/... ./internal/domain/... ./internal/platform/...`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): SEND_BATCH on Snowflake ids, drop sequencer and outbox`

### Task 2.4: Device registration

**Files:**
- Modify: `backend/internal/core/adapters/postgres/sessions.go` / `identity.go` (+ tests)
- Modify: `backend/internal/core/adapters/http/chat/handler.go` (route `POST /register_device`)

**Interfaces:**
- Produces: `func (p *Pool) RegisterDevice(ctx, user, device string) (lastActionID int64, err error)`. It upserts `devices` + `device_queue_head` (idempotent) and returns the head. It is also called from the login/send paths that create devices today. The conversation cache device list is invalidated on a new device (reuse the membership NOTIFY channel, or add a `devices` trigger).

- [ ] **Step 1: Failing test** `TestRegisterDeviceIdempotent`: two calls → one head row, `last_action_id = 0`; a receive-only device (no login row) still gets a head.
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): register device and its queue head`

### Task 2.5: Fan-out worker

**Files:**
- Create: `backend/internal/core/application/fanout/worker.go`, `ports.go`, `worker_test.go`
- Create: `backend/internal/core/adapters/postgres/fanout.go`, `fanout_test.go`
- Modify: `backend/internal/core/adapters/redis/publisher.go` (`PublishPush`, `PublishSyncNeeded`), `recipients.go` (locate by device), new key `qhead:{user}:{device}`
- Modify: `backend/internal/core/application/delivery/*` (keep only receipt delivery; message/event delivery go)
- Modify: `backend/cmd/chat/corewire/corewire.go`, `cmd/chat/core.go` (start the worker; drain on shutdown)

**Interfaces:**
- Produces:
  ```go
  // fanout/ports.go
  type Appended struct { Device queue.Device; Entries []queue.Entry }
  type Drainer interface { Drain(ctx context.Context, part, limit int) (out []Appended, locked bool, err error) }
  type Pusher interface {
      Push(ctx context.Context, a []Appended) error          // groups by CS node, one round trip
      SyncNeeded(ctx context.Context, d []queue.Device) error
      Heads(ctx context.Context, a []Appended) error         // SET qhead:{u}:{d} = last action_id
  }
  // fanout/worker.go
  func New(d Drainer, p Pusher, cfg Config) *Worker   // Config{Poll 100ms, Batch 500, SyncNeededAt 20}
  func (w *Worker) Wake(part int)
  func (w *Worker) Run(ctx context.Context)             // loops parts with work, woken by Wake / LISTEN fanout / poll
  ```
  `postgres.Drain` runs ONE tx. It does `SELECT part FROM fanout_partition WHERE part=$1 FOR UPDATE SKIP LOCKED`; no row means `locked=false`. Then it reads tasks `ORDER BY task_id LIMIT $2`. For each task and each target device of that partition (from `conversation.Cache.Devices`, filtered by `PartitionOf == part`, and the sender device excluded for `msg`), it runs `UPDATE device_queue_head SET last_action_id = last_action_id+1 … RETURNING`, inserts `device_queue`, and deletes the task. Then it commits. Entries come back with `Msg` (or `React`) loaded, so PUSH needs no second read.

- [ ] **Step 1: Write failing tests:**
  - `TestDrainAppendsInTaskOrder`: tasks t1 (msg A), t2 (msg B) for bob/pc → action_ids 1 (A) and 2 (B), and no tasks remain.
  - `TestDrainNoHoleCounter`: 3 drains of 50 tasks → `device_queue` action_ids = 1..150 with no gap, and `last_action_id = 150`.
  - `TestDrainSkipLocked`: tx1 holds part 3. A concurrent `Drain(3)` → `locked=false` at once, no wait.
  - `TestDrainAfterHolderDies`: a holder connection is killed mid-tx (`pg_terminate_backend`) → a second Drain locks part 3 and appends every task exactly once.
  - Worker unit (fakes): `TestWorkerPushesAfterCommitOnly` (no Push when Drain errs); `TestWorkerSyncNeeded` (25 entries for one device → one `SyncNeeded`, no Push for it); `TestWakeRunsPartition`.
- [ ] **Step 2: Run** `go test -p 1 ./internal/core/application/fanout ./internal/core/adapters/postgres -run 'Drain|Worker|Wake'`. Expected: FAIL.
- [ ] **Step 3: Implement.** Log any clock skew > 1 s between `snowflake.Parts(id).ms` and `now`, as `snowflake.skew`.
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): fan-out worker on fanout_partition rows`

### Task 2.6: PULL, VERIFY, SYNC_BATCH, receipts by id (HTTP)

**Files:**
- Create: `backend/internal/core/adapters/postgres/queue.go`, `queue_test.go`
- Create: `backend/internal/core/application/chat/queue.go` (use case + `ErrEvicted`)
- Modify: `backend/internal/core/adapters/http/chat/handler.go`, `frames.go`, `mapping.go` (+ tests). Remove `/send /sync /frames /events`; add `/send_batch`, `GET /pull`, `/verify`, `/sync_batch`, `/delivered_batch`; re-key `/read /delivered /inbox`.
- Modify: `backend/internal/core/adapters/redis/receipts.go`, `inbox.go`; `backend/internal/core/application/chat/receipts.go`, `cursor_flusher.go`, `inbox.go`; `backend/internal/core/adapters/postgres/cursors.go` (+ tests)

**Interfaces:**
- Produces:
  ```go
  type PullPage struct { Entries []queue.Entry; HasMore bool; LastActionID int64 }
  func (q *Queue) Pull(ctx, d queue.Device, from int64, limit int) (PullPage, error)          // entries > from; ErrEvicted if from < evicted_upto
  func (q *Queue) Entries(ctx, d queue.Device, rs []queue.Range) ([]queue.Entry, error)       // VERIFY; ≤ 200 ids total
  ```
  - `GET /pull?from_action_id=&limit=` (limit ≤ 200, default 200). An `ErrEvicted` reply is `{code:"evicted"}`; it is never produced in this change.
  - Receipts: `MoveReceipts(ctx, user, conv, deliveredID, readID int64)`, max-merge as today. The unread count = rows `server_id > read_id`, capped at 99 (INBOX). `CursorMove.Range` now names server_id bounds; the "senders in range" receipt lookup becomes `SendersIn(conv, fromID, toID, except)` on `server_id`.

- [ ] **Step 1: Write failing tests:**
  - `TestPullPagesFromAckPoint`: 5 entries, `Pull(from=2, limit=2)` → ids 3,4, `HasMore=true`, `LastActionID=5`.
  - `TestPullJoinsMessage`: each `msg` entry carries its `Msg` with body and `ClientMsgID`.
  - `TestVerifyReturnsOnlyAskedRanges`: ranges [[2,2],[4,5]] → ids 2,4,5.
  - `TestVerifyCapsIds`: asking 500 ids → 400 `bad_request`.
  - `TestReceiptsOnlyGoUp` (Redis): read 10 then 7 → stays 10.
  - Handler tests: `/pull` without auth → 401; `/send_batch` with 13 msgs → 400.
- [ ] **Step 2: Run** `go test -p 1 ./internal/core/... -run 'Pull|Verify|Receipts|Handler'`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full PR gate: `set -o pipefail; go vet ./internal/core/... ./internal/domain/... ./internal/platform/... && go test -p 1 -race ./internal/core/... ./internal/domain/... ./internal/platform/...`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): PULL/VERIFY/SYNC_BATCH and receipts by server_id`. Open draft PR 2.

---

## PR 3 — `v2/3-wire`: wire protocol, CS gateway, Go CLI and tools

### Task 3.1: Go frames v5

**Files:** Modify `backend/internal/contract/proto/frame.go`, `messages.go`, `frames.go`, `frame_test.go`, `compatibility_test.go`

**Interfaces:**
- Produces: frame types appended after `ReactsResult`: `SendBatch, AckBatch, Push, Verify, PushMiss, SyncNeeded, React, ReactAckV2, SyncBatch, SyncBatchResult, DeliveredBatch`. `Send, Ack, Deliver, Sync, SyncResult, ReactAdd, ReactClear, ReactAck, ReactReject, Event, EventSync, EventSyncResult` stay in the enum as `// reserved, v4` and are rejected by the CS. `ProtocolVersion = 5`, `MinProtocolVersion = 5`.
- Payloads (snake_case JSON):
  - `SendBatchMsg{conv_id, msgs:[{client_msg_id, body, attachment?, kind?, ref_server_id?, sealed?}]}`
  - `AckBatchMsg{conv_id, results:[{client_msg_id, status, server_id?, ts?, code?, retry_after_ms?}]}`
  - `Message{conv_id, server_id, client_msg_id, sender, sender_device, body, ts, attachment?, kind?, ref_server_id?, recalled?, sealed?, reactions?, reaction_revision?}`
  - `QueueEntry{action_id, kind, conv_id, server_id, rev?, msg?:Message, react?:ReactChangeMsg}`
  - `PushMsg = QueueEntry`; `VerifyMsg{ranges:[[from,to]]}`; `PushMissMsg{entries:[]QueueEntry}`; `SyncNeededMsg{}`
  - `PongMsg{last_action_id}`
  - `ReadMsg/DeliveredMsg{conv_id, up_to_id}`; `DeliveredBatchMsg{items:[{conv_id, up_to_id}]}`
  - `ReceiptMsg{conv_id, user, delivered_id, read_id}`
  - `SyncBatchMsg{conv_id, before_server_id, limit}` → `SyncBatchResultMsg{conv_id, messages, has_more, receipts?}`
  - `InboxItem{conv_id, last_server_id, read_id, unread}`
  - `CodeRateLimited = "rate_limited"`, `CodeEvicted = "evicted"`; drop `CodeOutOfOrder`.
  - React payloads are defined in Task 5.1. The frame numbers are added here.

- [ ] **Step 1: Failing tests:** `TestTypeNamesV5` (each new type prints its diagram name: "SEND_BATCH", "PUSH_MISS", …); `TestRoundTripV5` (each payload marshals and unmarshals equal); `TestServerIDJSONExact` (`server_id` = 2^53−1 survives a round trip as a JSON number).
- [ ] **Step 2: Run** `go test ./internal/contract/proto`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(proto): v5 frames for the device queue`

### Task 3.2: CS gateway

**Files:** Modify `backend/internal/cs/adapters/tcp/server.go`, `session.go`, `ports.go`; `backend/internal/cs/adapters/redis/subscriber.go`, `presence.go`; `backend/internal/cs/application/session/cursors.go`. Delete `compat.go` + `compat_test.go`, `sync_test.go`. Rewrite `cs_test.go`, `cursors_test.go`, `cursor_security_test.go`, `qa_test.go`, `liveness_test.go`, `frames_test.go` to v5.

**Interfaces:**
- Consumes: core routes from Tasks 2.3–2.6.
- Produces:
  - HELLO with `v < 5` → `ERROR bad_request` + close.
  - After HELLO_OK, CS calls `POST /register_device`.
  - Dispatch: `SendBatch→/send_batch→AckBatch`; `Verify→/verify→PushMiss`; `Read`/`Delivered`/`DeliveredBatch` → cursors; `SyncBatch→/sync_batch`; `Inbox`. The `Ping` handler reads `qhead:{user}:{device}` in the same pipeline as `Presence.Refresh` and replies `PONG{last_action_id}`.
  - The Redis subscriber routes envelopes `push`, `sync_needed` and `receipt` to sessions by (user, device).

- [ ] **Step 1: Failing tests:**
  - `TestHelloV4Refused`.
  - `TestSendBatchRelaysAndAcks`: the fake core returns OK+DUP → one ACK_BATCH with both.
  - `TestPongCarriesLastActionID`: Redis `qhead` = 9 → PONG `{last_action_id:9}`, no core call.
  - `TestPushRoutedToDevice`: a push envelope for bob/pc reaches only that socket.
  - `TestVerifyRelays`.
- [ ] **Step 2: Run** `go test -p 1 ./internal/cs/...`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cs): v5 gateway, PONG with last_action_id`

### Task 3.3: Go CLI (zcli) on the device queue

**Files:**
- Create: `backend/internal/client/application/verify.go`, `verify_test.go`
- Rewrite: `backend/internal/client/application/state.go`, `engine.go` (+ tests); `backend/internal/client/adapters/tcp/frames.go`, `conn.go`; `backend/internal/client/adapters/http/` (add `Pull`); `backend/internal/client/adapters/filesystem/state.go`; `backend/internal/client/adapters/terminal/repl.go` (`recall <conv> <server_id>`)

**Interfaces:**
- Produces (Go twin of Task 4.2; same rules, same test cases):
  ```go
  type Cursor struct { LastActionID int64; VerifyList []queue.Range }
  func (c *Cursor) Saw(ids ...int64)              // adds holes between LastActionID and a new max; removes saved ids from holes
  func (c Cursor) AckPoint() int64                 // VerifyList[0].From-1, or LastActionID
  func (c Cursor) Held() int64                     // LastActionID - AckPoint - holes
  func (c *Cursor) Verified(from, to int64)        // a PULL page / PUSH_MISS covered (from,to]: holes inside it are gone
  ```
  The state file holds `{lastActionId, verifyList, pending:[…]}` and no per-chat cursors. The CLI sends in batches of ≤ 12 with 1 batch per chat in flight; the retry schedule is in Global Constraints.

- [ ] **Step 1: Failing tests:**
  - `TestCursorHoles`: `Saw(1,2,5)` → Last 5, VerifyList [[3,4]], AckPoint 2, Held 1.
  - `TestCursorFill`: then `Saw(3,4)` → empty, AckPoint 5.
  - `TestCursorOldIDIgnored`: `Saw(1)` again changes nothing.
  - `TestCursorVerifiedClearsMissingFromServer`: `Verified(2,4)` with nothing saved (server has no 3,4: impossible without eviction; treat as verified) → empty.
  - Engine: `TestReconnectPullsFromAckPoint` (fake transport records `GET /pull?from_action_id=2`); `TestResendSameBatchOnTimeout`; `TestDupMarksSent`.
- [ ] **Step 2: Run** `go test ./internal/client/...`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(zcli): device-queue cursor and SEND_BATCH`

### Task 3.4: sim, load, e2e, architecture test, README

**Files:** `backend/internal/tools/sim/*`, `backend/internal/tools/load/*`, `backend/e2e/*`, `backend/internal/testenv/e2estack/e2estack.go`, `backend/internal/architecture/dependencies_test.go` + `legacy.json`, `backend/cmd/chat/*_test.go` that use seq, `backend/README.md`

- [ ] **Step 1: Rewrite the e2e first:**
  - `TestTwoUsersSendReceive` (bob gets alice's message by PUSH with action_id 1).
  - `TestDupSendSameServerID` (README demo 1).
  - `TestReconnectRecoversByPull` (demo 2: bob offline for 3 msgs → PULL brings action_ids 1..3).
  - `TestKillCoreMidFanout` (demo 3: core-1 killed holding a partition row → core-2 finishes, bob's ids have no hole).
- [ ] **Step 2: Run** `go test -p 1 ./e2e/...`. Expected: FAIL until the tools compile.
- [ ] **Step 3: Port sim/load** (device state = Cursor) and the architecture allow-list (drop `sequencer`, `ownership`, `leases`). Update the README: rewrite the three break-it demos, rewrite the ZL-M4/M6 frame tables, and remove the code-map rows for deleted files.
- [ ] **Step 4: Run** the whole module: `set -o pipefail; go vet ./... && go test -p 1 -race ./... 2>&1 | tail -40`. Expected: PASS, with no skipped integration packages (check the `-v` output for `SKIP` before claiming green).
- [ ] **Step 5: Commit** `feat(tools): sim, load and e2e on v5`. Open draft PR 3.

---

## PR 4 — `v2/4-client`: client stores, Engine cursor, inbound queue, send

### Task 4.1: TS protocol v5

**Files:** Modify `frontend/src/chat/adapters/server/frame.ts`, `protocol.ts`, `client-core.ts`; tests `frontend/tests/unit/chat/protocol*.test.ts`, `chat-client.test.ts`

**Interfaces:**
- Produces: the `FrameType` members as in Task 3.1. `PROTOCOL_VERSION = 5`. `ServerId = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)`, `ActionId` (same). zod schemas `WireMessage` (with `server_id`, `client_msg_id`), `QueueEntry`, `Push`, `PushMiss`, `AckBatch`, `SyncNeeded`, `Pong{last_action_id}`, `Receipt{conv_id,user,delivered_id,read_id}`, `SyncBatchResult`, `InboxResult{items:[{conv_id,last_server_id,read_id,unread}]}`, `PullPage{entries, has_more, last_action_id}` (HTTP). PONG now has a payload contract, so add it to `INBOUND`.

- [ ] **Step 1: Failing tests:** `parseInbound(Push, …)` accepts a msg entry and rejects `server_id: 2**53`; `AckBatch` with an unknown status → 'invalid'; HELLO is sent with `v: 5`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/protocol`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(client): v5 wire schemas`

### Task 4.2: Cursor module (verify_list)

**Files:** Create `frontend/src/chat/application/sync-cursor.ts`, `frontend/tests/unit/chat/sync-cursor.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Range = [from: number, to: number];
  export interface SyncCursor { lastActionId: number; verifyList: Range[] }
  export function saw(c: SyncCursor, ids: number[]): SyncCursor;          // pure
  export function verified(c: SyncCursor, from: number, to: number): SyncCursor; // (from, to] fetched from the server
  export function ackPoint(c: SyncCursor): number;
  export function held(c: SyncCursor): number;
  export const VERIFY_NOW_AT = 22, VERIFY_AFTER_MS = 30_000;
  ```
- [ ] **Step 1: Failing tests:** the same cases as `TestCursor*` in Task 3.3 (one table, copied), plus `ranges merge` (`saw` 1,2,6 then 9 → [[3,5],[7,8]]) and `never moves back` (`saw([])` and `saw` of old ids leave the cursor `toEqual` the input).
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/sync-cursor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(client): sync cursor with verify_list`

### Task 4.3: Client stores v7 / v5 + persistence contract

**Files:**
- Modify: `frontend/src/db/adapters/sqlite/schema.ts` (v7), `database.ts`, `queries.ts`, `reactions.ts` (re-key only)
- Modify: `frontend/src/chat/adapters/storage/indexeddb-schema.ts` (v5), `indexeddb-store.ts`, `dal-store.ts`
- Modify: `frontend/src/shared/ipc/dal.ts`, `frontend/src/shared/domain/chat-domain.ts`, `frontend/src/chat/application/persistence.ts`
- Tests: `frontend/tests/contract/chat-persistence/cases.ts`, `schema.test.ts`, `frontend/tests/unit/db/*`

**Interfaces:**
- Produces (SQLite v7 DDL, IDB mirrors it):
  ```sql
  messages (conv_id, client_msg_id TEXT NOT NULL, server_id INTEGER, sender, body_enc, ts REAL, attachment_enc, media_id,
    status INTEGER NOT NULL CHECK (status IN (0,1,2,3)), attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_param TEXT,
    reaction_rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, client_msg_id)) WITHOUT ROWID
  UNIQUE INDEX messages_server_id (conv_id, server_id) WHERE server_id IS NOT NULL
  INDEX messages_unsent (status, client_msg_id) WHERE status <> 0
  ```
  Drop `seq`, `server_msg_id`, `reacts_base_rev`, `conv_state`, `outbox`, IDB `convs`/`outbox`. `message_reacts` is keyed `(conv_id, server_id, user_id, react_key)`. AAD = `(conv_id, client_msg_id)`.
- Produces (domain + port):
  ```ts
  export interface StoredMessage { convId: number; clientMsgId: string; serverId: number | null; sender: string; body: string; ts: number;
    attachment?: StoredAttachment; status: 0 | 1 | 2 | 3; attempts: number; errorCode?: string; errorParam?: string }
  export interface InboundPage { messages: StoredMessage[]; cursor: SyncCursor }      // reacts added in Task 5.2
  export interface ChatPersistence {
    load(): Promise<{ cursor: SyncCursor; unsent: StoredMessage[]; receipts: Map<number, Map<string, { deliveredId: number; readId: number }>> }>;
    saveInbound(page: InboundPage): Promise<SaveResult>;            // 1 tx: rows ON CONFLICT DO NOTHING + my pending→sent by clientMsgId + cursor
    savePending(m: StoredMessage): Promise<SaveResult>;
    markSent(convId: number, clientMsgId: string, serverId: number, ts: number): Promise<SaveResult>;   // one UPDATE
    markAttempt(convId: number, clientMsgId: string, patch: { status?: 1 | 2 | 3; attempts?: number; errorCode?: string; errorParam?: string; mediaId?: string }): Promise<SaveResult>;
    discard(convId: number, clientMsgId: string): Promise<SaveResult>;
    saveReceipts(convId: number, rows: { userId: string; deliveredId?: number; readId?: number }[]): Promise<SaveResult>; // max-merge
    bumpEngineEpoch(): Promise<number>;
    flush(): Promise<void>;
  }
  ```
  `createPersistenceCoordinator` is deleted; the Engine's inbound queue (Task 4.4) orders writes instead. The DAL channels `dalAppendPage`/`dalSaveState`/`dalEventCursor`/`dalAdvanceEventCursor` are replaced by one channel per method above.

- [ ] **Step 1: Failing contract tests** in `cases.ts` (run against both SQLite and IDB):
  - `crash after save keeps cursor and row together`: `saveInbound` throws inside the tx (inject a failure after the rows) → neither rows nor cursor changed.
  - `dup server_id ignored, cursor still advances`.
  - `pull before ack marks the pending row sent`: a pending row c1, then an inbound row with `clientMsgId c1` from me → one row, `status 0`, `serverId` set.
  - `markSent is one row update` (row count before = after).
  - `unsent in client_msg_id order` (`load().unsent` sorted; failed rows included with status 3 but flagged for no auto-resend).
  - `receipts only go up`.
  - `older schema is wiped` (v6 file → v7 empty, `sync_cursor` = ('msgs', 0, '[]')).
- [ ] **Step 2: Run** `pnpm vitest run tests/contract/chat-persistence tests/unit/db`. Expected: FAIL.
- [ ] **Step 3: Implement** both stores.
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(client-db): v7/v5 stores, one row per message, cursor in the same tx`

### Task 4.4: Engine receive: inbound queue, verifier, PULL

**Files:**
- Create: `frontend/src/chat/application/inbound.ts`, `frontend/tests/unit/chat/inbound.test.ts`
- Modify: `frontend/src/chat/application/chat-engine.ts`, `engine.ts`, `frontend/src/chat/adapters/server/engine.ts`, `history.ts`, `frontend/src/chat/session-wiring.ts`, `browser-runtime.ts`, `runtime.ts`

**Interfaces:**
- Consumes: `SyncCursor` fns (4.2), `ChatPersistence.saveInbound` (4.3).
- Produces:
  ```ts
  export type ChatCommand =
    | { type: 'sendBatch'; convId: number; msgs: { clientMsgId: string; body: string; attachment?: { mediaId: string; name: string } }[] }
    | { type: 'verify'; ranges: Range[] } | { type: 'pull'; fromActionId: number }       // pull = HTTP
    | { type: 'read'; convId: number; upToId: number } | { type: 'deliveredBatch'; items: { convId: number; upToId: number }[] }
    | { type: 'syncBatch'; convId: number; beforeServerId: number } | { type: 'inbox' };
  export type ChatEvent =
    | { type: 'entries'; source: 'push' | 'pushMiss'; entries: QueueEntry[] }
    | { type: 'pullPage'; from: number; entries: QueueEntry[]; hasMore: boolean; lastActionId: number }
    | { type: 'pong'; lastActionId: number } | { type: 'syncNeeded' } | { type: 'evicted' }
    | { type: 'ackBatch'; convId: number; results: AckResult[] }
    | { type: 'receipt'; convId: number; user: string; deliveredId: number; readId: number }
    | { type: 'history'; convId: number; messages: StoredMessage[]; hasMore: boolean } | { type: 'inbox'; items: … };
  // inbound.ts
  export function createInbound(d: { save(p: InboundPage): Promise<SaveResult>; draw(ms: StoredMessage[]): void; cursor: SyncCursor;
    schedule(fn: () => void, ms: number): () => void; send(c: ChatCommand): void }): {
      entries(es: QueueEntry[], source: 'push' | 'pushMiss' | 'pull', pulled?: [from: number, to: number]): Promise<void>;
      pong(lastActionId: number): void; foreground(convId: number): void; beforeRead(): Promise<void>; cursor(): SyncCursor };
  ```
  Rules:
  - Batches are saved strictly in arrival order, one write at a time.
  - Draw runs in parallel with the save: draw first, then await the save.
  - The cursor in memory moves only after the save commits. A failed save leaves the cursor, keeps the bubble and retries the save with `STORE_RETRY_MS`.
  - Ids ≤ ack point or not in `verify_list` and ≤ last are dropped before the save.
  - Start/reconnect: PULL pages until `hasMore = false`, then one `deliveredBatch`, then live pushes are applied. Pushes that arrive during the PULL are saved at once too (diagram ⑤); the verifier is on only after the PULL (⑥).
  - `SYNC_NEEDED` → PULL. `evicted` → log `sync.evicted` and reload the open chats with `syncBatch`.

- [ ] **Step 1: Failing tests (fake timers):**
  - `same action_id from push, push_miss and pull saves once`.
  - `cursor never moves past a failed save` (`save` rejects once → `cursor()` unchanged; after the retry it moves).
  - `22 held ids → verify now` (22 pushes above one hole → one `verify` with that hole).
  - `held below 22 → verify after 30 s`.
  - `beforeRead verifies first` (a hole exists → `verify` sent and awaited before resolve).
  - `pong ahead of last → verify` (`pong(9)` with last 7 → `verify [[8,9]]`).
  - `reconnect pulls from ack point then sends one deliveredBatch`.
  - `save order = arrival order` (two batches, the first save slow → the second waits).
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/inbound.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `inbound.ts`. Remove from `engine.ts` the `convs`, `above`, `requestSync` and `recoverCursor` paths and the `skipped` dep.
- [ ] **Step 4: Run** `pnpm vitest run tests/unit/chat`. Expected: PASS. Tests asserting seq/SYNC must already be rewritten in Step 1 of this task.
- [ ] **Step 5: Commit** `feat(engine): inbound queue keyed by action_id, verifier, PULL`

### Task 4.5: Engine send queues + crash recovery

**Files:**
- Create: `frontend/src/chat/application/send-queue.ts`, `frontend/tests/unit/chat/send-queue.test.ts`
- Modify: `engine.ts`, `message-submission.ts`, `frontend/src/main/adapters/chat/chat-host.ts`, `frontend/src/shared/ipc/channels/chat.ts`, `frontend/src/shared/web-worker-protocol.ts`, `frontend/src/main/application/chat-session.ts`, `frontend/src/renderer/features/chat/adapters/web/worker-api.ts`

**Interfaces:**
- Produces:
  ```ts
  export const SEND_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const; export const MAX_ATTEMPTS = 5;
  export const ACK_TIMEOUT_MS = 10_000; export const BATCH_MAX_MSGS = 12; export const BATCH_MAX_BYTES = 64 * 1024;
  export function createSendQueues(d: { send(c: ChatCommand): void; persistence: Pick<ChatPersistence, 'markSent' | 'markAttempt'>;
    schedule(fn: () => void, ms: number): () => void; changed(convId: number): void }): {
      enqueue(m: StoredMessage): void; ack(convId: number, results: AckResult[]): void; inboundSent(clientMsgId: string, serverId: number): void;
      connected(): void; disconnected(): void; uploaded(id: string, mediaId: string): void; retry(id: string): void; discard(id: string): void };
  ```
  - Each chat has 1 batch in flight. A timeout resends the SAME batch (same ids, same order) and does `attempts + 1`.
  - Over `MAX_ATTEMPTS` → status 3. `REJECTED` → 3 with `errorCode`. `RATE_LIMITED` pauses that chat until `retry_after_ms`.
  - `OK`/`DUP` → `markSent`. An uploading row (status 2) holds its chat queue.
  - Crash recovery IPC (diagram): `ENGINE_READY {unsent}` (after `bumpEngineEpoch` + `load`) → the Page holds new sends → `RECONCILE_DONE` → resend in `client_msg_id` order. The Page counts the Engine dead after 3 missed heartbeats and restarts it.

- [ ] **Step 1: Failing tests:**
  - `13 messages → two batches, second after first ack`.
  - `chats don't block each other`.
  - `timeout resends the same batch` (same clientMsgIds, `attempts` 1).
  - `retry schedule 1-2-5-10-30 then failed`.
  - `rate limited pauses only that chat`.
  - `dup marks sent with old server id`.
  - `pull before ack marks the pending row sent` (`inboundSent` then the late ack → no second `markSent`).
  - `failed rows are never auto-resent on start`.
  - `engine restart: ENGINE_READY lists unsent, nothing sent before RECONCILE_DONE`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/send-queue.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Remove `devSeq`/`inc`/`WINDOW` from `engine.ts`.
- [ ] **Step 4: Run** `pnpm vitest run tests/unit/chat tests/contract`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): per-chat send batches, retry schedule, crash handshake`. Open draft PR 4.

---

## PR 5 — `v2/5-reactions`: reactions on the device queue (server + client)

### Task 5.1: Server REACT

**Files:**
- Rewrite: `backend/internal/domain/reaction/react.go` (+ test), `backend/internal/core/application/reaction/service.go`, `ports.go`, `memory.go`, `storetest.go`, `prune.go` (+ tests)
- Rewrite: `backend/internal/core/adapters/postgres/frames.go` → `reactions.go` (+ test)
- Modify: `proto/frames.go` (react payloads), the CS dispatch for `React`, `fanout` Drain (load `React` for `kind='react'`; targets include the sender device)

**Interfaces:**
- Produces:
  ```go
  type Op struct { ClientReactID string; ConvID, ServerID int64; ClientMsgID string; ReactKey string; Kind string /*add|remove|clear*/ }
  // reaction.Change: from Task 2.2
  func (s *Service) Apply(ctx, caller identity.Caller, ops []Op) []AckResult   // AckResult{ClientReactID string; Rev int64; Code string}
  ```
  Wire: `ReactMsg{ops:[{client_react_id, conv_id, server_id?, client_msg_id?, react_key, op}]}` → `ReactAckV2Msg{results:[{client_react_id, rev, code?}]}`. `ReactChangeMsg` = `Change` in snake_case.
  - A seen `(user, device, client_react_id)` → the stored rev, nothing written.
  - Otherwise, in one tx: lock the message, `reaction_revision + 1`, upsert/delete the `message_reactions` row, insert `reaction_changes`, insert `fanout_tasks(kind 'react', rev)`.
  - An unsent target is resolved by `client_msg_id`. An unknown target → code `unknown_message`.
  - The usage ranking and the RC-30 prune read `reaction_changes`.
- [ ] **Step 1: Failing tests:**
  - `TestReactEveryOpBumpsRev` (add then remove of the same key → revs 1,2 and 2 tasks).
  - `TestReactDedupeByClientReactID`.
  - `TestReactByClientMsgID`.
  - `TestReactFansOutToSenderDevice` (the sender's own device gets the `react` entry).
  - `TestClearWritesMarker` (`react_key = ''`, count 0).
  - `TestPruneReadsReactionChanges`.
- [ ] **Step 2: Run** `go test -p 1 ./internal/core/... ./internal/domain/reaction -run 'React|Clear|Prune'`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `go test -p 1 -race ./...`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): reactions on the device queue`

### Task 5.2: Client react store + apply

**Files:** Modify `frontend/src/db/adapters/sqlite/reactions.ts`, the IDB store, `react-rows.ts`, `reaction-storage.ts`, `persistence.ts` (`InboundPage.reacts`), `inbound.ts`; contract `reaction-storage.test.ts`

**Interfaces:**
- Produces: `InboundPage.reacts: ReactChange[]` with `ReactChange = { convId; serverId; rev; userId; reactKey; op: 'add'|'remove'|'clear'; count; clientReactId; device }`. The same tx applies only when `rev > messages.reaction_rev`, then sets `reaction_rev = rev`. A change for a message not stored yet is held in memory (bounded at 1000 changes / 10 min, then dropped with log `react.held_dropped`) and retried after each saved page. A skip where `rev ≤ reaction_rev` arriving from VERIFY/PULL logs `react.rev_skipped_late`.
- [ ] **Step 1: Failing contract tests:** `react applied with cursor in one tx`; `rev ≤ reaction_rev skipped`; `clear marker zeroes the member`; `react for unknown message held then applied`.
- [ ] **Step 2: Run** `pnpm vitest run tests/contract/chat-persistence tests/unit/reaction`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(client): react changes saved with the cursor`

### Task 5.3: Client react send (Reaction Sequence v2)

**Files:** Rewrite `frontend/src/chat/application/frames.ts` (send side), `frame-contract.ts`, `frame-store.ts`, `frontend/src/chat/adapters/server/frames-link.ts`, `frontend/src/chat/frames-wiring.ts`; tests under `frontend/tests/unit/reaction`

**Interfaces:**
- Produces:
  - Taps go in `localStorage` key `pending_react:<user>:<device>` as an ordered list `{clientReactId, convId, serverId|null, clientMsgId|null, reactKey, op}`. Every read/write is wrapped in try/catch.
  - The sendQueue flushes every 300 ms, ≤ 12 per chat. An ACK only removes the tap from the list (it writes nothing).
  - The overlay (my unanswered taps on top of DB counts) clears for a tap only after my own `react` entry with that `clientReactId` commits.
  - On start with `pending_react` non-empty: PULL first, draw the DB state, add no +1 for old taps, show "sending…", then resend the same ids in tap order.
  - `observeMessage/restore/addConversation` and every event-cursor API are removed.
- [ ] **Step 1: Failing tests:**
  - `resent tap after crash does not +2`.
  - `ack before event keeps overlay; event clears it`.
  - `event before ack clears overlay; late ack is a no-op`.
  - `flush 300 ms, 12 per chat`.
  - `tap on unsent message sends client_msg_id`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/reaction`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test:reaction`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(client): reaction taps per Reaction Sequence v2`. Open draft PR 5.

---

## PR 6 — `v2/6-ui`: order, receipts, unread, docs

### Task 6.1: Renderer on server_id

**Files:** `frontend/src/renderer/features/chat/presentation/utils/model.ts`, `thread/MessageRow.tsx`, `ConversationView.tsx`, `ChatBody.tsx`, `frontend/src/renderer/features/chat/application/conversation.ts`, `browser-chat.ts`, `frontend/src/renderer/features/chat/adapters/cache/cache-db.ts`, `frontend/src/db/adapters/sqlite/queries.ts` (`listMessages` by `server_id`, `beforeServerId`), `frontend/src/shared/ipc/channels/chat.ts`; tests `frontend/tests/unit/thread-items.test.ts`, component tests

**Interfaces:**
- Produces:
  - `rowKey(m) = 'c:' + clientMsgId` (every row now has one).
  - Order = `serverId` ascending, then unsent rows by `ts`.
  - Peer receipts `{ deliveredId, readId }`. "Seen/Delivered" under my last sent message compares its `serverId`.
  - Unread = count `serverId > readId`, shown as `99+` above 99.
  - READ fires debounced 300 ms after `inbound.beforeRead()`.
- [ ] **Step 1: Failing tests:** `order by server_id, unsent last by ts`; `order stable after reload` (the same rows from the DB in a different insert order → the same order); `unread caps at 99+`; `seen status by server_id`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit tests/component`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS (first full-green frontend gate).
- [ ] **Step 5: Commit** `feat(ui): order, receipts and unread by server_id`

### Task 6.2: e2e + docs

**Files:** `frontend/tests/e2e/*` (send/receive, reaction 2b, crash-resend), `docs/` architecture pages that name seq/SYNC, `backend/README.md` (if not done in 3.4)

- [ ] **Step 1: Write e2e:** `two users send and receive`, `own reaction comes back and clears overlay`, `kill engine mid-send → resent once`.
- [ ] **Step 2: Run** `cd frontend && rm -rf .vite out .run && pnpm e2e`. Expected: the new specs PASS; only the known `reaction/*` baseline may fail (list it).
- [ ] **Step 3: Update docs.** `grep -rnE '\bseq\b|SYNC_RESULT|event_seq' docs backend/README.md` must leave only historical notes.
- [ ] **Step 4: Live check** with the `run` skill: two clients, send, kill a core, reconnect.
- [ ] **Step 5: Commit** `docs+e2e: v2 device-queue sync`. Open draft PR 6. Mark nothing ready until asked.

---

## Spec coverage

| Spec | Task |
|---|---|
| §6.1 Snowflake, node claim | 2.1 |
| §6.2 schema, dedupe, fanout tables, receipts, E2EE rename | 2.2, 2.3, 2.6 |
| §6.2 HELLO registers device | 2.4, 3.2 |
| §6.3 send / fan-out / PULL / VERIFY / SYNC_NEEDED / PONG / SYNC_BATCH / receipts | 2.3, 2.5, 2.6, 3.2 |
| §6.3 reactions server | 5.1 |
| §6.4 client data | 4.3, 5.2 |
| §6.5 send / receive / verify_list / reconnect / crash / reactions / receipts | 4.2, 4.4, 4.5, 5.3, 6.1 |
| §6.6 wire | 3.1, 4.1 |
| §6.7 CLI, tools, README | 3.3, 3.4 |
| §7 edge cases (skew log, worker crash, rev skip log, save fail) | 2.5, 4.4, 5.2 |
| §8 testing | every task; e2e 3.4, 6.2 |
| Non-goal: EVICTED code + client handler only | 2.6, 4.4 |
