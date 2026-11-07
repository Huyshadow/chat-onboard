# ZL-M6 Hardening Implementation Plan

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every audit item (WP0–WP10), prove it with an end-to-end suite over every demo and drill, and check DeskFlow against the hardened server.

**Architecture:** Each task is one audit work package and ends in one commit. Wire changes are additive and keep DeskFlow (protocol v1) working (spec §2). New packages: `httpx`, `metrics`, `breaker`, `members`; new test tree `e2e/` behind build tag `e2e`.

**Tech Stack:** Go 1.26.10, pgx v5, go-redis v9, franz-go, Postgres 17, Redis 7, Kafka 4.1 (KRaft ×3).

**Spec:** `docs/superpowers/specs/2026-10-23-zl-m6-hardening.md` (decisions D1–D21); requirements and file:line evidence in `docs/superpowers/specs/2026-10-23-codebase-audit-handoff.md`.

## Global Constraints

- Gate before every commit: `go vet ./... && go test -p 1 -race ./...` with `CHAT_PG`, `CHAT_REDIS`, `CHAT_KAFKA` set; no `did NOT run` lines.
- Teaching comments: every new function says what, why, and which edge/node; every new test names the failure scenario it pins.
- Schema changes are appended to `migrations/001_init.sql` under a `-- … (ZL-M6)` header, idempotent.
- `sequencer.Partitions` stays 16; record key, `store.Append` step order and frame layout stay unchanged.
- DeskFlow wire limits (spec §2): ERROR `ref` only for a failed SEND; no new error code reaches a v1 session; code ≤ 64, ref ≤ 64, message ≤ 500 chars; SYNC page ≤ 200 messages.
- Commit messages: `type(scope): summary (ZL-M6 WPx)` plus the `Co-Authored-By` trailer.
- README: every WP updates its rows (reading order, edge map, patterns, known limits).

## Review Focus

1. A v1 socket (DeskFlow) gets a SYNC error → must stay ref-less, or DeskFlow's catch-up never restarts. Pinned in Task 3 (`TestSyncErrorHasConvNoRef`).
2. A v1 socket hits the rate limit → must get `retry`, never `rate_limited`. Pinned in Task 12 (`TestV1RateLimitedIsRetry`).
3. A byte-trimmed SYNC page to a client that only knows "200 rows means more" → zcli must use `more`; DeskFlow keeps asking while `last_seq > cursor`. Pinned in Task 2 (cs test) and Task 14 (DeskFlow lab).
4. Lease handover under concurrent sends → retries only, never a gap or duplicate seq. Pinned in Task 4 (`TestHandoverUnderLoad`).
5. Loopback default binds → DeskFlow dials `localhost`, which can resolve to `::1` first. Checked live in Task 14.

---

### Task 1 (WP0): Gate, toolchain, cheap security fixes

**Files:** `go.mod`/`go.sum`; create `internal/httpx/httpx.go` + `httpx_test.go`; modify `internal/router/router.go`, `internal/media/media.go`, `internal/cs/cs.go`, `cmd/chat/main.go`, `docker-compose.yml`, `scripts/demo.sh`, `migrations/001_init.sql`, `internal/testenv/testenv.go` (+`Eventually`), the four poll-helper call sites, `internal/bus/replay_test.go`, `internal/bus/pumps_test.go`, `.github/workflows/gate.yml`, README.

**Interfaces produced:**
- `httpx.NewClient(timeout time.Duration) *http.Client` (shared `Transport`: MaxIdleConnsPerHost 100, IdleConnTimeout 90s)
- `httpx.DecodeBody(r *http.Request, v any) error` (LimitReader `proto.MaxFrame`, rejects trailing data)
- `httpx.WriteJSON(w, status, v)`, `httpx.WriteErr(w, status, code, ref string)`
- `testenv.Eventually(t, timeout time.Duration, what string, cond func() bool)`
- `router.MaxClientID = 64`

