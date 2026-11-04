# Whole-backend Clean Architecture design

Date: 2026-11-04
Status: Spec and implementation plan accepted by the user on 2026-11-04 after review; implementation deferred to a new session.
Repository: backend
Worktree: `/Users/lap15231/.codex/worktrees/16e9/chat-onboard/backend`
Branch: `refactor/backend-clean-architecture`
Base: `ebb46e1`

## Intent and agreed direction

Make the whole Go backend easier to read by separating entities, application services/use cases, repository interfaces, transport handling, and infrastructure. The user selected layers across the backend, rather than layers nested inside each feature. This covers every existing Go package and command role, including the client and operational tooling shipped by this repository. DeskFlow source is outside scope; its compatibility remains required.

The user accepted the layout and reviewed migration plan on 2026-11-04 after the partition-rule and client-state dependency corrections. Implementation is deferred to a new session. No product code changes are part of this design/handoff session.

## Current structure and concrete problems

The project is organized around system responsibilities, not a uniform domain-driven architecture. Some useful ports already exist, including router.MemberChecker, fanout.MemberLister, and bus.Outbox. Preserve their narrow intent rather than adding interfaces indiscriminately.

* `internal/router/router.go` mixes HTTP parsing and error mapping with authorization, attachment resolution, ownership decisions, sequencing, receipt work, and delivery coordination. Its configuration exposes concrete store, sequencer, lease, inbox, and fanout implementations.
* `internal/sequencer/sequencer.go` depends on `*store.Store`, accepts `store.NewMessage`, and returns wire `proto.Message` values.
* `internal/store` owns message, media, key, audit, and job models together with SQL. Several persistence APIs expose wire types.
* `internal/media` combines HTTP, upload policy, filesystem access, metadata storage, and saga work; it imports `router.ValidFileName` for a shared rule. `internal/keys` likewise combines HTTP validation, application coordination, and persistence calls.
* CS combines socket and compatibility handling with concrete Redis subscriptions, registry access, and HTTP core calls. Kafka code mixes SDK operations with pump, consumer, and retry coordination.
* `cmd/zalo` is already a composition entry point and owns important process lifecycle behavior. Keep one module, one binary, and the existing roles.

Evidence: source inspection of router, sequencer, store Append, media, keys, store jobs, CS, bus pump, core wiring; package map in `docs/ONBOARDING.md`; existing milestone specs M5 and M8. CodeGraph is unavailable in this worktree because it has no index; inspection used targeted source reads.

## Goals, non-goals, and failure conditions

Goals:

1. A reader can find a business model, use case, required port, and concrete implementation by directory name.
2. Domain and application code do not depend on wire DTOs, HTTP/socket APIs, SQL drivers, Redis, Kafka, or filesystem implementations.
3. Handlers perform transport work and invoke application APIs. Business decisions are available without constructing an HTTP request.
4. Every current capability has a final home, with a runnable, testable migration phase for it.
5. Preserve teaching comments and update navigation so the distributed-system reasoning stays discoverable.

Non-goals: adding features; changing APIs, schema, runtime topology, defaults, deployment behavior, delivery semantics, cryptography, Go version, or dependencies; introducing microservices, an ORM, a DI framework, generic repositories, or a second migration system.

Failure conditions: a directory-only reshuffle that leaves inner layers coupled to infrastructure; separate repository calls that break a transaction; an enormous replacement patch without runnable intermediate states; claiming mocked coverage proves fencing or durable delivery; burying simple utility code behind artificial entity/service/repository triplets.

## Approaches considered

| Approach | Benefit | Cost | Decision |
| --- | --- | --- | --- |
| Layers across backend | Explicit global dependency direction; familiar places to find entities, services, ports, and implementations | A feature spans multiple layer directories | Selected by user |
| Layers within each feature | Feature changes stay nearby | Similar navigation to the current structure; repeated layer conventions | Not selected |

Migration is incremental within the selected architecture. A whole-backend target does not require a simultaneous cutover of every package. Each phase must leave all roles buildable; legacy bridges are tracked and removed before completion.

## Target layout

