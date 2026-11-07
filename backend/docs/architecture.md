# Backend architecture

The backend follows the same clean architecture as the frontend (`frontend/docs/architecture.md`): plain values, application-owned ports and concrete adapters. The folders reflect runtime ownership, so a message stays easy to trace: `core` orders and stores it, `cs` holds the sockets, `client` is the terminal client, `tools` measure the other three. Inside each unit, `application/` holds the rules and `adapters/` holds everything that touches the outside world.

```mermaid
flowchart TD
  Cmd[cmd/chat: composition roots, flags, lifecycle] --> CoreA[core/adapters: HTTP, Postgres, Redis, etcd, filesystem]
  Cmd --> CsA[cs/adapters: TCP, Redis, core HTTP client]
  Cmd --> ClientA[client/adapters: TCP, HTTP, filesystem, e2ee, cryptosession, terminal]
  CoreA --> CoreApp[core/application: chat, conversation, delivery, media, identity, audit]
  CsA --> CsApp[cs/application/session: pure policies]
  ClientA --> ClientApp[client/application: engine, state, seal]
  CoreApp --> Domain[domain: chat, conversation, identity]
  CoreA --> Contract[contract: proto, presence]
  CsA --> Contract
  ClientA --> Contract
  CoreA --> Platform[platform: auth, breaker, httpx, observability, ring, tlsx, machine]
  CsA --> Platform
  ClientA --> Platform
  Tools[tools: load, sim] --> ClientA
  Tools --> Contract
  Tools --> Platform
```

Arrows show source dependencies. An application package never imports an adapter: at runtime it calls interfaces (its ports) that `cmd/chat` satisfies with adapters. `core`, `cs` and `client` never import one another; they meet only through `contract/` (the wire frames, the session-registry schema) and `domain/` (values used by more than one unit).

| Capability | Policy and ports | Adapters and composition |
| --- | --- | --- |
| Ordering, ACK, dedupe, recall (the atomic append) | `core/application/chat`: `send.go`, `sequencer.go`, `errors.go`, `modes.go`, `ports.go`; `domain/chat` | `core/adapters/postgres`: `messages.go` (`Append`), `recall.go`, `outbox.go`, `pool.go`; composed in `cmd/chat/corewire` and `cmd/chat/core.go` |
| Sync, history pages, inbox, read receipts | `core/application/chat`: `sync.go`, `inbox.go`, `receipts.go`, `senders.go` | `core/adapters/postgres` (`reads.go`, replica reads), `core/adapters/redis` (`inbox.go`, `receipts.go`), `core/adapters/http/chat` |
| Conversation ownership: 16 partitions, leases, fencing, fair share | `core/application/chat/ownership.go`; `domain/conversation` (`Partitions`, `PartitionOf`, `Owner`) | `core/adapters/redis` (`leases.go`, `peers.go`), `core/adapters/etcd` (`leases.go`), `core/adapters/http/chat/forward.go` (one-hop forward) |
| Membership cache and encryption mode | `core/application/conversation`: `cache.go`, `ports.go` | `core/adapters/postgres/membership.go` (NOTIFY invalidation in `listen.go`) |
| Direct delivery, fan-out bulkheads, outbox sweeper | `core/application/delivery`: `fanout.go`, `scheduler.go`, `sweeper.go`, `receipts.go` | `core/adapters/redis` (`publisher.go`, `recipients.go`, `presence.go`), `core/adapters/postgres/outbox.go` |
| Media upload, download, processing saga | `core/application/media`: `upload.go`, `download.go`, `job.go`, `processor.go`, `attachments.go` | `core/adapters/http/media`, `core/adapters/filesystem` (`blobs.go`, `scanner.go`, `preview.go`), `core/adapters/postgres` (`media.go`, `jobs.go`) |
| Device keys, prekeys, mailbox | `core/application/identity`; `domain/identity` (`Caller`) | `core/adapters/http/keys`, `core/adapters/postgres/keys.go` |
| Tamper-evident audit log | `core/application/audit` | `core/adapters/postgres/audit.go` |
| Session registry (who is on which CS) | `contract/presence` (key schema, TTL, channels) | cs writes it: `cs/adapters/redis/presence.go`; core reads it: `core/adapters/redis/presence.go` |
| Client sockets: HELLO, framing, v1/v2/v3 compatibility, ERROR.ref rewriting | `cs/application/session`: `cores.go` (core pick order), `retry.go`, `rate.go`, `cursors.go` | `cs/adapters/tcp` (`server.go`, `session.go`, `compat.go`), `cs/adapters/corehttp/client.go`, `cs/adapters/redis/subscriber.go`; composed in `cmd/chat/cs.go` |
| Client engine: durable outbox, window, go-back-N, sync, retry, when to seal | `client/application`: `engine.go`, `events.go`, `state.go`, `records.go`, `seal.go`, `ports.go` | `client/adapters/tcp` (frames, `lag.go`), `client/adapters/filesystem/state.go`, `client/adapters/cryptosession`, `client/adapters/http/upload.go`; composed in `cmd/chat/clientwire` |
| Client terminal | `client/application` (`Commands` and `Output` ports) | `client/adapters/terminal`: `repl.go`, `render.go`, `files.go` |
| Stress test and day simulation | none: orchestration harnesses | `tools/load`, `tools/sim`; `cmd/chat/load.go`, `cmd/chat/sim.go` |