- [ ] `go get go@1.26.10 golang.org/x/text@latest && go mod tidy`; `go install golang.org/x/vuln/cmd/govulncheck@latest`; `govulncheck ./...` reports no reachable vulns.
- [ ] Test `TestSyncBodyTooLarge`: POST 2 MiB JSON to `/sync`, `/read`, `/delivered` → 400. Fails first, then route all decodes through `httpx.DecodeBody`.
- [ ] Test `TestSendIDValidation`: `client_msg_id` of 65 bytes, `inc` of 65 bytes, `client_msg_id` containing NUL → 400 `bad_request`; 64 bytes → 200. Then extend `validSend`.
- [ ] `http.Server{ReadHeaderTimeout: 5s, IdleTimeout: 60s, MaxHeaderBytes: 64<<10}`; no `ReadTimeout`.
- [ ] Loopback defaults: core `--listen 127.0.0.1:8001`, CS `--listen 127.0.0.1:7001`, `--advertise` derives `http://<listen>` (a bare `:port` keeps `127.0.0.1`); compose `ports` prefixed `127.0.0.1:`; demo.sh passes `127.0.0.1:` addresses.
- [ ] Append `CREATE INDEX IF NOT EXISTS outbox_next_try ON outbox (next_try)` under `-- Sweeper index (ZL-M6)`.
- [ ] `testenv.Eventually` replaces `eventually`, `eventually45s`, `waitFor`, and the inline loop in `router/kafka_test.go`; `replay_test` uses the record timestamp of the second batch instead of `Sleep(1500ms)`; `pumps_test` waits with `Eventually` on the restart instead of `Sleep(150ms)`.
- [ ] `gofmt -w` (`state.go`, `media_test.go`); CI workflow runs the gate with Postgres, Redis and a 1-broker Kafka (`KAFKA_*` overrides for RF 1) and fails on `did NOT run`.
- [ ] README: Known limits (bind address, how to open it), Tests (govulncheck). Gate, commit `fix(security): body limits, server timeouts, loopback binds, id validation, toolchain (ZL-M6 WP0)`.

### Task 2 (WP1): Byte-budgeted SYNC pages

**Files:** `internal/proto/messages.go` (`SyncPageBytes = 512 << 10`, `SyncResultMsg.More bool "more,omitempty"`), `internal/router/router.go` (`pageByBytes(msgs []proto.Message, budget int) (kept []proto.Message, cut bool)`), `internal/cli/cli.go` (`onSyncResult` re-asks on `r.More`), `internal/cs/session.go` (warn on `ErrBadFrame`), tests in `router/sync_test.go` and `cs/sync_test.go`, README.

- [ ] Test `TestPageByBytes`: 200 messages of 4000 `"` → kept encodes ≤ 512 KiB, `cut`; one 30 KiB message with budget 1 KiB → kept 1.
- [ ] Test `TestQuoteHeavySyncOverSocket` (cs): append 200 messages of 4000 `"` into conv 1, a fresh v2 socket SYNCs from 0 until `more == false`: ≥ 2 pages, 200 messages, socket stays open, last page has receipts. Fails today (socket closed).
- [ ] Implement; `more = cut || len(rows) == SyncPageSize`; receipts only when `!more`.
- [ ] README: Known limits row, frames table note. Gate, commit `fix(sync): pages bounded by bytes as well as rows (ZL-M6 WP1)`.

### Task 3 (WP1b): Client and CS liveness

**Files:** `proto.ErrorMsg.ConvID int64 "conv_id,omitempty"`; `cs/cs.go` (relay sets ConvID for SYNC; HELLO_OK first; PING uses `Registry.Refresh`; `deliverLoop` on `ChannelWithSubscriptions`); `registry.Refresh(ctx, user, device, node) error`; `sequencer/lease.go` (`Fenced(ctx, p, epoch, seen)`, `dropIf(p, epoch) bool`); `router.go` call site; `cli.go` (`onFrame` handles `ConvID`).

- [ ] `TestSyncErrorHasConvNoRef` (cs): SYNC on conv 3 (not a member) → `ERROR{forbidden, conv_id 3, ref ""}`.
- [ ] `TestSyncErrorUnsticks` (cli fake CS): answer SYNC with `ERROR{retry, conv_id}`, then send a Gap DELIVER → a second SYNC arrives.
- [ ] `TestHelloOKIsFirstFrame` (cs): a goroutine publishes DELIVER envelopes for bob/pc to the CS channel in a loop; 50 dials each read HELLO_OK first.
- [ ] `TestFencedKeepsNewerEpoch` (sequencer): hold epoch E+2; `Fenced(p, E, seen)` leaves `Epoch(p) == E+2`.
- [ ] `TestLatePingDoesNotSteal` (registry): entry is cs-2; `Refresh(..., "cs-1")` leaves cs-2; `Unregister(..., "cs-1")` leaves cs-2; `Refresh` on a missing field creates it.
- [ ] `TestResubscribeClosesSessions` (cs): connected socket; `CLIENT KILL TYPE pubsub` on the test Redis → socket closed within 5s.
- [ ] README: reading order steps 4/5/11, Known limits (C2 is now fixed: drop its line if added). Gate, commit `fix(liveness): SYNC errors unstick, HELLO_OK first, epoch-safe fencing, PING refresh, resubscribe resync (ZL-M6 WP1b)`.

