# Codebase audit and handoff (2026-10-23)

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **Status (2026-10-23): implemented as ZL-M6.** Every work package WP0–WP10 below is done, one commit each,
> following `docs/superpowers/specs/2026-10-23-zl-m6-hardening.md` (which records where the fixes deviate from
> the suggestions here, notably C1 and C2 for DeskFlow compatibility) and
> `docs/superpowers/plans/2026-10-23-zl-m6-hardening.md`. The e2e suite (`scripts/e2e.sh`) runs every demo and
> drill against real processes. This document stays as the record of what was found.

Audience: the next agent (Claude Opus 5.5 in Claude Code) that will enhance this repo.
Scope: the whole codebase at commit `0f7c678` (ZL-M5 complete), scanned for security, performance,
correctness, architecture, duplication, simplification, design patterns and technical debt.
Method: full read of every non-test Go file (~7,100 lines), `go vet`, `govulncheck`, `go list -m -u`,
one verified-by-computation finding (SYNC page size), plus three independent review passes
(correctness, duplication/simplification, architecture/patterns) whose confirmed results are merged
below. Nothing in the code was changed by this audit.

## 0. Read this first

- `CLAUDE.md` is the contract: one binary, 16 fixed partitions, one idempotent migration file,
  comments are part of the product, tests hit real Postgres/Redis/Kafka with no mocks, README is the
  learning material and must be updated with every behaviour change.
- The gate before any commit or "done" claim:

  ```bash
  docker compose --profile kafka up -d --wait
  export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379
  export CHAT_KAFKA=localhost:59092,localhost:59093,localhost:59094
  go vet ./... && go test -p 1 -race ./...
  ```

  Integration tests **skip** when an env var is missing. A green run without `CHAT_KAFKA` did not run
  the Kafka tests. Check for skips before claiming green.
- Work in milestones. Every milestone so far has a spec in `docs/superpowers/specs/` and a plan in
  `docs/superpowers/plans/`. Write a ZL-M6 spec and plan from section 9 before touching code, and
  use the superpowers brainstorming → writing-plans → executing flow the repo already follows.
- Do not change: `sequencer.Partitions` (16), the record key format (conv id as 8 big-endian bytes),
  the step order inside `store.Append`, the shutdown order in `cmd/chat/main.go`, the wire frame
  layout, or the "schema changes are appended to `migrations/001_init.sql`" rule.

## 1. Scorecard

| Dimension | State | Headline |
|---|---|---|
| Security | needs work | one availability bug, three cheap hardening gaps, toolchain vulns |
| Performance | fine for demo | serial Redis fan-out, default HTTP transports, 7-RTT append |
| Correctness | strong core, edges to fix | see §4 |
| Architecture | clean packages | greedy leases, no ops endpoints, mode switch in main |
| Duplication | low | a dozen small copies, one struct-copy chain |
| Tests | good breadth | `fanout` and `relay` untested directly, no CI |
| Dependencies | behind | Go 1.26.1 and x/text carry known vulns |
| Docs | excellent | README pattern catalogue is the asset to keep in sync |

Priority scoring below follows the tech-debt skill: **P = (Impact + Risk) × (6 − Effort)**, each on 1–5.

## 2. Security findings