Source paths are under `internal/` unless they start with `cmd/`. Each `application/` package is self-contained: it imports plain domain values and, at most, `platform/breaker` and `platform/ring`, so it can be tested with fakes and no database.

Read `domain/chat` → `core/application/chat/ports.go` → `send.go` to understand ordering and acknowledgement without Postgres, Redis or HTTP. Then read `core/adapters/postgres/messages.go` for the one transaction behind `Append`. For the client, read `client/application/engine.go` (semantic events in, commands out) and then `client/adapters/tcp/frames.go`, which translates frames to those events and commands.

## Ports belong to the consumer

Each application package declares the interfaces it needs in its own `ports.go`, the way the frontend uses `*-ports.ts`. Go interfaces are satisfied implicitly, so a concrete type in `core/adapters/postgres` satisfies `chat.MessageAppender` (declared in `core/application/chat/ports.go`) with no shared interface package between them. There is no central `ports` package. `cmd/chat` wires the pieces. The two unit-level exceptions worth knowing:

- `cs/application/session` is pure policy (no I/O), so it has no `ports.go`.
- `client/application` cannot import `contract/proto`, so it repeats a few wire constants (`SyncPageSize`, `KindRecall` and three error codes). `TestEngineConstantsMatchTheContract` in `client/adapters/tcp` pins them against the contract.

## Folder layout by layer

```text
cmd/chat/                        composition roots: one file per role (core, cs, cli, load, sim, ...)
  corewire/  clientwire/         the shared wiring that tests also start
internal/
  domain/                        plain values used by two or more units
    chat/  conversation/  identity/
  contract/                      what units agree on without importing each other
    proto/                       frames, DTOs, identity header names
    presence/                    session-registry schema, TTL, channel names
  platform/                      generic helpers, no business rules
    auth/  breaker/  httpx/  machine/  ring/  tlsx/  observability/{metrics,trace}/
  core/                          orders, stores and delivers messages
    application/{chat,conversation,delivery,media,identity,audit}/
    adapters/{http/{chat,keys,media},postgres,redis,etcd,filesystem}/
  cs/                            holds the client sockets
    application/session/
    adapters/{tcp,redis,corehttp}/
  client/                        the terminal client
    application/
    adapters/{tcp,http,filesystem,e2ee,cryptosession,terminal}/
  tools/                         measure the others (no application layer)
    load/  sim/
  testenv/                       real-service fixtures, test-only
    e2estack/
  architecture/                  the import-graph test that enforces this page
migrations/                      SQL (imported by core/adapters/postgres only)
```