### Task 4 (WP2): Fair-share leases

**Files:** `sequencer/lease.go`, create `sequencer/peers.go`: `type Peer struct{Node, Addr, Mode string}`; `Leases.Mode string`; `(l *Leases) Heartbeat(ctx) error`; `LivePeers(ctx) ([]Peer, error)`; `target(n int) (floor, ceil int)`; `Tick` per D9; `Release` also removes the peer. `scripts/demo.sh` (core-3 on 8003, `status` prints counts), fix comment at `lease.go:123`, README demo 3.

- [ ] `TestThreeCoresConverge`: 3 `Leases` on one Redis tick in turn → counts 6/5/5 within 10 ticks; `TestSurvivorsTakeOver`: stop ticking one (and expire its peer entry) → 8/8; `TestRestartRebalances`: 16/0 → 8/8 after the second core joins.
- [ ] `TestHandoverUnderLoad` (router): two cores, 4 goroutines sending 50 messages each across a rebalance; final seqs per conv dense 1..N, no duplicate `client_msg_id`.
- [ ] Gate, commit `feat(lease): fair-share partitions with graceful handoff (ZL-M6 WP2)`.

### Task 5 (WP3): Operability baseline

**Files:** create `internal/metrics/metrics.go` (expvar: `sends` map by code, `fanout_inflight`, `fanout_ms_sum`/`fanout_count`, `partitions_owned` func, `outbox_size` func, `cs_sessions`, `cs_outbox_full`, `cs_maxconns_rejects`, `sync_pages_cut`, `pump_retries`, `delivery_retries`, `rate_limited`); `cmd/chat/main.go` (`/healthz`, `/readyz`, `/debug/vars`, `/debug/pprof/`, `slog.With("node","role")`); CS `--admin` flag; `scripts/demo.sh status` reads `/readyz`.

- [ ] `TestReadyz` (cmd/chat): handler with a Redis client on a closed port → 503 JSON `{"ok":false,"redis":"…"}`; with real infra → 200.
- [ ] `TestSendCounted`, `TestOutboxFullCounted` (cs): counter increments.
- [ ] README "Operating it" section, Health check + RED metrics rows. Gate, commit `feat(ops): health, readiness, expvar metrics, pprof, node-tagged logs (ZL-M6 WP3)`.

### Task 6 (WP4): Fan-out bulkhead and pipelining

**Files:** `router.go` (`Config.MaxFanouts`, `rt.background(f func(ctx)) bool` with closing guard), `fanout/fanout.go` (`targetsByNode`, two pipelines), `inbox` (`QueueBump(ctx, pipe, …)`, `QueueMarkRead`), `registry.QueueLookup(ctx, pipe, user) *redis.MapStringStringCmd`; create `fanout/fanout_test.go`, `relay/relay_test.go`.

- [ ] `TestDeliverRoundTrips`: 1,000 members, a `redis.Hook` counts ≤ 2 pipeline execs and 0 single commands.
- [ ] `TestDeliverTargets`: sender's other device yes, sender's own device no, envelope grouped per node, sender MarkRead.
- [ ] `TestFanoutSpillsWhenFull` (router): `MaxFanouts: 1`, a blocked fan-out → second send ACKs, outbox row stays for the sweeper.
- [ ] `TestSweeperBacksOffFailingRow` (relay).
- [ ] README step 9 question, Bulkhead row, Known limits. Gate, commit `perf(fanout): two pipelined round trips, bounded background fan-outs (ZL-M6 WP4)`.

### Task 7 (WP5): Circuit breaker and connection reuse

**Files:** create `internal/breaker/breaker.go` (`New(failures int, cooldown time.Duration, now func() time.Time) *Breaker`; `Allow() bool`, `Success()`, `Failure()`; `Set.For(key) *Breaker`), `cs.call`, `router.forward`, `cs.Config.CallTimeout`.

- [ ] `TestBreakerStates` (fake clock): 3 failures → open; Allow false; after cooldown exactly one Allow true; success closes, failure reopens.
- [ ] `TestCallSkipsHangingCore` (cs): cores [hanging, good], CallTimeout 200ms → after 3 failures a call returns in < 10 ms from the good core, and after the cooldown the hanging core gets exactly one probe.
- [ ] README freeze demo, pattern row, reading-order step 2. Gate, commit `feat(breaker): circuit breaker on CS→core and core→core calls (ZL-M6 WP5)`.

