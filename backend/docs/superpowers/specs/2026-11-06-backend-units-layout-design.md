# Backend Clean Architecture, unit layout (amends the 2026-11-04 design)

Date: 2026-11-06
Status: The user approved the design in conversation on 2026-11-06. This written spec is waiting for the user's review.
Repository: `backend/`
Branch: `refactor/backend-units-plan`, based on `origin/main` `8b9cb86` (after PR #26 Kafka removal)
Amends: [Whole-backend Clean Architecture design](2026-11-04-backend-clean-architecture-design.md)
Frontend reference: [`frontend/docs/architecture.md`](../../../../frontend/docs/architecture.md)

## Why this amendment exists

The 2026-11-04 design put the layers at the top of the tree and spread them across the whole backend: `domain/`, `application/<feature>/`, one central `application/ports/`, and separate `adapter/` and `infrastructure/` folders. That design chose this over "layers within each unit". Since then the frontend finished its own migration with the opposite shape. Its tree is split first by runtime unit (process), and each unit has its own `application/` and `adapters/`. Ports sit next to the use case (`*-ports.ts`), and plain shared values live in `src/shared/domain`.

The user wants one architecture vocabulary across the repository. On 2026-11-06 the user chose to **mirror the frontend**, which overrides the 2026-11-04 layout decision. Everything else in the 2026-11-04 design stays in force: the goals, non-goals, failure conditions, invariants, critical seams, verification and acceptance. Where the two documents conflict, this one wins. When the 2026-11-04 design names a package, that package's new location is given in the [disposition table](#package-disposition) below.

## State at the time of writing (origin/main 8b9cb86)

| Item | State |
| --- | --- |
| Old Task 1: baseline, `internal/contract/proto`, import-graph test, `legacy.json` | Merged |
| Old Task 2: domain records under `internal/domain/*` | Merged. Only `adapter/http/chat/mapping.go` and `sequencer` import them. `domain/delivery` (9 lines), `domain/media` and `domain/identity` have no production callers. `domain/chat/message.go` contains `var _ = conversation.Partitions` |
| Kafka removal (old Task 7) | Merged |
| Old Tasks 3 to 6 and 8 to 14 | Not started. About 15k production lines are still in legacy packages |
| `internal/architecture/testdata/legacy-ceiling.json` | Stale: it still lists `internal/proto` edges, and `serverRoot` names `internal/application/stats` |
| Last full test run (Task 3 handoff) | 486 passed, 32 skipped. Replica and etcd tests were skipped |

## Runtime units

The backend is one binary with several roles (`cmd/zalo/main.go`). A role plays the same part a process plays in the frontend: it is the unit that owns application code.

| Unit | Roles composed from it | Frontend analogue |
| --- | --- | --- |
| `internal/core` | `core`; `migrate`, `audit` and `ops` reuse its Postgres adapters | `src/main` plus the db worker |
| `internal/cs` | `cs` | `src/chat` (socket-facing worker) |
| `internal/client` | `cli` | `src/renderer` (user-facing client) |
| `internal/tools` | `load`, `sim` | `scripts/` harnesses |

The roles `token`, `cert` and `slo` only need `platform/` and are composed directly in `cmd/zalo`.

## Target layout

```text
cmd/zalo/                         composition roots, flags, lifecycle (like runtime.ts / compose/)
internal/
  domain/                         plain values used by two or more units (like src/shared/domain)
    chat/                         Message, NewMessage, Attachment, Receipt, OutOfOrderError, pure validation
    conversation/                 Partitions = 16, PartitionOf, Owner
    identity/                     Caller
  contract/                       wire and shared-storage contracts (like src/shared/ipc)
    proto/                        frames, DTOs, identity header names (existing package)
    presence/                     session-registry key schema, TTL, pub/sub channel naming
  platform/                       pure or generic helpers with no business rules (like src/platform)
    breaker/  ring/  httpx/  tlsx/  auth/  observability/metrics/  observability/trace/
  core/
    application/
      chat/                       sequencer, send, sync, recall, receipts, inbox, ownership; ports.go
      conversation/               membership cache policy, encryption mode; ports.go
      delivery/                   fanout scheduler, bulkheads, relay sweeper; ports.go
      media/                      Media, Job, StepOutcome, upload, download, processor; ports.go
      identity/                   key directory, prekeys, mailbox; ports.go
      audit/                      Row, Report, queries and verification; ports.go
    adapters/
      http/chat/  http/media/  http/keys/  http/ops/   handlers, DTO mapping, owner-forward client
      postgres/                   pool, append, recall, outbox, relay claim, media, jobs, keys, audit, membership
      redis/                      leases, peers directory, inbox, presence lookup, publisher, membership invalidation
      etcd/                       alternate lease backend
      filesystem/                 media blobs, scanner, preview
  cs/
    application/session/          pure policies: core selection order, retry budget, rate limit, cursor coalescing (no I/O, so no ports.go unless a policy later needs one)
    adapters/
      tcp/                        listener, framing, v1/v2/v3 compat, ERROR.ref rewriting
      redis/                      presence registration, delivery subscription
      corehttp/                   HTTP client for core (implements session ports)
  client/
    application/                  semantic client engine (like frontend chat/application/engine.ts): PendingMessage,
                                  StateSnapshot, State mutations, outbox pump, sync, retry, when-to-seal decisions; ports.go
    adapters/
      tcp/                        frames <-> engine events/commands (like frontend chat/adapters/server/engine.ts)
      http/                       media upload, key-directory calls
      filesystem/                 state file codec (JSON), atomic/fsync writes
      e2ee/                       cryptographic primitives (former internal/e2ee, package name e2ee kept)
      cryptosession/              former cli.Crypto: sessions, sender keys, mailbox, key-file persistence
      terminal/                   stdin commands and rendering
  tools/
    load/                         flat package, no application layer
    sim/                          flat package, no application layer
  testenv/                        real-service fixtures, test-only
  architecture/                   import-graph test
```

### Placement rules

1. **Ports are owned by the consumer.** Each application package declares the interfaces it needs in its own `ports.go`, which plays the role of `*-ports.ts`. Go interfaces are satisfied implicitly, so a concrete type in another package (for example `conversation.Service` or `postgres.Messages`) satisfies `chat.Membership` or `chat.MessageAppender` without either package importing the other. `cmd/zalo` wires them together. There is **no** central `ports` package.
2. **`domain/` holds only values that cross unit boundaries.** A value used by only one unit lives in that unit's application package. For example, `media.Job` belongs in `core/application/media`, and `StateSnapshot` belongs in `client/application`. This matches the frontend, where `chat-domain.ts` is shared and process-specific state stays in that process's `application/`.
3. **Each unit has one `adapters/<technology>/` bucket.** There is no separate infrastructure layer. HTTP is the one exception: it gets a sub-package per surface (`http/chat`, `http/media` and so on), so handlers stay small.
4. **Add an `application/` package only where there are business rules.** `tools/load` and `tools/sim` are orchestration harnesses and stay as flat packages. In the frontend, `src/db` likewise has no `application/`.
5. **Contracts shared between units go in `contract/`.** The session registry is written by cs and read by core. Its key layout (`sess:{user}` hash), TTL and channel names move to `contract/presence`. Each unit implements its own side in its own `adapters/redis`: cs registers, core looks up. Neither unit imports the other.
6. **Composition stays in `cmd/zalo`.** One file per role remains the composition root and owns flags, readiness, drain and shutdown ordering.
7. **Don't scaffold empty packages.** Create a package in the same task that moves its first real code in.

## Dependency rules

The import-graph test `internal/architecture/dependencies_test.go` is rewritten to enforce this matrix. Test files are exempt, as before.

| Package | May import |
| --- | --- |
| `internal/domain/...` | stdlib, other `internal/domain/...` (no cycles) |
| `internal/contract/...` | stdlib, other `internal/contract/...` |
| `internal/platform/...` | stdlib, `internal/contract/...`, `github.com/google/uuid`. Not pgx or go-redis |
| `internal/<unit>/application/<x>` | stdlib, `internal/domain/...`, `internal/platform/breaker`, `internal/platform/ring`, files of its own package, the allowlist `github.com/google/uuid` and `golang.org/x/sync/singleflight`. **No** other application package (even in the same unit), adapters, contract, other units, or SDKs |
| `internal/<unit>/adapters/...` | its own unit's `application/...` and `adapters/...`, `internal/domain/...`, `internal/contract/...`, `internal/platform/...`, external SDKs, `migrations` (core postgres only) |
| `internal/tools/...` | `internal/client/...`, `internal/domain/...`, `internal/contract/...`, `internal/platform/...`, external libraries |
| `internal/testenv` | anything; production packages must not import it |
| `cmd/...` | anything |
| legacy packages (listed in the test) | anything in the new layout, plus the edges in `legacy.json` |

In addition:

- **Units are isolated.** `core`, `cs` and `client` never import one another. `tools` may import only `client`.
- **Server units can't reach client crypto.** The transitive check `TestServerCannotImportClientCrypto` stays, with roots `internal/core` and `internal/cs` and targets `internal/client/adapters/e2ee` and `internal/client/adapters/cryptosession` (plus `internal/e2ee` while it still exists).
- `legacy.json` and `legacy-ceiling.json` are re-keyed to the new task IDs. The JSON format doesn't change: the `task` field holds an integer code (R0 = 100, R1 = 101, R2 = 102, R3a to R3d = 103 to 106, R4 = 107, R5 = 108, R6a = 109, R6b = 110, R7 = 111, R8 = 112, R9a = 113, R9b = 114, R10 = 115, R11 = 116), and `readAllowances` accepts only 100 to 116. Rows may only be removed. R11 requires both files to be empty.

## Package disposition

| Existing package | New home |
| --- | --- |
| `contract/proto` | stays. Identity header names (`router.HeaderUser`, `router.HeaderDevice`) move into it |
| `domain/chat`, `domain/conversation` | stay. Delete the `var _ = conversation.Partitions` placeholder |
| `domain/identity` | keep `Caller`; key and mail records move to `core/application/identity` when they gain callers |
| `domain/media`, `domain/delivery`, `domain/audit` | deleted in R0, then recreated with real callers in `core/application/{media,delivery,audit}` |
| `adapter/http/chat` | `core/adapters/http/chat` |
| `router` | `core/application/chat` (use cases), `core/adapters/http/chat` (handlers, mapping, forward client), delivery scheduling moves to `core/application/delivery` |
| `store` | `core/adapters/postgres` (one file per repository); records move to the owning application package |
| `sequencer` | `core/application/chat` (sequencer, ownership policy), `core/adapters/redis` (leases, peers), `core/adapters/etcd` |
| `fanout`, `relay` | `core/application/delivery` and `core/adapters/{redis,postgres}` |
| `inbox` | `core/adapters/redis` |
| `registry` | `contract/presence` (schema) plus `cs/adapters/redis` (register) plus `core/adapters/redis` (lookup) |
| `members` | `core/application/conversation` (cache policy) and `core/adapters/postgres` |
| `media` | `core/application/media`, `core/adapters/http/media`, `core/adapters/filesystem`; `ValidFileName` moves to `domain/chat` |
| `keys` | `core/application/identity` and `core/adapters/http/keys` |
| `auth`, `tlsx`, `breaker`, `ring`, `httpx` | `platform/auth`, `platform/tlsx`, `platform/breaker`, `platform/ring`, `platform/httpx` |
| `metrics`, `trace` | `platform/observability/metrics`, `platform/observability/trace` |
| `cs` | `cs/application/session` and `cs/adapters/{tcp,redis,corehttp}`. The legacy files at the `internal/cs` root are removed in R8 |
| `cli` | `client/application` and `client/adapters/{tcp,http,filesystem,cryptosession,terminal}` |
| `e2ee` | `client/adapters/e2ee` |
| `load`, `sim` | `tools/load`, `tools/sim` |
| `testenv`, `migrations` | stay |

## Invariants carried over unchanged

Every invariant in the 2026-11-04 design still applies. The new layout must not weaken any of them:

- **Atomic append.** `MessageAppender.Append` is one Postgres transaction that keeps the current order: duplicate lookup, device-order check, recall target lock and racing-duplicate handling, partition epoch fence, insert, recall blanking plus audit, outbox insert, optional notify, commit. SQL and lock order do not change. No `pgx.Tx` crosses a port. The sequencer keeps its per-conversation mutex around allocation and append, loads MaxSeq lazily, resets its cache on any error, and does not advance on a duplicate.
- **Media saga.** `JobRunner.RunJob` runs its callback while the job row is still locked. `CompleteMedia` and job creation stay in one transaction. Audit rows tied to recall or a saga transition are written inside that same transaction.
- **Delivery.** A commit happens before the message is eligible for ACK or delivery. Duplicate SENDs still schedule fanout. The outbox row is deleted only after delivery succeeds, and the sweeper recovers anything the fast path missed. Delivery contexts are detached, and message and receipt bulkheads stay separate.
- **Ownership.** There are 16 partitions, chosen by `conv_id % 16`. Requests are forwarded at most one hop and re-signed. A fenced owner heals itself. etcd keeps its 2^40 offset.
- **Compatibility.** No schema, API, frame, error, flag, default, metric or client-file change. v1 `ERROR.ref` rules are kept, and auth, E2EE and TLS stay opt-in.
- **Lifecycle.** Shutdown drains HTTP, workers and fanout before it stops lease renewal and releases leases.
- **Teaching comments are preserved.** Teaching comments move with the code they explain.

## Migration sequence

Each task is one reviewable commit (or a short stack) that leaves every role buildable and every focused test green. The detailed steps, move maps and pinned signatures are in the implementation plan.

| Task | Result | Replaces old task |
| --- | --- | --- |
| R0 | Import-graph test rewritten for the unit matrix; fixtures cover each forbidden edge; Task 2 scaffolding pruned; `legacy.json` and ceiling re-keyed and stale rows removed | none |
| R1 | Pure moves into `platform/` and `contract/` (breaker, ring, httpx, tlsx, auth, metrics, trace, header names, presence schema, `ValidFileName` to `domain/chat`). No logic change | part of 11 |
| R2 | Atomic append and sequencer in `core/application/chat` and `core/adapters/postgres` | 3 |
| R3a to R3d | Router split: send, then sync and inbox, then receipts, then HTTP adapter and forwarding | 4 |
| R4 | Ownership, leases and membership | 5 |
| R5 | Direct delivery, outbox and sweeper | 6 |
| R6a, R6b | Media upload and download, then the saga | 8, 9 |
| R7 | Identity, keys and audit | 10 |
| R8 | cs unit | 11 |
| R9a, R9b | Client state and crypto, then client workflows and terminal | 12 |
| R10 | `tools/load`, `tools/sim` | 13 |
| R11 | Delete legacy packages, empty allowances, update the docs and add `backend/docs/architecture.md` in the frontend format, then run the full gate | 14 |

## Verification

The rules in the 2026-11-04 design still apply, with these additions:

- All Go and Docker gates run on the Mac. The cloud and VM shells have no Go toolchain.
- Integration runs use `docker compose --profile replica --profile etcd up -d --wait`, `ZALO_PG_REPLICA` and `ZALO_ETCD`, test databases only (`ZALO_TEST_DB=zalo_ca_verify`, `ZALO_TEST_REDIS_DB=12`), and `-p 1`.
- A skipped test that covers the replica, etcd, Postgres or Redis path a task touched counts as a **failed** gate for that task, not a pass.
- Every task records exact commands, exit codes and pass/skip counts in its PR body, following `docs/agent-output.md`.

## Out of scope

The following are out of scope:

- DeskFlow source
- Frontend code
- Schema changes
- New runtime dependencies
- Redesigning SQL or delivery semantics
- Moving `cmd/zalo` roles into separate binaries