```text
cmd/zalo/                         command entry points, flags, composition, lifecycle
internal/
  domain/
    chat/                         Message, Attachment, Receipt, ordering values/rules
    conversation/                 membership, encryption-mode and shared partition values/rules
    media/                        Media, Job, step outcomes and state transitions
    identity/                     caller/device identities and public-key records
    audit/                        Event, verification report values
    delivery/                     session, inbox, outbox and committed-event values
    stats/                        conversation counters and pure update rules
    client/                       pending-message and state snapshot records for client ports
  application/
    chat/                         send, sync, recall, receipts; sequencing and owner routing
    conversation/                 membership lookup/cache policy, encryption enablement
    media/                        upload coordination, access, saga decisions
    identity/                     key directory, prekeys, mailbox use cases
    delivery/                     fanout coordination, relay, pump and consumer policies
    stats/                        counter processing, restoration and replay coordination
    audit/                        audit queries/verification use cases
    ports/                        narrow repository and external capability interfaces
    client/                       client outbox, sync, retry and encryption coordination
    load/                         load-run orchestration
    simulation/                   simulated workflow orchestration
  adapter/
    http/                         chat/media/keys/ops handlers and owner-forward client
    tcp/                          CS socket sessions and v1/v2/v3 compatibility
    kafka/                        event codecs and inbound delivery/stats/replay handlers
    cli/                          terminal interaction and command presentation
  infrastructure/
    postgres/                     shared pool + focused repository implementations
    redis/                        inbox, sessions, leases, membership invalidation, pubsub
    etcd/                         alternate lease backend
    kafka/                        producers, consumers, admin, transactions and offsets
    filesystem/                   media blobs, previews, atomic client state/key files
    security/                     token/signature operations, TLS, client crypto primitives
    observability/                metrics and tracing
  platform/
    breaker/                      pure resilience utility
    ring/                         pure endpoint-selection utility
    httpx/                        transport helpers used by outer layers only
  contract/
    proto/                        existing TCP/HTTP DTOs, frame codecs, identity headers
  testenv/                        real-service fixtures; test-only dependency
```

Names are deliberate: domain packages contain entities, application packages contain services/use cases, `application/ports` contains repository interfaces, and infrastructure contains repository implementations. No extra `entity` wrapper inside each domain package. Files are focused by use case or repository, not one giant service or interface file. Do not create empty directories before they have migrated code.

`domain/chat.Message` is distinct from `contract/proto.Message`; conversion functions live at adapter boundaries. Preserve field presence, timestamps, byte encoding, legacy kind representations, and sealed payloads exactly. Persisted client files and Kafka payloads are versioned contracts too; moving internal types must not alter them.

## Dependency rules

* Domain imports standard-library packages and other domain packages only, with no cycles. Keep shared values in their owning package; avoid a miscellaneous shared-entity package.
* Application imports domain, application ports, and the narrowly allowed pure platform helpers (`breaker`, `ring`). Ports import domain and standard library only. Neither imports adapters, infrastructure, contracts, cmd, or testenv in production files.
* Adapters import application APIs, domain, contracts, and transport helpers. They depend on capability interfaces for external I/O; SDK clients are supplied by composition, not instantiated inside handlers.
* Infrastructure implements ports and may import domain, ports, contracts where storage/broker compatibility requires codecs, and pure helpers. Infrastructure packages do not import adapters. Shared event DTO conversion needed by both Kafka directions lives in `contract/proto`.
* `cmd/zalo` may import all outer layers to construct the process. It owns concrete dependency choices, flags, configuration, readiness, cancellation, and shutdown sequencing. No business decisions in role functions.
* Cross-feature application cooperation uses ports with domain inputs/results rather than importing a neighboring concrete service. No service locator, global database, or generic CRUD repository.
* `testenv` imports are allowed in tests only. Real integration tests may compose multiple layers. Architecture checks inspect production imports and separately prevent server packages from importing client crypto.

Enforce the final matrix with a repository-local Go architecture test using the Go parser/import graph. During migration, maintain an explicit list of legacy packages and allowed temporary edges; each entry has an owning phase. Reject new exceptions, delete completed exceptions, and require an empty list at the end.

## Responsibilities and critical seams

### Models and validation