## Dependency rules

`internal/architecture/dependencies_test.go` enforces this matrix on every production file. Test files are exempt (a test may compose any layers).

| Package | May import |
| --- | --- |
| `internal/domain/...` | stdlib and other `internal/domain/...` |
| `internal/contract/...` | stdlib and other `internal/contract/...` |
| `internal/platform/...` | stdlib, `internal/contract/...`, `github.com/google/uuid`. Not pgx or go-redis |
| `internal/<unit>/application/<x>` | stdlib, `internal/domain/...`, `internal/platform/breaker`, `internal/platform/ring`, its own package, `github.com/google/uuid`, `golang.org/x/sync/singleflight`. No other application package, no adapters, no contract, no other unit, no SDK |
| `internal/<unit>/adapters/...` | stdlib, any external SDK, `internal/domain/...`, `internal/contract/...`, `internal/platform/...`, its own unit's `application/...` and `adapters/...`; `migrations` for `core` |
| `internal/tools/...` | stdlib, any external library, `internal/client/...`, `internal/domain/...`, `internal/contract/...`, `internal/platform/...`. Not core, cs or another tool |
| `internal/testenv/...` | anything; no other production package may import it |
| `cmd/...` | anything |

In addition:

- Units are isolated: `core`, `cs` and `client` never import one another, and `tools` may use only `client`.
- Server units cannot reach client cryptography. `TestServerCannotImportClientCrypto` walks the imports transitively from `internal/core` and `internal/cs` and fails if it reaches `client/adapters/e2ee` or `client/adapters/cryptosession`.
- `TestOwnershipHasNoBackendImports` keeps the ownership policy free of Redis, etcd and `net/http`; `TestTCPAdapterHasNoSDK` keeps go-redis out of `cs/adapters/tcp` (Redis belongs to `cs/adapters/redis`, reached through ports).
- `TestNoLegacyPackagesRemain` fails if a production package sits outside this layout, and `legacy.json` (with its ceiling in `testdata/legacy-ceiling.json`) must stay `[]`. `TestNoKafkaInProductionImports` keeps the removed Kafka packages gone.
- Fixtures under `internal/architecture/testdata` hold one forbidden edge each (domain to Postgres, application to contract, application to a sibling, application to an SDK, a unit reaching another, a client reaching core, a tool reaching core, platform to Redis, a server reaching client crypto). `TestDependencyCheckerRejectsForbiddenFixtures` proves the checker rejects each, so the rule cannot go quietly dead.

## Invariants the layout does not change

Moving code between packages changed no behaviour. These still hold and each has a test next to the code that owns it:

- **Atomic append.** `Append` is one Postgres transaction in a fixed order: duplicate lookup, device-order check, recall target lock, partition epoch fence, insert, recall blanking plus audit, outbox insert, optional notify, commit. No `pgx.Tx` crosses a port. The sequencer keeps its per-conversation mutex, loads the max sequence lazily, resets its cache on any error and does not advance on a duplicate.
- **Delivery.** A commit happens before a message is eligible for ACK or delivery. The outbox row is deleted only after delivery succeeds, and the sweeper recovers what the fast path missed. Delivery contexts are detached; message and receipt bulkheads stay separate.
- **Ownership.** 16 partitions by `conv_id % 16`; forwarding is one hop and re-signed; a fenced owner heals itself; etcd keeps its 2^40 offset.
- **Media saga.** A job runs its step while its row is locked, and completion plus job creation stay in one transaction.
- **Compatibility.** No schema, API, frame, error, flag, default, metric or client-file change. Auth, E2EE and TLS stay opt-in.
- **Lifecycle.** Shutdown drains HTTP, workers and fan-out before it stops lease renewal and releases leases.

## Known exceptions

None. The allowance files are empty and the architecture test has no escape hatch.

The sections above describe the structure. `docs/qa/clean-architecture-results.md` records which checks were actually run, on which machine, and which were not.
