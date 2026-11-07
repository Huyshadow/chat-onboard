# QA plan: backend + DeskFlow

One plan for both repos. `scripts/qa.sh` runs every automated stage in order and writes `.run/qa/summary.txt`; the
last run's results are in [QA-RESULTS.md](QA-RESULTS.md). DeskFlow (`SRC/deskflow`) is a protocol-v1 client of this
server, so the plan treats them as one product: a chat app whose desktop client and backend must both be right.

## How to run it

```bash
scripts/qa.sh                       # gate, deskflow, e2e, live, sim, chaos (about 40 minutes)
scripts/qa.sh sim                   # only the 1000-user day
QA_USERS=300 QA_DESKFLOW=10 scripts/qa.sh sim chaos
scripts/qa.sh electron              # DeskFlow's Electron e2e: opens windows, run it when the screen is free
```

| Stage | What runs | Cases |
|---|---|---|
| `gate` | `go vet` and `go test -race` on every package with Postgres and Redis (no skips) | U-Z* |
| `deskflow` | `pnpm lint && pnpm typecheck && pnpm test && pnpm stress` | U-D*, S-D* |
| `e2e` | `scripts/e2e.sh --fg`: every README demo and Kafka drill against real processes, plus `TestDeskFlowLive` | F*, K*, R*, I-1 |
| `live` | DeskFlow's live lab (`tests/lab/chat-live.lab.ts`) against the demo cluster | I* |
| `sim` | `chat sim`: 1000 people for a day, 20 of them DeskFlow runtimes, healthy cluster | P*, O*, I-7 |
| `chaos` | the same day, cs-2 and core-1 killed and restarted mid-peak | C* |
| `electron` | DeskFlow's packaged app under Playwright (`pnpm e2e`; `DESKFLOW_LIVE_CHAT=1` adds the live spec) | E* |

## Unit (U)

Every function has a test that exercises its real behaviour; there are no mocks on the server side (real Postgres,
Redis, Kafka through `internal/testenv`). Uncovered functions are listed with the reason in QA-RESULTS.md.

| ID | Area | Where |
|---|---|---|
| U-Z1 | Protocol frames, envelopes, limits, compat rewrites for v1/v2 | `internal/contract/proto`, `internal/cs/adapters/tcp/compat.go` |
| U-Z2 | Log append: dedupe, fencing, outbox, recall in one transaction | `internal/core/adapters/postgres`, `internal/core/application/chat` |
| U-Z3 | Sequencer, leases (Redis), fair share, eviction | `internal/core/application/chat` (`sequencer.go`, `ownership.go`), `internal/core/adapters/redis` |
| U-Z4 | Router, forwarding, E2EE refusals, auth | `internal/core/application/chat`, `internal/core/adapters/http/chat` |
| U-Z5 | Fan-out, inbox pointers, registry, relay sweeper | `internal/core/application/delivery`, `internal/core/adapters/redis`, `internal/contract/presence` |
| U-Z6 | CS sessions, outbox bound, rate limit, retry budget, breaker, TLS | `internal/cs/...`, `internal/platform/breaker`, `internal/platform/tlsx` |
| U-Z7 | Media: chunked resumable upload, Range, processing saga | `internal/core/application/media`, `internal/core/adapters/{http/media,filesystem}`, `postgres/jobs.go` |
| U-Z8 | Kafka pump, consumer, DLQ, exactly-once counter | `internal/bus`, `internal/stats` |
| U-Z9 | Auth tokens, E2EE primitives, key directory, audit chain | `internal/platform/auth`, `internal/client/adapters/e2ee`, `internal/core/application/identity`, `postgres/audit.go` |
| U-Z10 | zcli: outbox persisted before write, window, go-back-N, gap SYNC | `internal/client/...`, `cmd/chat/clientwire` |
| U-Z11 | Every role's flags, startup, shutdown, ops endpoints | `cmd/chat` |
| U-Z12 | Load and sim tools: open-loop schedule, cursor/dedupe logic, receipts, SLO judge, log audit | `internal/tools/load`, `internal/tools/sim` |
| U-D1 | Chat engine, client, frame decoder, ids from the server clock, backoff | `tests/unit/chat-*.test.ts` |
| U-D2 | Encrypted SQLite DAL, key store, migration of the legacy store | `tests/unit/db-*.test.ts`, `migrator`, `legacy-*` |
| U-D3 | IPC router, channels, ports, preload contract | `tests/unit/router`, `port-*`, `tests/contract` |
| U-D4 | Files, indexer, search, settings, workspaces | `tests/unit/file-*`, `index*`, `search-*` |
| U-D5 | Security: CSP, permissions, navigation, fuses, debug switches, downloads | `tests/unit/csp`, `permissions`, ... |
| U-D6 | Renderer: chat model, cache, panels, perf budgets | `tests/web`, `tests/component` |