Extract meaningful entities and value types from proto/store. Pure content, filename, state, and identifier rules belong with the appropriate domain. HTTP body limits, JSON decoding, headers, status codes, Range responses, protocol rewrites, and transport timeouts belong to adapters. Application services enforce authorization, membership, attachment readiness, and mode decisions using ports. Database-backed concurrency rules remain enforced inside atomic infrastructure operations, even if pure checks also exist above them.

Errors use domain errors for invalid business states and application/port errors for dependency/ownership failures. Adapters translate them to the current response contract, including retry metadata, expected dev_seq, and ERROR.ref rules. Do not leak pgx, Redis, or Kafka errors through application interfaces.

### Chat and atomic append

`application/chat` owns Send, Sync, Recall, Delivered, Read, and Inbox use cases, with focused structs rather than one universal service. Sequencing is application coordination: retain the per-conversation mutex around sequence allocation AND append, lazy MaxSeq loading, cache reset on any error, and no advancement for a duplicate.

The append port exposes one atomic operation using domain input/result types: allocated sequence, epoch/partition, authorized sender, content, retry identity; result includes committed message and duplicate status. The implementation stays in Postgres and preserves the actual order in Store.Append: duplicate lookup; device-order check; recall target locking/racing-duplicate handling; partition epoch fence; insert; recall blanking and audit when applicable; outbox insert; optional notify; commit. A returned success must establish commit or resolve to an existing committed duplicate. SQL transactions never escape through the port.

Do not implement separate InsertMessage, SaveDedupe, SaveRecall, WriteAudit, and EnqueueOutbox calls from the use case. They cannot provide the current atomic guarantee. Keep SQL and lock order intact in the first extraction; readability changes and SQL redesign must not share a phase.

Owner selection, fair-share acquisition, one-hop forwarding, and fenced-owner healing remain explicit. Forwarding transports identities and re-signs requests as today. Transport headers are mapped into an application routing value so application code never accepts an http.Request.

### Delivery, Kafka, and stats

Delivery services depend on membership, inbox/session, publisher, outbox, lease, and bounded-executor capabilities. Redis pipelining stays encapsulated behind batch capability methods, not Redis types in ports. Keep detached delivery contexts, trace propagation, separate message/receipt bulkheads, and recovery on spill or failure.

Direct mode schedules fast fanout (also for duplicate SEND) and deletes the outbox row only after success. Kafka mode wakes the partition pump, including on duplicate SEND, and does not run direct fast fanout. No promise that socket ACK transmission precedes background execution; the required ordering is database commit before ACK eligibility or delivery scheduling.

The shared `conversation.Partitions = 16` and `conversation.PartitionOf(convID int64) int` rule (`int(convID % conversation.Partitions)`) live in domain/conversation. Sequencing, stats rules, Kafka codecs, replay and topic provisioning use that domain rule; no domain or infrastructure package imports application/chat for partition calculation. Extract this rule before moving stats pure transitions. Preserve transactional producer identity/fencing, publish-before-delete, replay/DLQ policy, consumer dedupe and offset ordering, partition revocation handling, and stats restoration. Kafka SDK transaction operations and callbacks stay in infrastructure, with application-facing batch/assignment capabilities that retain their existing atomic grouping. Do not reduce Kafka transactions to independent publish and commit callbacks with weaker guarantees.

### Media, identity, and audit

Media services coordinate metadata repositories and blob ports; filesystem implementations own paths, chunk I/O, hashing streams, preview effects, and atomic writes. HTTP Range semantics stay in the adapter. Keep resumability, current limits, attachment authorization, and quarantine behavior.

The job repository port retains a scoped callback operation corresponding to current RunJob: claim a due job under SKIP LOCKED, invoke the application step/compensation decision while the job remains locked, persist transition/media state/audit, then commit. Callbacks use domain types and blob ports, never pgx.Tx. This deliberately preserves the existing lock duration and idempotent-effect retry model. CompleteMedia and initial job creation remain one database transaction. Audit writes coupled to recall or saga transitions remain in those transactions rather than going through a separately committing audit service.