| # | Finding | Where | Sev | I | R | E | P |
|---|---|---|---|---|---|---|---|
| S1 | SYNC page can exceed the 1 MiB frame cap → CS closes the socket → client re-SYNCs the same page forever (permanent lockout of a conversation for every member who must catch up) | `internal/router/router.go:437`, `internal/proto/messages.go:136`, `internal/cs/session.go:64` | High | 5 | 5 | 2 | 40 |
| S2 | READ/DELIVERED/SYNC bodies decoded with no `io.LimitReader` (SEND has one); `json.Decoder` buffers the whole value → memory DoS on the core port | `router.go:349`, `router.go:430` | Med | 3 | 4 | 1 | 35 |
| S3 | `http.Server` has no `ReadHeaderTimeout` / `IdleTimeout` / `MaxHeaderBytes`; `/media/*` is client-facing since ZL-M3 (slowloris, idle-socket pile-up) | `cmd/chat/main.go:175` | Med | 3 | 4 | 1 | 35 |
| S4 | Core, CS, Postgres (chat/chat), Redis (no password), Kafka and kafka-ui all bind `0.0.0.0`; the router comment assumes only the CS can reach the core | `main.go:120`, `main.go:231`, `docker-compose.yml` `ports:` | Med | 3 | 4 | 1 | 35 |
| S5 | `client_msg_id` and `inc` have no length/NUL validation → btree index-row-size or NUL error → 500 "retry" → client resends forever (same class as the fixed file-name bug, review 3 #2) | `router.go:132` (`validSend`) | Low | 2 | 3 | 1 | 25 |
| S6 | Go 1.26.1 stdlib: 28 reachable vulns (net/http, crypto/tls, crypto/x509, net/textproto, net/url); `golang.org/x/text` v0.29.0 (two reachable via pgx) | `go.mod` | Low | 2 | 3 | 1 | 25 |
| S7 | No rate limiting anywhere; a client can burst unlimited SENDs (7 PG round trips + fan-out each) | `router.handleSend`, `cs.dispatch` | Low | 2 | 3 | 3 | 15 |

S1 verified: a page of 200 messages whose bodies are 4000 `"` characters encodes to 1,629,731 bytes;
4000 `<` or control characters encode to 4,829,731 bytes (JSON escaping inflates up to 6×). Plain
ASCII stays at 829,731 bytes, which is why the demos never hit it.

Fixes (smallest first):
- S1: in `handleSync`, page by encoded bytes: append messages until the encoded page would exceed a
  budget (e.g. 512 KiB), then stop and let the client ask again. Keep `SyncPageSize` as the row cap.
  Add a test that stores 200 quote-heavy messages and proves one SYNC round trip over a real CS socket
  succeeds. Document in README "Known limits" that a page is bounded by bytes and rows.
- S2: wrap the body in `io.LimitReader(r.Body, proto.MaxFrame)` in `cursorRequest` and `handleSync`,
  or add a tiny `decodeBody(r, &in, limit)` helper used by all four handlers.
- S3: `&http.Server{ReadHeaderTimeout: 5s, IdleTimeout: 60s, MaxHeaderBytes: 64 << 10}`. Chunk PUTs
  stream for a while, so do not set `ReadTimeout`.
- S4: default `--listen 127.0.0.1:8001` / `127.0.0.1:7001`, and `127.0.0.1:55432:5432` etc. in
  compose. Keep the demo on loopback; document how to open it deliberately.
- S5: `len(ClientMsgID) <= 64 && len(Inc) <= 64`, no NUL, in `validSend`; 400 `bad_request`.
- S6: `go get go@1.26.10 golang.org/x/text@latest && go mod tidy`; rerun `govulncheck ./...`.

## 3. Performance findings

| # | Finding | Where | I | R | E | P |
|---|---|---|---|---|---|---|
| P1 | `Fanout.Deliver` does 3 sequential Redis round trips per member (ZADD, EVALSHA, HGETALL) then one PUBLISH per node; a 1,000-member group = ~3,000 serial RTTs per message | `internal/fanout/fanout.go:78-91` | 4 | 3 | 2 | 28 |
| P2 | CS→core and core→core `http.Client` use the default transport (`MaxIdleConnsPerHost` = 2): connection churn and TIME_WAIT under bursts | `internal/cs/cs.go:83`, `internal/router/router.go:96` | 3 | 2 | 1 | 25 |
| P3 | `store.Append` is 7 round trips per message (dedupe SELECT, dev_seq MAX, epoch UPDATE, INSERT, outbox INSERT, pg_notify, COMMIT) | `internal/store/store.go:162-256` | 3 | 1 | 3 | 12 |
| P4 | Sequencer `convs` map and the delivery handler's `lastSeq` map never evict (only on lease loss / reassignment) | `internal/sequencer/sequencer.go:69`, `internal/bus/consumer.go:38` | 2 | 2 | 2 | 16 |
| P5 | Background fan-out goroutines are unbounded (`rt.bg.Go` per ACK); 10k sends = 10k concurrent Redis fan-outs | `router.go:272` | 2 | 3 | 2 | 20 |
| P6 | Forwarded SENDs repeat `IsMember` + `Media` + `CanReadMedia` on both the receiving and the owning core (documented as deliberate) | `router.go:153-169` | 1 | 1 | 2 | 8 |
| P7 | Outbox sweeper query has no index on `(next_try, created_at)`; full scan of `outbox` every second per core (harmless while the table is tiny, grows during a Redis outage) | `store.go:346-355`, `migrations/001_init.sql` | 1 | 2 | 1 | 15 |

Fixes:
- P1: one `rdb.Pipeline()` per message: queue every member's ZADD + script + HGETALL, `Exec` once,
  then group by node. Keep `Bump` max-merge semantics. Test: members × ops ≤ 2 Redis commands wall
  time, or simply assert the pipeline is used with a `redis.Hook` counting round trips.
- P2: a shared `&http.Transport{MaxIdleConnsPerHost: 100, IdleConnTimeout: 90s}` for both clients.
- P3: optional; `pgx.Batch` for the dedupe SELECT + dev_seq MAX (two reads) keeps the write order
  intact. Only do this if a benchmark is added; it is not worth muddying the teaching sequence otherwise.
- P4: evict `convState` after N minutes idle, or cap the map (LRU); same for `lastSeq`.
- P5: a `semaphore` (x/sync or a buffered channel) of ~256 around `Fanout.Deliver` in `startFanout`.
- P7: `CREATE INDEX IF NOT EXISTS outbox_next_try ON outbox (next_try)` appended with a `-- (ZL-M6)` header.

## 4. Correctness findings

_(merged from the correctness review pass; see §4a for items checked and ruled out)_

The safety core holds: seq uniqueness and density across handover, fencing, dedupe-before-dev_seq,
recall rules and locks, sweeper-vs-fast-path, Kafka producer fencing and consumer commit discipline all
survived adversarial tracing (see §4a). The real bugs are **liveness** and **stuck-state** bugs at
the client and CS edges. None is high severity; C1 is the one users will actually hit.

| # | Finding | Where | Sev | Conf | I | R | E | P |
|---|---|---|---|---|---|---|---|---|
| C1 | **A SYNC answered with ERROR leaves `syncing[conv]` stuck.** `requestSync` sets the flag; only `onSyncResult` clears it; an ERROR with empty `Ref` returns early in `onFrame`; the CS sets `ref` only for SENDs, so a SYNC error always has `Ref == ""`; `handleSync` answers 503 on an `IsMember`/`Range` failure (and 403 on authorize). After one failed SYNC on a healthy socket, every later `requestSync(conv)` returns false, every Gap DELIVER is silently dropped, and the device stops seeing that conversation until it happens to reconnect. | `cli.go:558-573,586,295-297`, `cs.go:218-237`, `router.go:434-441` | Med | confirmed | 4 | 4 | 1 | 40 |
| C2 | **A silent Redis resubscribe on the CS loses DELIVERs with no repair.** go-redis auto-reconnects and resubscribes without telling `deliverLoop`; meanwhile PUBLISH reaches 0 subscribers but `.Err()` is nil, so the outbox row is deleted (direct) or the offset committed (kafka). Sockets stay open, so nobody SYNCs; the last message of each active conversation stays invisible until the next one shows a gap. | `cs.go:130-155`, `fanout.go:108` | Med | plausible (go-redis v9.22 reconnect behaviour not re-verified) | 3 | 4 | 2 | 28 |
| C3 | **A DELIVER or RECEIPT can reach the client before HELLO_OK.** `handle` starts `writeLoop`, calls `add(sess)`, then `Register` (a Redis round trip), then enqueues HELLO_OK. Once `add` ran, `deliverLoop` can enqueue for this device (a fan-out that read the registry just after HSET, or a same-CS reconnect whose old entry is still there). The client requires the first frame to be HELLO_OK and drops the connection; it heals after a backoff reconnect, so this is churn, not loss. | `cs.go:172-179`, `cli.go:153-159` | Low | confirmed | 2 | 2 | 1 | 20 |
| C4 | **Lease bookkeeping is keyed by partition, not epoch.** `Fenced` drops whatever epoch is held *now* and deletes the Redis lease if it matches, not the epoch the fenced write used; `drop` deletes `held[p]` unconditionally. A request that read epoch E and stalled while p moved to core B (E+1) and back (E+2) is fenced and then throws away the valid E+2 lease; the router then answers `retry` for p until the TTL. Narrow window, no safety impact. | `lease.go:150-153,186-193`, `router.go:230-236` | Low | confirmed | 2 | 2 | 2 | 16 |
| C5 | **A late PING from a dead socket can repoint the registry at the old CS, and that socket's cleanup then deletes the entry.** PING always calls `Register`; a PING buffered behind a slow SEND on cs-1 lands after the device moved to cs-2, sets `device → cs-1`, then cs-1's `remove()` (still current there) deletes it. The device on cs-2 gets no pushes until its next PING. | `cs.go:197-199,337-351` | Low | plausible | 2 | 2 | 2 | 16 |

Fixes:
- C1: clear `syncing[conv]` on any ERROR whose request was a SYNC. Simplest: have the CS echo a
  `ref` for SYNC errors too (e.g. `"sync:<conv>"`), or add `ConvID` to `ErrorMsg`; then
  `onFrame` clears the flag and schedules a retry with backoff. Also clear it on `write` failure
  paths already handled. Test: a SYNC that gets `ERROR{retry}` followed by a Gap DELIVER must
  trigger a second SYNC. (Neither `TestOneSyncInFlight` nor `TestSyncSkipsLogHole` covers the error path.)
- C2: on resubscribe (go-redis exposes `*redis.Subscription` messages on the channel, or wrap with
  `sub.Receive` in a loop), close every session on that CS so clients reconnect and SYNC; or treat a
  PUBLISH receiver count of 0 as a delivery failure so the outbox row / offset is kept. Add a Known
  limits line until then.
- C3: enqueue HELLO_OK before `add()` and `Register`.
- C4: pass the request's epoch to `Fenced`, and make `drop(p, epoch)` compare before deleting.
- C5: include the session generation (or a per-session nonce) in the registry value and in the
  Lua compare, or skip `Register` on PING when the session is no longer current.

### 4a. Checked and ruled out (do not re-investigate)

- Seq dense, unique and committed in order across handover: per-conv mutex + `MaxSeq` reload on any
  error + `Forget` on drop + `(conv_id, seq)` PK + `partition_epoch` row lock. A zombie either hits a
  PK conflict or is fenced; seq N+1 is never visible before N, which is what makes the client's
  hole-skip rule sound.
- Redis losing the epoch counter, even handing out the same epoch twice: fencing becomes moot but
  the PK, `messages_dedupe` and `messages_dev_seq_u` still prevent corruption, and `Fenced` heals.
- Dedupe before dev_seq, recall rules, the second `findDuplicate` after a refused lock,
  `messages_recall_once` backstop; lock order (message row then `partition_epoch`) cannot deadlock.
- Sweeper vs fast path: SKIP LOCKED + `DoneOutbox` blocking on the row lock yields duplicates only;
  backoff and `drain` termination are correct.
- Kafka pump with a zombie owner: shared transactional id → InitProducerID fences the old producer
  and aborts its open transaction; republished rows are caught by `lastSeq`; the DELETE survives
  shutdown; the `fencedAt` cooldown works.
- Consumer: revoke stops the worker then commits marks; lost partitions are not committed; the
  `polled` worker-id guard handles reassignment during a blocked dispatch. One theoretical window
  between `PollFetches` returning and `startedSoFar()` (`consumer.go:66-70`) needs two rebalances
  to finish inside it; not practically reachable.
- CS same-node reconnect (`remove` currency check), non-blocking enqueue, outbox overflow cutting
  the socket.
- Client: go-back-N with the generation guard, renumber only on a head out_of_order, incarnations,
  outbox saved before the socket write, serialised `State.Save`.
- Media: complete-vs-chunk races (FOR SHARE; hard link means the first good assembly wins;
  re-reading the row after a failed assemble), recoverable hash-mismatch and missing-chunk paths.
- Shutdown order in `main.go`: kafka-mode rows committed during shutdown are picked up by the next
  owner's pump. (The lease-renewal-stops-too-early issue is in §5, not a data-loss risk.)

## 5. Architecture, scalability and operability

The core invariants are sound for a sandbox: dedupe → dev_seq → fencing → insert in one transaction,
one writer per partition, at-least-once with idempotent receivers. The debt is in partition
placement, process boundaries, observability, and per-message costs that grow with group size.

**Architecture debt**

| # | Finding | Evidence | I | R | E | P |
|---|---|---|---|---|---|---|
| A1 | **Greedy leases, no rebalancing.** `Leases.Tick` grabs every free partition and renews forever; nothing ever gives one back. The cold-start split is a race (demo logs show 7/9, 6/10 and 16/0 across runs). After any `kill`/`stop`/`chaos` + `start`, the restarted core owns **zero** partitions until the other core dies. So demo 3 works once per `up`; afterwards every "two cores" demo is one sequencer plus one forwarder; in kafka mode all 16 pumps sit on one core; a third core adds no capacity. | `lease.go:111,125-135`, `scripts/demo.sh:73`, `.run/core-*.log` | 5 | 3 | 3 | 24 |
| A2 | **CS depends on core internals.** `cs` imports `router` (header constants) and `fanout` (`Envelope`, `Channel`), pulling store, sequencer and pgx into the CS binary. The core→CS wire contract lives in `fanout`, not `proto`. | `cs.go:31-34` | 3 | 2 | 2 | 20 |
| A3 | **Direct/kafka mode leaks.** `store.Append` always runs `pg_notify` even in kafka mode (nobody listens); `outbox` carries columns for both modes; mode is inferred from `Config.Bus == nil` (hence the typed-nil comment at `main.go:159`); `--chaos-skip-fanout` is a no-op in kafka mode and `--chaos-crash-after-publish` a no-op in direct mode; mixed mode is "unsupported" but not detected. | `store.go:249-254`, `router.go:254-259`, `main.go:156-161` | 3 | 3 | 2 | 24 |
| A4 | **Node identity is unvalidated.** Two cores with one `--node` name and different addresses make the second answer `retry` forever for the first's partitions (inferred, untested); two CSes with one name both subscribe to `cs:<node>`. Nothing claims a node name. | `router.go:207-216`, `cs.go:90` | 2 | 3 | 2 | 20 |
| A5 | **Multi-machine blockers.** Media bytes on a shared local dir (known); `--advertise` defaults to 127.0.0.1; the CS core list is static (adding a core restarts every CS) although lease keys already hold every owner's address; `--media` defaults to the first core with no failover. | `main.go:123,131-133,232,236-238` | 2 | 2 | 3 | 12 |
| A6 | **Facts with more than one source.** Partition count in `sequencer.Partitions`, SQL (`% 16`, `generate_series(0,15)`) and `demo.sh:107`; Kafka topics are checked against the constant but Postgres is not. Kafka mode queries members twice per record (`bus/delivery.go:83` then `fanout.go:72`). `Router.Fanout()` is test-only. | `001_init.sql:42,132` | 2 | 2 | 1 | 20 |

**Scalability limits not yet in README "Known limits"**

| # | Limit | Where | Confidence |
|---|---|---|---|
| L1 | **Commits serialise per partition across conversations.** Every `Append` updates the single `partition_epoch` row and holds that row lock through INSERT, outbox insert, NOTIFY and COMMIT (fsync included). Cluster write throughput ≈ 16 ÷ commit latency regardless of core count. This is the real price of Postgres fencing and deserves a Known-limits line. | `store.go:203-211` | High |
| L2 | NOTIFY on every commit: Postgres serialises commits of notifying transactions on a global queue lock, and in kafka mode it is wasted. | `store.go:252` | Medium (Postgres internals not re-verified) |
| L3 | Serial fan-out, ~3 Redis RTTs per member plus one Postgres `Members` per message and one `IsMember` per request; no membership cache. | `fanout.go:78-91`, `store.go:90-106` | High (= P1) |
| L4 | Unbounded fan-out and receipt goroutines, 10 s each; Redis slowness piles them up. | `router.go:272,406` | High (= P5) |
| L5 | Unbounded `Sequencer.convs` and `handler.lastSeq` maps. | `sequencer.go:58`, `bus/delivery.go:38` | High (= P4) |
| L6 | Default HTTP transports (2 idle conns per host). | `cs.go:83`, `router.go:96` | High (= P2) |
| L7 | Small pgx pool (max(4, NumCPU)) shared by chat and media; `ClaimStale` holds a transaction and row locks while doing Redis fan-out for up to 100 messages; `Listen` takes one connection permanently. | `store.go:68,340-383,293-316` | High |
| L8 | One delivery goroutine per CS decodes every envelope; go-redis's pub/sub channel buffers ~100 and drops silently when full (repair only via gap → SYNC). | `cs.go:130` | Medium (drop semantics for v9.22 not verified) |
| L9 | Outbox sweep has no index on `next_try`/`created_at`. | `store.go:346-355` | High (= P7) |
| L10 | Kafka delivery handles one record at a time per partition with a full fan-out each; throughput ≈ 16 ÷ fan-out latency. | `bus/delivery.go:135-150` | High |

**Operability gaps**

| Gap | Where | Smallest useful version |
|---|---|---|
| No health/readiness endpoints | core mux `main.go:170-175`; CS has only the TCP port | Core `GET /healthz` (up) and `GET /readyz` (Postgres + Redis ping; in kafka mode, consumer joined) with a JSON reason. CS `--admin :910x` with `/healthz`, `/readyz` (subscription alive) and session count. `demo.sh status` reads them. |
| No metrics | nowhere (`grep metrics\|expvar\|pprof` = 0) | stdlib `expvar` at `/debug/vars` (no new dependency): sends by code, fan-out latency sum/count, in-flight fan-outs, partitions owned, outbox size, pump/consumer retries, CS sessions, outbox-full disconnects, MaxConns rejections. Add `net/http/pprof`. |
| Inconsistent log fields, no correlation id | `node` missing from router, fanout, relay logs (`router.go:189`, `relay.go:120`) | `slog.SetDefault(base.With("node", n, "role", r))` in main; carry `client_msg_id` CS → core → forward → fan-out and log it. |
| Backpressure is invisible | outbox-full disconnect (`session.go:52`) and MaxConns reject (`cs.go:121`) are silent; the core never sheds load | Warn + count both; core returns 503 `retry` when in-flight fan-outs exceed a limit. |
| No config validation | duplicate node names, chaos flags in the wrong mode, `--core ""` → `[""]`, mixed bus mode, partition count vs DB | At startup: claim `node:<name>` with `SET NX` + TTL; record bus mode in Redis and refuse a mismatch; reject inapplicable chaos flags; assert `partition_epoch` row count == `Partitions`. |

**Shutdown edge cases** (all in `cmd/chat/main.go` unless noted)
- (a) **The documented drain order is not what runs.** `leases.Run(ctx)` uses the signal context (`main.go:202`), so renewal stops at the signal while `srv.Shutdown` drains for up to 5 s (`main.go:180`). With a 3 s TTL a long drain loses its leases mid-drain. Fencing makes it safe, but it contradicts the `main.go:111-116` comment and the README "Graceful drain" row. Fix: a separate context for the lease loop, cancelled after `Shutdown` returns.
- (b) **Possible `WaitGroup` misuse.** After the 5 s shutdown timeout a straggling handler can call `rt.bg.Go` while `rt.Wait` is waiting (`main.go:190`, `router.go:272`). Medium confidence; rare.
- (c) **CS loses registry cleanup on shutdown.** `cs.Serve` returns without waiting for per-session goroutines (`cs.go:107-113`), so `runCS`'s deferred `rdb.Close` races their `Unregister`; stale entries live for 30 s (harmless).
- (d) **No server timeouts** (= S3).
- (e) **`Release` has no deadline** (`main.go:191`); with Redis down it blocks for go-redis's retry budget. Low confidence on duration.

**Design patterns**

Present in the code but not yet in the README catalogue (add rows):
- Reconcile loop / desired-state controller: `Pumps.Tick` (`bus/pumps.go:85-95`), `Leases.Tick`.
- Retryable vs terminal error classification: `cs.call` (4xx final, 5xx/network → next core, `cs.go:264-293`); the owner's verdict survives forwarding (`router.go:304-320`).
- Client-side load balancing with failover: round-robin + try-next in `cs.call`.
- Cache-aside with invalidate-on-doubt: `sequencer.Append` lazy `MaxSeq` load, dropped on any error or lease loss (`sequencer.go:91-111,122-130`).
- Reconciliation against the source of truth: `Leases.Fenced` raises the Redis epoch to what Postgres saw (`lease.go:186-193`).
- Writes to the owner, reads anywhere (CQRS-lite): SYNC and INBOX served by any core (`router.go:424-467`).
- Detached lifetime for post-response work: `context.Background` in `startFanout`, `context.WithoutCancel` in `Pump.Once` (`bus/pump.go:88`).
- Heartbeat + TTL liveness: PING refreshes the registry; lease renewal is the same shape.
- Shard-key co-location: Redis hash tags `{user}` (`registry.go:37-41`).
- Derived invariant enforced by the database: generated column `outbox.part`.
- Consumer-side narrow interfaces with fakes: `bus.Ownership`, `Outbox`, `Producer`, `Deliverer` + `bus/fakes_test.go`. This contradicts the "no interfaces or mocks" statement in README/CLAUDE.md; say explicitly that `bus` is the exception and why (Kafka is slow to drive in unit tests).

Catalogue rows where the implementation only partly matches the name (fix code or wording):
- **Bulkhead**: `MaxConns`, `MaxHelloFrame` and the session outbox are admission limits, not compartments. Media and chat share the server, the pgx pool and goroutines; fan-out goroutines are unbounded.
- **Graceful drain**: see shutdown (a).
- **Leader lease**: no fair share, no rebalancing (A1).
- **Retry with backoff + jitter**: true on the client; `bus.Backoff` has no jitter and the outbox per-row backoff is linear (`store.go:372`).
- **Competing consumers (SKIP LOCKED)**: correct, but holds the transaction open during network I/O (L7).
- **Load shedding**: only at the CS socket; the core never sheds.
- **Facade**: README says "four endpoints", the router has five (`router.go:103-107`). README says edges ①–⑭ (`README.md:157`), CLAUDE.md says ①–⑯.

Most instructive additions for ZL-M6 (each with the demo that shows it):
1. **Fair-share lease rebalancing with graceful handoff** (`sequencer/lease.go` + `core:alive:<node>` TTL key; each core targets ceil(16 ÷ live cores) and releases surplus). Demo: restart core-1 → back to 8/8; start core-3 → 6/5/5. Lesson: handoff is safe *because of* fencing; "graceful" only removes retries.
2. **Circuit breaker** on `cs.call` and `router.forward` (`internal/breaker`). Demo: `demo.sh freeze core-2`; today every other send from cs-1 eats a 5 s timeout, with the breaker it fast-fails after N and half-open probes after `thaw`.
3. **Health and readiness checks**, CS skips not-ready cores. Demo: `docker compose pause redis` → `/readyz` 503 with reason.
4. **Bulkhead on fan-out that spills to the durable path**: semaphore around `rt.bg`; when full, skip the fast path and leave the outbox row to the sweeper. Demo: pause Redis, `burst`, goroutine count stays flat, all delivered after unpause.
5. **Membership cache with invalidation**: cache-aside + TTL, invalidated by a `conv_members` trigger firing `pg_notify`; used by `authorize`, `fanout.Deliver`, `bus/delivery`. Demo: add carol to conv 1 via psql, she receives the next message; with invalidation off, show the stale window.
6. **Per-device token-bucket rate limit at the CS** with a new `rate_limited{retry_after}` code handled by `cli.onSendFailed`. Demo: `burst 1 500` gets throttled, go-back-N keeps order.

## 6. Duplication and simplification

Duplication is low overall. These are the copies worth removing, ranked by value over effort.
Each is a pure move that the compiler or an existing test catches if done wrong.

**Duplication**

| # | What | Copies | Fix |
|---|---|---|---|
| D1 | The `messages` column list for `scanMessage` | `store.go:118` (canonical `msgColumns`), `store.go:347`, `store.go:395` (with `m.` prefix) | A second const `msgColumnsM`, or alias `FROM messages m` so `msgColumns` works in the joins. `outbox.created_at` clashes, which is why the plain const can't be reused today. A new column currently means three edits and a runtime scan error if one is missed. |
| D2 | `pgx.CollectRows(rows, func(r pgx.CollectableRow) (proto.Message, error) { return scanMessage(r) })` | `store.go:359`, `store.go:404`, `store.go:452` | `collectMessages(rows pgx.Rows)` helper, or make `scanMessage` take `interface{ Scan(...any) error }`. |
| D3 | `writeJSON` / `writeErr` vs `writeJSON` / `fail` / `retry`, and `identity` | `router.go:124,470-479` vs `media.go:507,528-543`; `map[string]string{"media_id": m.ID}` ×3 at `media.go:280,295,327` | Export `router.WriteJSON`, `WriteErr`, `Identity` (media already imports router), or a tiny `internal/httpx`. Add a local `ok(w, m)` in media. |
| D4 | Struct-copy chain `proto.SendMsg` → `sequencer.Input` → `store.NewMessage`, field by field | `router.go:224-229`, `sequencer.go:98-104`; `Input` is `NewMessage` minus Seq/Epoch/Partition | Delete `sequencer.Input`; `Sequencer.Append(ctx, epoch, nm store.NewMessage)` sets Seq, Epoch, Partition itself. Blast radius: 2 `Input{}` and ~10 `NewMessage{}` uses, mostly in tests. Do not collapse `NewMessage` into `proto.SendMsg`; `store` deliberately only takes proto types for `Attachment`. |
| D5 | "users → `registry.Lookup` → group by node" loop | `fanout.go:77-91` (`Deliver`), `fanout.go:118-128` (`DeliverReceipt`) | `targetsByNode(ctx, users, skip func(user, device string) bool)`; combine with P1 (pipelining) since both touch the same loop. |
| D6 | Kafka `ListedOffsets` → map + per-partition error check; `stats.pause` vs `bus.sleepCtx` | `bus/read.go:36-44` vs `stats/restore.go:97-101`; `restore.go:126` vs `pump.go:172` | `bus.OffsetMap(listed, label)`; keep one sleep helper. |
| D7 | Sleep injection seam `func(ctx, d)` | `pump.go:53` (`Pump.Sleep`), `consumer.go:37` (`handler.sleep`) | One named type `sleeper`. Cosmetic. |
| D8 | Detached 10 s background context inside `rt.bg.Go` | `router.go:273`, `router.go:407` | `rt.background(func(ctx))`; also the single place for the P5 semaphore. |
| D9 | Handler prologue identity → decode → validate → authorize | `router.go:147-155, 347-355, 428-436, 456-460` | Not worth a framework; the S2 `decodeBody` helper is enough. |
| D10 | `Owner{...}.String()` built by hand; `node|addr` prefix built separately | `lease.go:140,163,191,227` | `func (l *Leases) value(epoch int64) string`. |
| D11 | Broker list / `bus.Topics{Prefix}` parsing; `memberLister` duplicates `bus.MemberLister` | `main.go:153-154,164`, `kafka.go:59,198-199`; `poison.go:58-60` vs `consumer.go:23-25` | `kafkaFlags` returns a `func() kafkaEnv`; use `bus.MemberLister`. |
| D12 | Receipt print line; `proto.SendMsg{… ClientMsgID: uuid.NewString() …}` literal | `cli.go:275,597`; `cli.go:643,679,698,740` | `c.printReceipt(rc)`, `newSend(conv)`. |
| D13 | Redis string → int64 | `inbox.go:117` (`toInt`) vs `receipts.go:86` inline | Reuse `toInt`. |

**Simplification**

| # | What | Where | Becomes | Risk |
|---|---|---|---|---|
| Q1 | `handleSend` error ladder: five sequential `if`s mapping `err` to status/code, with `forward` mapping HTTP status back to errors | `router.go:146-194` (49 lines), `router.go:290-326` | One `statusFor(err) (int, proto.ErrorMsg)`; `handleSend` drops to ~25 lines and the forward round trip gets a unit test | Low. The 409/400 contract with `forward` and `cs.decodeResponse` must stay byte-identical; router tests cover OutOfOrder and NotAllowed over HTTP. |
| Q2 | `cli.Client` keeps seven maps keyed by conv id (`inflight`, `retries`, `goingBack`, `bursts`, `syncing`, `delivering`, `maxSeen`) | `cli.go:58-67`, lock dances at `362-391, 432-460, 558-573, 584-606` | `map[int64]*convFlight` with one `c.flight(conv)` getter under `c.mu`; collapses `resetFlight` and `stopDelivered` | Medium. Keep the single `c.mu`, keep `maxSeen` across reconnects, keep the `gen` check in the goBack timer. `cli_test.go` (GoBackN, OneSyncInFlight, WindowLimitsInFlight) pins all three. Highest payoff in this list. |
| Q3 | Repeated `c.mu.Lock(); x; c.mu.Unlock()` mini-sections; `finish` takes the lock twice around `state.Head` | `cli.go:163-165, 399-410, 600-602, 645-647, 727-729` | Small getters (`mediaBase()`, `lastSend()`), one critical section in `finish` | Low. |
| Q4 | Long functions, split mechanically only | `store.Append` 95 lines (`store.go:162-256`): extract `checkDevSeq`, `insertMessage`, `notifyOutbox` **keeping the step comments on the call sites**; `media.handlePutChunk` 70 lines: extract `writeChunk(dir, n, body, want)` so nine `retry(w, err)` branches become one; `media.handleComplete` 55 lines: `completeFailure(w, ctx, m, err)`; `cli.command` 75 lines: a `map[string]{usage, min, run}` table that also generates the help line | Low, but only worth it if the teaching comments survive the move. |
| Q5 | `cs.relay` type-switches on `*proto.SendMsg` and `*proto.SyncResultMsg` after `dispatch` already chose the route | `cs.go:195-245` | A `routes[proto.Type]{path, newReq, replyType, newReply, pre, post}` table; v1 rewrites move into per-route closures | Low; `cs_test.go` v1/v2 tests pin it. |
| Q6 | `Pump.Run` has two switch cases that both set `failures = 0` | `pump.go:102-117` | Set once, then `if n < BatchSize { waitForWork }` | Trivial. |
| Q7 | `Pumps.Tick` calls `m.get(p)` three times per partition per tick; `fencedAt` and `running` could be one `partitionState` | `pumps.go:85-95` | One snapshot per partition | Clarity only; not a hot path. |
| Q8 | Exports with no external user | `bus.TxnID` (plus a `txnID` field kept only for one log line), `router.MaxBody`/`MaxFileName`, `relay.Every`/`Batch`/`DefaultGrace`, `cs.HelloTimeout`/`ReadTimeout`/`WriteTimeout`/`MaxHelloFrame`/`DefaultMaxConns`; `cs.OutboxSize` (256 frames) collides in name with `store.OutboxSize` (a row count) | Unexport; rename `cs.OutboxSize` to `sessionQueue` or similar | Trivial. |
| Q9 | `Topics.DrillISR3` and the `drill.isr3` topic are created by `kafka init` for every user but used only by drill 2 | `topics.go:63-64,162` | Keep, but note it is the one drill-only artefact in product code | None. |
| Q10 | Two 5 s socket write deadlines that must stay equal | `cli.go:251`, `lag.go:65` | One `writeTimeout` const | Trivial. |
| Q11 | `state.go` import block has a stray blank line; `internal/media/media_test.go` is not gofmt-clean | `state.go:3-14`, `gofmt -l .` | `gofmt -w` | None. |

Deliberately left alone (the reviewer checked and these are intentional): the step order in
`store.Append`, the generated `outbox.part` column, the small interfaces in `internal/bus`, the
`Delivery.started` worker-generation guard (`delivery.go:70, 88-91`), the `maxSeen` carry-over across
reconnects, `State.Head/Find/Pending` linear scans (fine at demo scale, do not index), and the long
teaching comments.

**Test debt found in this pass** (adds to §7)
- Fixed sleeps that can race: `bus/replay_test.go:24` (`Sleep(1500ms)` then `since=1s`, relies on
  broker timestamps vs local clock, the most fragile test in the repo), `bus/pumps_test.go:176`
  (`Sleep(150ms)` races `FencedRetryAfter`), `cs/cs_test.go:168`, `bus/read_test.go:113,138`.
- Four copies of a poll helper: `eventually` (`bus/kafka_test.go:83`), `eventually45s`
  (`bus/read_test.go:131`), `waitFor` (`stats/run_test.go:78`), inline loop at
  `router/kafka_test.go:169`. Replace with one `testenv.Eventually(t, timeout, what, cond)`.
- Unpinned behaviour: `router.MaxBody` boundary and `validSend` branches (RefSeq on a normal
  message, body on a recall); `cs.MaxConns`, `HelloTimeout`, pre-HELLO frame cap, `closeAll`; media
  HEAD and Range/416; `bus.checkPartitions` wrong-count error; `relay.Sweeper.wake` coalescing;
  `fanout.Deliver` "sender's other devices yes, sender's own device no" in isolation; `cmd/chat`
  `--bus` validation and the nil-interface trap at `main.go:159-161`.

## 7. Test, dependency, docs and infra debt

**Test debt**
- No direct tests for `internal/fanout` and `internal/relay`; both are covered only through
  `internal/router` and `internal/bus` integration tests. Add package tests that pin: group-by-node
  envelope shape, sender-device exclusion, `MarkRead` for the sender, sweeper backoff on a failing row.
- No CI. Add a GitHub Actions workflow that starts Postgres, Redis and a single-broker Kafka as
  services, exports the three env vars, and runs the gate. Fail the job if the output contains
  `this Kafka test did NOT run`.
- No lint config. `golangci-lint` with `errcheck`, `govet`, `staticcheck`, `bodyclose` would have
  flagged several ignored `json.Decode` errors (`router.go:310`, `cs.go:302`, `cli.go:161,264…`).
- The `-p 1` constraint (shared test DB) is the main reason the suite is slow; a per-package schema or
  per-test database name would allow parallel packages. Low priority.

**Dependency debt**
- Toolchain: `go 1.26.1` → 1.26.10 (see S6). 16 modules have newer versions; the ones that matter are
  `golang.org/x/text`, `golang.org/x/sys`, `github.com/redis/go-redis/v9` v9.23.0,
  `github.com/twmb/franz-go` v1.22.2. Run `go get -u ./... && go mod tidy` and the full gate.

**Documentation debt**
- README "Known limits" is missing S1–S5 and P1–P5 above. Every fix should move its row from this
  document into either the README pattern table (if it adds a pattern) or delete it from "Known limits".
- The router comment at `router.go:35-37` claims only the CS can reach the core; with the current
  bind address that is not true on a shared network. Fix the code (S4) and keep the comment.

**Infrastructure debt**
- `docker-compose.yml` has no volume for Postgres or Kafka; `down` wipes everything (documented).
  Fine for a sandbox; note it in the ZL-M6 spec if any drill needs persistence.
- `scripts/demo.sh` tracks pids in `.run/` with no health check; `status` only tests `kill -0`.
  A `/healthz` endpoint (see §5) would let `status` report readiness.

## 8. Prioritised backlog

Every item from §2–§6 with a score, highest first. P = (Impact + Risk) × (6 − Effort). Items with
the same score are ordered by how cheap they are. "WP" is the ZL-M6 work package in §9 that carries it.

| Rank | Item | Category | P | Effort | WP |
|---|---|---|---|---|---|
| 1 | S1 SYNC page overflows the frame → permanent lockout | security / availability | 40 | 0.5 d | WP1 |
| 2 | C1 stuck `syncing` flag after a SYNC error | correctness / liveness | 40 | 0.25 d | WP1b |
| 3 | S2 unbounded body decode on READ/DELIVERED/SYNC | security | 35 | 0.1 d | WP0 |
| 4 | S3 `http.Server` timeouts | security | 35 | 0.1 d | WP0 |
| 5 | S4 bind loopback by default (core, CS, compose) | security | 35 | 0.1 d | WP0 |
| 6 | C2 silent Redis resubscribe loses DELIVERs | correctness | 28 | 0.5 d (or doc) | WP1b |
| 7 | P1 pipeline the fan-out | performance | 28 | 0.5 d | WP4 |
| 8 | S5 validate `client_msg_id` / `inc` | security | 25 | 0.1 d | WP0 |
| 9 | S6 toolchain + x/text upgrade | dependency | 25 | 0.1 d | WP0 |
| 10 | P2 shared `http.Transport` | performance | 25 | 0.1 d | WP0 |
| 11 | A1 lease fair share + handoff | architecture | 24 | 2 d | WP2 |
| 12 | A3 mode switch leaks (NOTIFY in kafka mode, no-op chaos flags, mixed mode undetected) | architecture | 24 | 1 d | WP6 |
| 13 | Shutdown (a) lease loop stops before drain | architecture | 20 | 0.25 d | WP7 |
| 14 | P5 bounded fan-out goroutines (bulkhead) | performance | 20 | 0.25 d | WP4 |
| 15 | A2 CS imports core internals; envelope contract in `fanout` | architecture | 20 | 0.5 d | WP6 |
| 16 | A4 node identity unvalidated | architecture | 20 | 0.25 d | WP6 |
| 17 | A6 partition count in three places; double `Members` query in kafka mode | architecture | 20 | 0.25 d | WP6 / WP8 |
| 18 | C3 DELIVER before HELLO_OK | correctness | 20 | 0.1 d | WP1b |
| 19 | Operability: `/healthz`, `/readyz`, expvar, `slog.With(node)` | infrastructure | 20 | 1 d | WP3 |
| 20 | Test debt: `testenv.Eventually`, racy sleeps, untested `fanout`/`relay`, CI workflow | test | 18 | 1 d | WP0 + ongoing |
| 21 | C4 lease `Fenced`/`drop` by epoch | correctness | 16 | 0.25 d | WP1b |
| 22 | C5 late PING repoints registry | correctness | 16 | 0.25 d | WP1b |
| 23 | P4 evict `convs` / `lastSeq` | performance | 16 | 0.25 d | WP4 |
| 24 | S7 rate limiting | security | 15 | 1 d | WP10 |
| 25 | P7 outbox `next_try` index | performance | 15 | 0.1 d | WP0 |
| 26 | D1–D4 (column list, collect helper, http helpers, `sequencer.Input`) | code | 14 | 0.5 d | WP9 |
| 27 | Q1 `statusFor`, Q2 `convFlight` | code | 12 | 0.75 d | WP9 |
| 28 | L1/L2 document per-partition commit serialisation and NOTIFY cost | docs | 12 | 0.1 d | WP6 |
| 29 | Catalogue drift (Bulkhead, Graceful drain, Facade "four endpoints", edges ①–⑭ vs ⑯, "no interfaces" vs `bus`) | docs | 12 | 0.25 d | each WP |
| 30 | P3 batch the two reads in `Append` | performance | 12 | 0.5 d | only with a benchmark |
| 31 | D5–D13, Q3–Q11 | code | ≤ 10 | 0.5 d total | WP9 |
| 32 | Membership cache + invalidation | architecture / perf | 10 | 1.5 d | WP8 |
| 33 | Circuit breaker | architecture | 10 | 1 d | WP5 |

Phasing that fits alongside feature work: ranks 1–10 are one focused day and remove every
user-visible failure in this list; ranks 11–19 are the ZL-M6 milestone proper; ranks 20–33 can be
interleaved one per PR, each with its README row.

## 9. Proposed ZL-M6 milestone

ZL-M6 is a hardening milestone: no new product feature, but every work package adds a pattern row,
a demo or drill, and a test that pins a failure scenario, the way ZL-M2 to ZL-M5 did. Write the spec
(`docs/superpowers/specs/2026-10-xx-zl-m6-hardening.md`) and plan from this list. Order is by
value; WP0 is a prerequisite for claiming anything else is green.

**WP0: Gate, toolchain and quick security fixes** (half a day)
- Goal: a trustworthy green run, and the cheap holes closed.
- Do: S6 (toolchain + x/text), S2, S3, S4, S5, P2, P7, Q11 (gofmt), one `testenv.Eventually`
  replacing the four poll helpers, fix the two racy sleeps (`replay_test.go:24`, `pumps_test.go:176`).
- Accept: `govulncheck ./...` reports nothing reachable; the full gate passes with Kafka tests
  visibly run (no "did NOT run" lines); a test posts a 2 MiB body to `/sync` and gets 400.
- README: Known limits (bind address), Tests section (govulncheck in the gate).

**WP1: Byte-budgeted SYNC pages** (S1, half a day)
- Goal: no conversation can become unsyncable.
- Files: `router.handleSync`, `proto` (a `SyncPageBytes` const), a CS-level test.
- Accept: 200 messages of 4000 `"` characters sync over a real CS socket in more than one page;
  `WriteFrame` is never asked for more than `MaxFrame`; the last page still carries receipts.
- README: Known limits row, frames table note ("a page is bounded by rows and bytes").

**WP2: Lease fair share and handoff** (A1, 2 days)
- Goal: both cores (and a third) really own partitions; a restarted core gets its share back.
- Files: `sequencer/lease.go` (liveness key, target count, release surplus), `main.go`,
  `scripts/demo.sh` (add core-3), fix the comment at `lease.go:123` and the design spec's demo 3.
- Accept: three `Leases` on one Redis converge to 6/5/5 within a few ticks; one stops ticking → 8/8
  within TTL + tick; restart → rebalanced; epochs only grow; no partition ever has two holders; a
  concurrent-send test across a handoff shows retries only, never gaps or duplicates.
- README: demo 3, "Leader lease" row, new "Rebalancing" row, reading-order step 7.

**WP3: Operability baseline** (1 day)
- Goal: health, readiness, metrics and logs a reader can inspect; `demo.sh status` uses them.
- Files: `main.go` (`/healthz`, `/readyz`, `/debug/vars`, pprof, `slog.With(node, role)`), a CS
  `--admin` port, expvar counters in router, fanout, cs/session, bus, relay; warn + count on
  outbox-full disconnect and MaxConns reject.
- Accept: `/readyz` is 503 with Redis pointed at a closed port and 200 otherwise; the send counter
  increments; an outbox-full disconnect is counted.
- README: new "Operating it" section, "Health check" and "RED metrics" rows.

**WP4: Fan-out bulkhead and pipelining** (P1, P5, D5, 1 day)
- Goal: bounded memory when Redis is slow; ~2 Redis round trips per fan-out instead of ~3 per member.
- Files: `router.startFanout` (semaphore that spills to the outbox path), `fanout.Deliver` +
  `inbox.Bump` (one pipeline), `targetsByNode` helper.
- Accept: a 1,000-member conversation issues at most k pipeline executions (counted with a go-redis
  hook); with Redis paused, in-flight fan-outs stay ≤ the limit and every message arrives via the
  sweeper after unpause.
- README: step-9 question ("200 members: how many round trips?"), fix the Bulkhead row, Known limits.

**WP5: Circuit breaker and connection reuse** (1 day)
- Goal: one frozen core doesn't add 5 s to half the traffic.
- Files: new `internal/breaker`, `cs.call`, `router.forward`, shared `http.Transport` (P2 if not
  already done in WP0).
- Accept: unit test of the state machine with a fake clock; a hanging `httptest` server is skipped in
  under 10 ms after N failures and gets exactly one probe after the cooldown.
- README: a freeze demo, pattern row, reading-order step 2.

**WP6: Config, mode and identity guards** (A3, A4, A6, 1 day)
- Goal: misconfiguration fails loudly; the mode switch stops leaking.
- Files: `main.go`, `store` (an option to skip NOTIFY in kafka mode), Redis node-name claim (shares
  WP2's liveness key), move `fanout.Envelope`/`Channel` to `proto` (A2).
- Accept: each refuses to start: duplicate core or CS name; a kafka core next to a direct core; a
  chaos flag in the wrong mode; `partition_epoch` row count ≠ `Partitions`.
- README: "Switching modes" (now enforced), Known limits (add L1, the per-partition commit
  serialisation, and L2).

**WP7: Shutdown correctness** (half a day)
- Goal: the drain order the comments describe is the real order.
- Files: `main.go` (separate context for the lease loop cancelled after `srv.Shutdown` returns; a
  deadline on `Release`; guard `rt.bg.Go` after Wait), `cs.Serve` (wait for session cleanups before
  closing Redis).
- Accept: a handler slower than `LeaseTTL` drains without losing its lease or being fenced; after a CS
  shutdown the registry holds no entries for its sessions.
- README: "Graceful drain" row, reading-order step 12.

**WP8: Membership cache with invalidation** (1.5 days, optional)
- Goal: stop paying Postgres per request and per message for membership; teach cache invalidation.
- Files: new `internal/members`, a `conv_members` trigger firing `pg_notify` (appended to
  `001_init.sql` with `-- (ZL-M6)`), `router.authorize`, `fanout.Deliver`, `bus/delivery.go` (drop the
  duplicate query).
- Accept: an added member is authorised within notify latency; with the listener down, within the
  TTL; a removed member stops receiving DELIVER.
- README: "Cache-aside + invalidation" row, a demo, Known limits (stale window).

**WP9: Code tidy** (D1–D4, D10–D12, Q1, Q2, Q6, Q8, 1 day, can be interleaved)
- Pure moves and unexports first (compile-checked), then `statusFor`, then `convFlight` last with the
  cli tests as the safety net. Keep every teaching comment at its new call site.

**WP10 (optional): Per-device rate limiting** (S7)
- Files: `cs/session.go`, `proto/messages.go` (new `rate_limited` code with `retry_after`), `cli.go`.
- Accept: `burst 1 500` at a 20/s limit gets `rate_limited` and every message eventually commits in
  order.

**WP1b: Client and CS liveness fixes** (C1, C3, C4, C5; C2 as a Known-limits line or fix; 1 day; do right after WP1)
- Goal: no stuck state on a healthy socket.
- Files: `cli.go` (`requestSync`/`onFrame`), `cs.go` (`relay` ref for SYNC errors, HELLO_OK ordering,
  PING register guard), `lease.go` (`Fenced`/`drop` by epoch), `fanout.go` (receiver count) or
  README Known limits for C2.
- Accept: a SYNC answered by `ERROR{retry}` followed by a Gap DELIVER triggers a second SYNC; a
  DELIVER published between HSET and HELLO_OK never precedes HELLO_OK on the wire; a fenced stale
  request does not drop a newer held epoch; (if fixed) a Redis restart under an idle CS leads every
  session to resync.
- README: reading-order step 3 (client) and 5 (CS), Known limits.

## 10. Conventions the next agent must keep

- Every function keeps a comment that says what, why, and which artifact node/edge (①–⑯) it serves.
  Every test comment names the failure scenario it pins.
- Schema changes are appended to `migrations/001_init.sql` as idempotent statements with a
  `-- … (ZL-M6)` header. No second migration file.
- Update README's reading-order table, edge map, pattern catalogue and known limits with every
  behaviour change. The README is the deliverable; the code illustrates it.
- Tests run against real infrastructure through `internal/testenv`, use `chat_test` and Redis DB 1,
  and clean up Kafka topics (`test.<n>.` prefix). Never point tests at the demo database.
- Keep `-p 1` for `go test` until the shared-database constraint is removed.
- Commit messages follow `type(scope): summary (ZL-Mx …)` as in `git log`.
