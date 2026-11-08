# ZL-M1 Tiny Chat Backend Implementation Plan

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A small Go backend (CS + core + CLI) on Postgres + Redis that makes the Chat artifact's §2 message path runnable and breakable, with a wire protocol DeskFlow will code against.

**Architecture:** One binary `chat` with roles `migrate | cs | core | cli`. CS holds TCP sockets and calls core over HTTP; core authorizes, routes to the partition owner, sequences + persists in Postgres under a Redis lease with Postgres epoch fencing, then fans out via Redis pub/sub (one channel per CS node) and writes inbox pointers.

**Tech Stack:** Go 1.26, pgx/v5 v5.11.0, go-redis/v9 v9.22.0, google/uuid v1.6.0 (UUIDv7), Postgres 17, Redis 7, docker compose.

**Spec:** `docs/superpowers/specs/2026-10-04-backend-design.md`

## Global Constraints

- Every function carries a teaching comment: what, why, and which artifact node/edge (user request; repo-local override of the global no-comment rule).
- Frame = `[4-byte BE length][1-byte type][JSON]`, length = 1 + len(payload), max 1 MiB.
- HELLO `{v:1,user,device}` → `HELLO_OK {node}`. `ts` = Unix ms. ids are strings.
- 16 sequencer partitions, `p = conv_id % 16`; lease PX 3000 renewed every 1s.
- Persist before ACK. Dedupe key `(sender_device, client_msg_id)`, durable in Postgres.
- Read cursor only moves forward (Lua max). Inbox stores pointers, never payloads.
- Compose ports 55432 (Postgres) and 56379 (Redis) — 5432/6379 are taken on Huy's machine.
- Integration tests skip unless `CHAT_PG` and `CHAT_REDIS` are set; run with `go test -p 1 ./...`.
- Verification = `go vet ./...` + `go test -p 1 ./...`. No E2E automation (DeskFlow working mode).

## Review Focus

1. Client retries a SEND after the ACK was lost → same seq, no second row, no second DELIVER. (Task 3 dedupe test, Task 5 router test.)
2. An old owner writes after its lease moved → rejected by epoch fencing, never two messages with one seq. (Task 3 fencing test.)
3. 50 concurrent SENDs in one conv → seq exactly 1..50. (Task 4 test.)
4. A malicious/garbage frame length (0 or > 1 MiB) → connection closed before allocating. (Task 1 test.)
5. A READ for an older seq arriving after a newer one → cursor stays at the newer value. (Task 2 test.)

---

### Task 1: Frame protocol + compose + migrations

**Files:** Create `docker-compose.yml`, `migrations/001_init.sql`, `migrations/embed.go`, `internal/proto/frame.go`, `internal/proto/messages.go`, `internal/proto/frame_test.go`, `internal/testenv/testenv.go`.

**Produces:** `proto.Type` consts `Hello..Error`; `proto.WriteFrame(w io.Writer, t Type, v any) error`; `proto.ReadFrame(r io.Reader) (Type, []byte, error)`; `proto.ErrBadFrame`; `proto.MaxFrame`; message structs `HelloMsg, HelloOKMsg, SendMsg, AckMsg, Message, ReadMsg, SyncMsg, SyncResultMsg, InboxItem, InboxResultMsg, ErrorMsg`; `migrations.SQL string`; `testenv.Postgres(t) *pgxpool.Pool`, `testenv.Redis(t) *redis.Client` (skip if env unset, reset state).

- [ ] Write `frame_test.go`: round-trip SendMsg; `Read` of a header claiming 0 and `MaxFrame+1` returns `ErrBadFrame`; `Write` of a >1 MiB body returns `ErrBadFrame`.
- [ ] Run `go test ./internal/proto/` → FAIL (undefined).
- [ ] Implement frame.go/messages.go, compose (postgres:17 on 55432 user/pass/db `chat`, redis:7 on 56379), SQL (tables from spec + seed + 16 partition_epoch rows), embed.
- [ ] `go test ./internal/proto/` → PASS. `docker compose up -d`.
- [ ] Commit `feat(proto): frame codec, schema, compose`.

### Task 2: Registry + Inbox (Redis)

**Files:** Create `internal/registry/registry.go`, `internal/inbox/inbox.go`, `internal/inbox/inbox_test.go`, `internal/registry/registry_test.go`.

**Produces:** `registry.New(*redis.Client) *Registry`; `Register(ctx,user,device,node) error`; `Unregister(ctx,user,device,node) error` (only deletes if still pointing at `node`); `Lookup(ctx,user) ([]Session, error)`; `Session{Device,Node}`; `registry.TTL = 30s`. `inbox.New(*redis.Client) *Inbox`; `Bump(ctx,user,convID,seq,ts int64) error`; `MarkRead(ctx,user,convID,seq int64) error`; `List(ctx,user string, limit int) ([]proto.InboxItem, error)`.

- [ ] Tests: MarkRead 10 then 5 → List shows read_seq 10; Bump seq 7 then 3 → last_seq 7, unread = last−read; Unregister from a stale node leaves the newer node's entry.
- [ ] Run with env set → FAIL. Implement (Lua max scripts, `ZADD GT`, hash-tag keys `{user}`). → PASS.
- [ ] Commit `feat: session registry and inbox/cursor store`.

### Task 3: Store (Postgres): dedupe + fencing

**Files:** Create `internal/store/store.go`, `internal/store/store_test.go`.