Identity services own public-key publication, atomic one-time-prekey consumption, device listing, mailbox ownership/acknowledgment, and conversation encryption-mode coordination. Token checking and request signing are security capabilities used at ingress/egress. Server code handles sealed content and key material as opaque values; it never imports client E2EE primitives. Auth, E2EE, and TLS stay opt-in.

### Client and tools

Client application services own durable enqueue-before-SEND, retry state, sync progression, and encryption coordination. Domain/client owns PendingMessage and StateSnapshot records crossing persistence ports; snapshots carry cursors, pending messages, per-conversation device sequences and incarnation, without wire tags or filesystem details. ClientStateStore Load/Save/SaveLazy methods exchange those domain snapshots. Application owns mutation, incarnation recovery, snapshot capture and write ordering; filesystem owns private JSON codecs and paths supplied by composition. Neither ports nor filesystem imports application/client, and ports never expose clientcrypto implementation types. Preserve existing concurrent-save guarantees when separating snapshots from persistence. Filesystem infrastructure preserves current file names, JSON formats, permissions, Save versus SaveLazy behavior, group commit, and stored-ciphertext reuse. The existing internal/e2ee code becomes client-only security infrastructure; server import checks enforce that boundary. TCP/HTTP clients are adapters wired for the client by cmd.

Load and simulation application packages orchestrate scenarios through transport/control ports; executable flags and terminal output stay in cmd/CLI adapters. They may depend on the client application APIs but no server application imports them. Testenv remains test infrastructure. Operational commands use application audit/stats services and outer admin adapters as appropriate; schema embedding remains under migrations and is invoked by Postgres infrastructure.

## Package disposition (complete existing internal package inventory)

| Existing packages | Final ownership |
| --- | --- |
| proto | contract/proto; domain copies only for genuine business values |
| router | application/chat + conversation; adapter/http/chat; delivery orchestration extracted |
| sequencer | domain/conversation partition rule; application/chat sequencing + lease ports; infrastructure/redis and etcd |
| store | domain models + application ports + focused infrastructure/postgres repositories |
| fanout, relay | application/delivery; infrastructure Redis/Postgres effects |
| bus | application/delivery + stats policies; adapter/kafka contracts/handlers; infrastructure/kafka SDK |
| inbox, registry | domain/delivery values; infrastructure/redis implementations |
| members | application/conversation cache policy; Redis/Postgres invalidation/repository infrastructure |
| media | domain/media + application/media + adapter/http/media + infrastructure/filesystem |
| keys | domain/identity + application/identity + adapter/http/keys |
| auth, tlsx | domain/identity values as needed; infrastructure/security; HTTP identity adapters |
| e2ee | infrastructure/security/clientcrypto only; no server import |
| cli | domain/client snapshots + application/client + adapter/cli and transport clients + filesystem persistence |
| stats | domain/stats + application/stats + Kafka infrastructure/adapters |
| load, sim | application/load and simulation + CLI/HTTP control adapters |
| breaker, ring, httpx | platform utilities, subject to dependency rules above |
| metrics, trace | infrastructure/observability; application instrumentation through narrow ports where needed |
| testenv | test-only fixtures updated alongside moved tests |

## Migration sequence and review boundaries

This is the design-level sequence, not the task-by-task implementation plan. Every phase migrates tests with code, updates composition/imports, removes its bridges where possible, and leaves the repository runnable.