## Stress (S)

| ID | Case | Pass when |
|---|---|---|
| S-D1 | Chat engine against a model CS with holes, dupes, drops, crash-restarts (seeded) | every message once, in order, no SYNC loop |
| S-D2 | Engine on the real DAL with refused writes and crashes | a cursor never claims a message not on disk |
| S-D3 | 1 000 overlapping saves, 20 000 hostile router calls, a million ids | no torn file, no path leak, ids unique |
| S-D4 | 12 writers on one note, rebuild during edits | etags won once, index matches the disk |
| S-Z1 | `chat load` step test (README "Load and stress test") | knee recorded, 0 lost |

## Functional (F): README demos against real processes (`e2e/direct_test.go`)

| ID | Case | Test |
|---|---|---|
| F-1 | Idempotent resend: same seq, delivered once | `TestDemo1IdempotentResend` |
| F-2 | CS dies: client fails over, INBOX→SYNC repairs the gap | `TestDemo2CSFailover` |
| F-3 | Core dies: lease moves with a higher epoch, send retries | `TestDemo3CoreFailover`, `TestGracefulStopHandsOverAtOnce` |
| F-4 | Quit mid-failover: the saved outbox commits in order | `TestDemo4QuitMidFailover` |
| F-5 | ACK then crash before fan-out: sweeper delivers in ~0.5s | `TestDemo5SweeperDeliversAfterSkippedFanout` |
| F-6 | Pipelining window: order kept under a mid-burst kill | `TestDemo6Pipelining` |
| F-7 | Files: chunked upload, Range from either core, 404 for non-members | `TestDemo7Files` |
| F-8 | Recall: blanked in the Log, v1 sees text | `TestDemo8Recall` |
| F-9 | Receipts: delivered and read | `TestDemo9Receipts` |
| F-10 | Fair share 8/8, 6/5/5 | `TestDemo10FairShare` |
| F-11 | Circuit breaker on a frozen core | `TestDemo11CircuitBreaker` |
| F-12 | Membership cache invalidated by NOTIFY | `TestDemo12MembershipCache` |
| F-13 | Rate limit: everything commits in order at the limit | `TestDemo13RateLimit` |
| F-14 | Quote-heavy SYNC cut by bytes | `TestQuoteHeavySync` |
| F-15 | Readiness, resubscribe, startup guards, body limits | `TestReadinessFollowsRedis`, `TestResubscribeResyncs`, `TestStartupGuards`, `TestBodyLimitsOverHTTP` |

## Kafka drills (K) (`e2e/kafka_test.go`)

K-0 send/deliver/count through Kafka · K-1 broker down · K-2 min ISR refuses writes · K-3 quorum loss · K-4 crash after
publish · K-5 freeze fences the producer · K-6 consumer failover · K-7 poison to DLQ and redrive · K-8 compaction ·
K-9 counter survives replay (`TestKafkaSendDeliverCount`, `TestDrill1…9`).

## Interop: DeskFlow ↔ backend (I)

| ID | Case | Where |
|---|---|---|
| I-1 | v1 session: HELLO, send→ACK, DELIVER from another device | live lab case 1 (`TestDeskFlowLive` runs it in e2e) |
| I-2 | SYNC pages cut by bytes (200 × 4000 quotes) without dropping the socket | live lab case 2 |
| I-3 | Recall reaches v1 as text; a later device never sees the original | live lab case 3 |
| I-4 | A failed SYNC (ref-less ERROR + conv_id) restarts catch-up | live lab case 4 |
| I-5 | Rate limit reaches v1 as `retry`; a 120-message burst all commits | live lab case 5 |
| I-6 | File via the media URL from HELLO_OK; SEND carries only the reference | live lab case 6 |
| I-7 | 20 DeskFlow runtimes in a 1000-user day: complete history, no dupes, all ACKed, latency SLOs | `sim` stage, `tests/lab/chat-fleet.lab.ts` |
| I-8 | Server-clock client ids across a restart with the clock rolled back | `pnpm lab:zl-ids` |
| I-9 | The packaged app: send/receive, DB process kill, legacy migration, rate limit, removed member | `tests/e2e/live-chat.spec.ts` (electron, `DESKFLOW_LIVE_CHAT=1`) |