**Produces:** `store.Open(ctx,url) (*Store, error)`; `Migrate(ctx) error`; `IsMember(ctx,convID,user) (bool,error)`; `Members(ctx,convID) ([]string,error)`; `MaxSeq(ctx,convID) (int64,error)`; `Append(ctx, NewMessage) (proto.Message, bool /*dup*/, error)`; `Range(ctx,convID,fromSeq int64, limit int) ([]proto.Message,error)`; `store.ErrFenced`; `NewMessage{ConvID,Seq,Epoch int64; Partition int; SenderUser,SenderDevice,ClientMsgID,Body string}`.

- [ ] Tests: Append same (device, client id) twice → second returns dup=true with the first seq, one row; Append epoch 2 then epoch 1 on the same partition → `ErrFenced`; Range from 0 returns ascending seq.
- [ ] FAIL → implement tx: dedupe SELECT → `UPDATE partition_epoch … WHERE epoch <= $e` (0 rows = fenced) → INSERT with UUIDv7 → commit. → PASS.
- [ ] Commit `feat(store): durable dedupe and epoch fencing`.

### Task 4: Sequencer + leases

**Files:** Create `internal/sequencer/sequencer.go`, `internal/sequencer/lease.go`, `internal/sequencer/sequencer_test.go`, `internal/sequencer/lease_test.go`.

**Produces:** `sequencer.Partitions = 16`; `PartitionOf(convID int64) int`; `sequencer.New(*store.Store) *Sequencer`; `Append(ctx, epoch int64, Input) (proto.Message, bool, error)`; `Forget(p int)`; `Input{ConvID int64; SenderUser,SenderDevice,ClientMsgID,Body string}`. `NewLeases(rdb, node, addr string, onLost func(int)) *Leases`; `Run(ctx)`; `Tick(ctx)`; `TryAcquire(ctx,p) (int64,bool,error)`; `Epoch(p) (int64,bool)`; `Owner(ctx,p) (Owner,bool,error)`; `Release(ctx)`; `Owner{Node,Addr string; Epoch int64}`.

- [ ] Tests: 50 goroutines Append to conv 1 with epoch 1 → seqs are exactly {1..50}; two Leases on one Redis, A.Tick acquires all 16, B.Tick acquires none; A.Release then B.Tick acquires all with a larger epoch.
- [ ] FAIL → implement (per-conv mutex, lazy MaxSeq load, reset on error; Lua acquire = `if not EXISTS then INCR epoch; SET PX`; Lua renew/release compare value). → PASS.
- [ ] Commit `feat(sequencer): owner-per-partition seq allocation with leases`.

### Task 5: Fan-out + Router (core HTTP)

**Files:** Create `internal/fanout/fanout.go`, `internal/router/router.go`, `internal/router/router_test.go`.

**Produces:** `fanout.Channel(node) string`; `fanout.Envelope{Targets []Target; Msg proto.Message}`; `Target{User,Device}`; `fanout.New(st, reg, ib, rdb) *Fanout`; `Deliver(ctx, proto.Message) error`. `router.New(Config) *Router`, `Config{Node,Addr; Store; Seq; Leases; Fanout; Inbox}`; `Handler() http.Handler` serving POST `/send /read /sync /inbox`; headers `X-Chat-User`, `X-Chat-Device`, `X-Chat-Forwarded`; error body `proto.ErrorMsg` with codes `forbidden | retry | bad_request`.

- [ ] Tests (httptest, one core): non-member /send → 403 forbidden; member /send twice with same client id → same seq; subscriber on `cs:n1` with bob registered on n1 receives exactly one envelope targeting bob; /sync from 0 returns the message; /inbox for bob shows unread 1.
- [ ] FAIL → implement. → PASS.
- [ ] Commit `feat(core): router, fan-out by CS node, inbox pointers`.

### Task 6: Connection Server

**Files:** Create `internal/cs/cs.go`, `internal/cs/cs_test.go`.

**Produces:** `cs.New(Config) *Server`, `Config{Node string; Cores []string; Registry; Redis}`; `Serve(ctx, net.Listener) error`.

- [ ] Test: start core (httptest) + CS on a 127.0.0.1:0 listener; alice and bob dial, HELLO → HELLO_OK{node}; alice SEND → ACK seq 1; bob reads DELIVER seq 1; a frame with length 0 closes the connection.
- [ ] FAIL → implement (per-session write mutex + 5s write deadline, read deadline 30s, replace older session for the same device, round-robin cores with failover). → PASS.
- [ ] Commit `feat(cs): connection server`.

### Task 7: CLI + main + demo + README + learning doc

**Files:** Create `internal/cli/cli.go`, `internal/cli/state.go`, `internal/cli/state_test.go`, `cmd/chat/main.go`, `scripts/demo.sh`, `README.md`; in `SRC/learning/chat/`: `ZL-M1.md`, `HANDOFF.md`.

- [ ] Test `state_test.go`: `Apply` with seq = cursor+1 advances; seq ≤ cursor reports duplicate; seq > cursor+1 reports gap; Save/Load round-trip.
- [ ] Implement CLI (commands `send/resend/read/inbox/sync/quit`, backoff 1s→16s with jitter, gap → SYNC, auto-resend pending on reconnect), main roles, demo script, README with edge map ①–⑭ and the 3 demos.
- [ ] Manual smoke: `scripts/demo.sh`, alice ↔ bob exchange one message (by hand, not automated).
- [ ] `go vet ./... && go test -p 1 ./...` → PASS. Commit `feat: zcli, main, demo, docs`.