| Phase | Independently reviewable result | Required evidence |
| --- | --- | --- |
| 0. Baseline and contracts | Inventory routes, frames, Kafka records, persisted files, flags, metrics and lifecycle; add import checks with explicit legacy allowances | Build and existing focused/full tests with skips recorded; freeze relevant contract fixtures |
| 1. Domain and append boundary | Extract core values/errors and narrow ports; Postgres append implements the atomic contract; sequencer uses it | Dedupe, device ordering, stale-owner fencing, recall/audit/outbox rollback and concurrent-append integration tests |
| 2. Chat and conversation services | Move use cases and owner routing out of router; thin HTTP handlers and DTO mappings | SEND/SYNC/receipt/forwarding, membership invalidation, mode enforcement, replica fallback and compatibility tests |
| 3. Delivery, leases, Kafka, stats | Move fanout/relay/pump/consumer policies and external implementations; wire both delivery modes | Bulkheads, post-commit recovery, Redis/etcd ownership, broker fencing, redelivery, DLQ/replay, stats restoration tests |
| 4. Media | Separate HTTP, application/saga, SQL and blob operations | Resume/hash/access/Range tests; complete+job atomicity, crash recovery, compensation and quarantine integration tests |
| 5. Identity and audit | Separate key/mail use cases, security implementations and audit queries | Auth configured/unconfigured, prekey concurrency, mailbox ownership, E2EE enablement and audit-chain/transaction tests |
| 6. CS and process composition | Isolate socket sessions/compatibility and external clients; finish core/CS lifecycle wiring | v1/v2/v3 behavior, ERROR.ref, TLS, failover/retry budgets, bounded queues and graceful-drain tests |
| 7. Client, tools and closure | Separate CLI client state/crypto, load/sim and ops; delete old packages/bridges and all architecture exceptions | Client persistence/ciphertext retry tests, role smoke tests, full integration gate and DeskFlow transport validation |

During phases 1–6, a temporary legacy bridge is allowed only at the outer edge, may delegate into the new implementation, and must not duplicate business logic or weaken import rules. No permanent type aliases from domain/application back to proto/store. Later-phase ports are introduced when needed by an earlier phase and get real implementations or explicit legacy adapters at that time.

Each phase has its own commit/revert boundary. Do not rollback by mixing old/new halves of an append transaction, Kafka transaction, or media job transition. No schema changes are expected, so code rollback retains the current data format.

## Verification and acceptance

Use existing real-service fixtures for Postgres/Redis/Kafka/replica/etcd guarantees. Small deterministic fakes are allowed for pure application decision tests; they supplement existing integration tests and never replace them. Characterize current behavior before extraction. Tests for wiring-only moves should reuse existing behavioral tests rather than duplicate the implementation.

Per phase: format changed Go files, run focused affected tests with `-p 1`, run `go build -o bin/zalo ./cmd/zalo`, and enforce architecture checks. At integrated milestones run `go vet ./...` and `go test -p 1 -race -v ./...` with required service env configured; final `scripts/qa.sh gate` must have no skipped infrastructure coverage. Record versions, env names, failures and skips using docs/agent-output.md. Use test databases only: check ZALO_TEST_DB and ZALO_TEST_REDIS_DB overrides; never use demo DB `zalo` or Redis DB 0. Do not launch destructive chaos drills or overlap suites that manipulate shared containers.

Final acceptance:

* Every inventory row has migrated; no legacy packages or allowances remain.
* Domain/application import rules pass; server code cannot import client crypto.
* The same CLI roles, flags, endpoints, frame/error semantics, Kafka payloads, persisted state formats, schema, and runtime defaults remain compatible.
* ACK is possible only after durable commit; retries retain identifiers and ciphertext; stale owners are fenced; direct/Kafka durable recovery works; media and audit guarantees remain intact.
* Full backend gate and appropriate DeskFlow transport checks pass with explicit evidence. Load/simulation smoke comparisons use the same scenario/environment and record a baseline before extraction; unexplained regressions are investigated, not dismissed as refactor overhead.
* README, ONBOARDING, CLAUDE/AGENTS package maps and backend skill references are updated where relocation makes them stale; milestone specs retain historical intent and receive clear links to the new code map.

## Builder choices and review checkpoints

The author proposes phased migration, the exact directory names, application-owned ports, separate wire/domain types, preserved coarse atomic operations, and scoped media-job callbacks. These are choices for the user to review, not previously stated user requirements.

The implementation planner decides exact narrow signatures, file splits, test relocation, and commit sizes from inspected source. It must identify every method needed by the first migrated slice, preserve existing errors/behavior, and avoid introducing speculative ports. No new runtime dependencies or externally visible changes are authorized by this document.

Independent builder check found no important unanswered planning questions. At the user’s request, the implementation plan has been drafted alongside this spec for joint review: [implementation plan](../plans/2026-11-04-backend-clean-architecture.md). The user has now accepted both documents after review and requested a new-session handoff. Product implementation is deferred to that session; see [session handoff](../../qa/HANDOFF-2026-11-04-clean-architecture.md).