### Task 8 (WP6): Config, mode and identity guards

**Files:** `proto/envelope.go` (moved `Envelope`, `Target`, `Channel`, headers); `cs` drops `router`/`fanout` imports; `store.Store.SkipNotify`; `store.PartitionCount(ctx)`; `main.go` guards.

- [ ] `TestDuplicateCoreRefused`, `TestMixedModeRefused` (sequencer `Claim`), `TestDuplicateCSRefused` (cs NUMSUB), `TestChaosFlagWrongMode` + `TestPartitionCountChecked` (cmd/chat `validateCore`).
- [ ] README "Switching modes" (enforced), Known limits L1 + L2. Gate, commit `feat(guards): refuse duplicate nodes, mixed bus modes, wrong chaos flags (ZL-M6 WP6)`.

### Task 9 (WP7): Shutdown correctness

**Files:** `main.go` (lease loop on its own context, cancelled after `rt.Wait`; `Release` with 2s deadline; `CHAT_REDIS_DB`), `router.Wait` sets closing, `cs.Serve` waits for sessions.

- [ ] `TestCoreDrainKeepsLeases` (cmd/chat, in-process `runCore` on test DB/Redis DB 1): a chunk PUT trickles for 4s across the shutdown; leases still ours at 3.5s; released at the end.
- [ ] `TestCSShutdownCleansRegistry`.
- [ ] README Graceful drain row, step 12. Gate, commit `fix(shutdown): leases renew through the drain, CS cleans up before exit (ZL-M6 WP7)`.

### Task 10 (WP8): Membership cache

**Files:** create `internal/members/members.go` (`New(st *store.Store, ttl time.Duration) *Cache`; `Members`, `IsMember`, `Invalidate`, `Listen(ctx, onReady)`); trigger SQL; router/fanout/bus wiring.

- [ ] `TestAddedMemberAuthorised` (notify), `TestStaleWithinTTLWithoutListener`, `TestRemovedMemberStopsReceiving`.
- [ ] README row, demo, Known limits (stale window). Gate, commit `feat(members): cached membership with NOTIFY invalidation (ZL-M6 WP8)`.

### Task 11 (WP9): Code tidy

D1–D4, D10–D12, Q1 (`statusFor`), Q2 (`convFlight`), Q6, Q8, Q10. Pure moves first; existing tests are the net. Gate, commit `refactor: one column list, statusFor, convFlight, unexport internals (ZL-M6 WP9)`.

### Task 12 (WP10): Per-device rate limiting

**Files:** create `cs/ratelimit.go` (token bucket 20/s burst 40, `cs.Config.SendRate/SendBurst`), `proto` (`CodeRateLimited`, `ErrorMsg.RetryAfterMs`), `cs/compat.go` (`errorForV1`), `cli.go`.

- [ ] `TestRateLimitedKeepsOrder` (cs+core, rate 50/s burst 10, zcli-like burst of 100 → all commit, dev_seq dense); `TestV1RateLimitedIsRetry`.
- [ ] README pattern row, Known limits. Gate, commit `feat(cs): per-device send rate limit (ZL-M6 WP10)`.

### Task 13: End-to-end suite (all demos and drills)

**Files:** create `e2e/harness_test.go` (build tag `e2e`: build binary, `chat_e2e` DB, Redis DB 2, prefix `e2e.`, ports 17001/17002 CS, 18001–18003 core, process control, zcli driver with `expect(regexp, timeout)`), `e2e/direct_test.go` (demos 1–9 + ZL-M6 scenarios), `e2e/kafka_test.go` (drills 1–9), `scripts/e2e.sh` (runs in background, writes `.run/e2e.log`).

- [ ] Every README demo and drill has a test named after it; long ones (drill 6: 45s session timeout, drill 8: compaction) are included.
- [ ] Run in the background; all pass. Commit `test(e2e): every demo and drill against real processes (ZL-M6)`.

### Task 14: DeskFlow integration check

**Files (DeskFlow repo, left uncommitted):** `tests/lab/chat-live.lab.ts`.

- [ ] DeskFlow's real `client.ts` + engine against a live stack: v1 HELLO, INBOX→SYNC across byte-cut pages (200 quote-heavy messages), send→ACK, DELIVER from zcli, recall shown as v1 text, ref-less SYNC error restarts catch-up, rate limit → retry not failed, `localhost` dial.
- [ ] Report results; no commit in DeskFlow.

### Task 15: Final whole-branch review

- [ ] One review on the most capable model over `git diff 0f7c678..HEAD`; fix confirmed findings; update the memory pointer.