## Performance and SLOs (P): `chat sim`, 1000 people

The day: 20s login storm → 2 min steady (1 message / 20s per online person) → 1 min peak (1 / 5s) with 30% of sockets
dropped at once halfway → 30s cooldown. 5%/min churn (offline 5-40s, back with INBOX→SYNC catch-up), 60% read what
arrives (READ → RECEIPT), 1% recall, 1% send a 256 KiB file that 20% of recipients open (Range GET). The graph:
3 000 1-1 chats, 100 small groups, 10 work groups of 20-50, one group of 200.

| ID | SLO (what a person feels) | Target |
|---|---|---|
| P-1 | Connect (HELLO→HELLO_OK), login storm and reconnects | p99 ≤ 1 s |
| P-2 | "✓ sent" (ACK), normal / peak | p99 ≤ 300 ms / 500 ms |
| P-3 | Message on an online recipient's screen, normal / peak (200-member group included) | p99 ≤ 500 ms / 1 s |
| P-4 | Catch-up after a reconnect, and after the reconnect storm | p99 ≤ 2 s |
| P-5 | "Seen" receipt: reader's READ → sender's RECEIPT | p99 ≤ 1 s |
| P-6 | Recall gone from every online screen | p99 ≤ 1 s |
| P-7 | File upload (256 KiB) | p99 ≤ 2 s |
| P-8 | Send availability (ACKed / attempted) | ≥ 99.9% |
| P-9 | DeskFlow: ACK / message in its database | p99 ≤ 500 ms / 1 s |

## Correctness under load (O): no budget, every run

| ID | Promise | Checked by |
|---|---|---|
| O-1 | Every ACK is durable: the message is in the Postgres Log | `check.acked_not_in_log == 0` |
| O-2 | After the drain every device has every message of every conversation it is in, no hole | `check.missing_at_drain == 0` |
| O-3 | Nothing the Log holds is unreachable, even by SYNC | `check.lost == 0` |
| O-4 | No duplicate on screen (server re-deliveries dropped by seq) | client dedupe, counted |
| O-5 | Every file a recipient opens is served (206) | `media_get_failed == 0` |
| O-6 | No socket cut for a full outbox | `cs_outbox_full` delta 0 |
| O-7 | Node logs during the run: no panic, no data race, no ERROR line | log audit |
| O-8 | DeskFlow's database equals the Log for its conversations | fleet lab history check |

## Chaos (C): the `chaos` stage

| ID | Failure (mid-peak) | Pass when |
|---|---|---|
| C-1 | `kill -9 cs-2` (half the sockets), restarted 8s later | O-1..O-3 hold; catch-up p99 within the 10s chaos budget |
| C-2 | `kill -9 core-1` (half the partitions), restarted 10s later | lease moves, sends retry; O-1..O-3 hold; availability ≥ 99.9% |
| C-3 | The reconnect storm on top (30% of sockets) | storm catch-up within budget |
| C-4 | DeskFlow runtimes through all of it | complete history, nothing unACKed |

## Electron app (E): DeskFlow `pnpm e2e`

Shell, files, search, indexer, settings, workspaces, security and hardening, DB process, migration, chat
(sign in, history, send, server restart, port broker, renderer crash, photo attach and Range read, offline outbox,
send stages), perf budgets. Opens windows: run it with the screen free.

## Logs and observability (L)

| ID | Case | Where |
|---|---|---|
| L-1 | Node logs audited per run: lines per level, distinct WARN/ERROR messages, panics, races | `chat sim` report `logs` |
| L-2 | `/debug/vars` counters diffed over the run (sends, rate_limited, breaker_open, cs_outbox_full, retries) | `vars_delta` |
| L-3 | Server-side histograms and burn rate | `bin/chat slo --url … --window 30s` |
| L-4 | DeskFlow: no `error` log line in the fleet, send stages logged, message text never in a log | fleet lab `log_levels`, `#send stages` e2e |
| L-5 | Hash-chained audit log verifies | `bin/chat audit verify` |
