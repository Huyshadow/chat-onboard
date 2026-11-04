# Whole-backend Clean Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Spec and plan accepted by the user on 2026-11-04. Native execution selected in the implementation session, with one draft stacked PR per task.

**Goal:** Refactor every Go backend capability into explicit domain, application, adapter, and infrastructure layers while preserving current behavior.

**Architecture:** Layers span the backend. Domain owns entities and pure rules; application owns use cases and narrow ports; adapters translate external contracts; infrastructure implements I/O. Migration proceeds through working slices, with atomic operations preserved and temporary bridges removed before completion.

**Tech Stack:** Existing Go 1.26.10 module, pgx/Postgres, go-redis/Redis, franz-go/Kafka, existing etcd JSON gateway, filesystem, TCP and HTTP. No added runtime dependencies.

**Spec:** [Whole-backend design](../specs/2026-11-04-backend-clean-architecture-design.md)

**Status:** Accepted by the user on 2026-11-04 after review and dependency corrections. Implementation is in progress using native execution. Task 1 evidence is recorded in [the baseline](../../qa/clean-architecture-baseline.md). See [session handoff](../../qa/HANDOFF-2026-11-04-clean-architecture.md).

## Global Constraints

- One module, one binary, and the existing roles.
- No new runtime dependencies or externally visible changes are authorized by this document.
- Domain imports standard-library packages and other domain packages only, with no cycles.
- Ports import domain and standard library only.
- Application must not import adapters, infrastructure, contracts, cmd, or testenv in production files; only pure platform/breaker and platform/ring helpers are allowed.
- Server code handles sealed content and key material as opaque values; it never imports client E2EE primitives.
- Preserve 16 partitions and `conv_id % 16`.
- SQL transactions never escape through the port.
- CompleteMedia and initial job creation remain one database transaction.
- Auth, E2EE, and TLS stay opt-in.
- No schema changes are expected. Keep `migrations/001_init.sql` as the only schema system.
- Preserve teaching comments, public contracts, Kafka records, client file formats, flags, defaults, metrics, and shutdown ordering.
- Test databases only: inspect ZALO_TEST_DB / ZALO_TEST_REDIS_DB; never truncate demo database `zalo` or Redis DB 0. Run integration packages serially with `-p 1`.
- Every task includes wiring, corresponding moved tests, and removal of its obsolete bridges where consumers have migrated. Do not scaffold empty packages.

## Review Focus

1. An append commit succeeds but the reply is lost: retry returns the original identity/sequence, and delivery remains recoverable. Tasks 3, 4 and 6.
2. An owner changes while a forwarded request is in flight: no forwarding loop or stale commit; sequence cache reloads safely. Tasks 3–5.
3. An external effect completes before cancellation or crash: pump rows and saga jobs retain correct retry state without broken atomicity. Tasks 7 and 9.
4. Type conversion changes a zero/nil field, timestamp, sealed byte slice, or error reference: old clients and stored state must still work. Tasks 1, 2, 4, 8 and 12.
5. Shutdown overlaps background delivery, partition revocation, or cursor traffic: drain finishes before lease release, queues stay bounded, and no work is silently lost. Tasks 6–8 and 11.

## File and interface conventions

Use the exact layer roots in the spec. The tables below list principal new files; a moved test keeps its basename next to the package under test, with cross-layer scenarios in an external `_test` package if needed. Where an old file contains multiple responsibilities, split it into the listed destination files rather than copying its whole body into each one.

In signatures below, `chat`, `media`, `identity`, `delivery`, `conversation`, `audit`, and `stats` refer to `internal/domain/<name>`. `appchat` refers to `internal/application/chat`. Business records preserve all existing fields initially. Do not rename fields, alter units, change enum representations, or redesign SQL during extraction. A planned exported signature may be extended only when a real existing call requires it, with all consumers changed in the same task and the plan updated before committing.

Shared ports live in focused files under `internal/application/ports`; there is no all-purpose Repository or Services interface. Infrastructure constructors receive concrete pools/SDK clients from `cmd/zalo`, while use-case constructors receive ports. Expected domain-specific error mappings must be pinned before a concrete dependency is replaced.

## Task 1: Record baseline and install architecture guardrails (phase 0)

**Files:** Create `internal/architecture/dependencies_test.go`, `internal/architecture/legacy.json`, `internal/contract/proto/compatibility_test.go`, `docs/qa/clean-architecture-baseline.md`; move `internal/proto/frame.go`, `messages.go`, `keys.go`, `envelope.go` and their tests to `internal/contract/proto/`; modify production/test imports, `cmd/zalo/main_roles_test.go`, `.github/workflows/gate.yml` if explicit paths require it.

**Consumes:** Existing routes, frames, fixtures, command roles and package inventory.
**Produces:** Stable contract package; architecture checks `TestLayerDependencies`, `TestServerCannotImportClientCrypto`, `TestLegacyAllowanceCannotGrow`; legacy entries keyed by package/import edge and assigned to a numbered task. Temporary `internal/proto` aliases may serve legacy callers only, with removal owned by Task 14.

- [x] Record branch/base, dirty state, Go version, service availability, test override names, and test/role baseline in the QA document. Capture existing route/frame/error/Kafka/client-file shapes using source and current tests; do not infer behavior from a clean build.
- [x] Add dependency-check fixtures containing forbidden domain→Postgres, application→proto and server→clientcrypto imports. Verify the checker rejects each fixture; keep fixture packages out of the build.
- [x] Move wire codecs unchanged; add `TestContractRoundTripPreservesLegacyFields` using representative v1/v2/v3 messages, attachment, recall, nil/empty sealed content, timestamp, SYNC receipts and ERROR.ref. Compare against captured pre-move contract fixtures, not values generated by the new mapper itself.
- [x] Run `go test -p 1 ./internal/architecture ./internal/contract/proto ./cmd/zalo`; run baseline `go vet ./...` and `go test -p 1 -race -v ./...` with configured services. Log unavailable services/skips; they are unresolved coverage, not passes. Capture a healthy load/simulation scenario and exact settings for final comparison without chaos.
- [x] Commit only this task as `refactor: establish architecture and compatibility baseline`.

## Task 2: Extract domain entities and boundary mappings (phase 1)

**Files:** Create `internal/domain/chat/{message,errors,validation}.go`, `internal/domain/conversation/{conversation,partition}.go`, `internal/domain/media/{media,job}.go`, `internal/domain/identity/{identity,keys}.go`, `internal/domain/delivery/{inbox,session,outbox}.go`, `internal/domain/audit/event.go`, `internal/domain/stats/counter.go`; create `internal/adapter/http/chat/mapping.go` and `internal/adapter/kafka/mapping.go`. Modify model consumers as each boundary is introduced; keep legacy wrappers outer-facing.

**Consumes:** Contract records and existing store records.
**Produces:** `chat.Message`, `chat.Attachment`, `chat.NewMessage`, `chat.Receipt`, `chat.OutOfOrderError`; `media.Media`, `media.Job`, `media.StepOutcome`; identity key/mail records; audit records; delivery inbox/session/outbox records; `stats.Counter`; `conversation.Partitions = 16` and `conversation.PartitionOf(convID int64) int` returning `int(convID % conversation.Partitions)`. The shared partition rule lives in domain, never application, so stats rules, sequencers, Kafka codecs and infrastructure can all use it without reversed dependencies. `chat.NewMessage` initially preserves `store.NewMessage` fields including sequence/epoch/partition; `chat.Message` preserves proto.Message fields. Domain records have no wire JSON tags or driver methods.

- [ ] Add domain-rule tests for the existing identifier/body/filename/recall limits. Add mapper fixture tests for nil attachments, recalled originals, empty normal-kind values, millisecond timestamps and opaque sealed bytes; observe missing-function/test compilation failure before introducing each boundary.
- [ ] Extract pure rules and records; use explicit mappings in adapters and persistence codecs. Keep storage-specific records private to Postgres where they have no business meaning. Extract stats pure transitions from `internal/stats/stats.go` unchanged, replacing their sequencer helper dependency with `conversation.PartitionOf`. Move the partition rule in this task before extracting the counter; retain legacy sequencer constant/delegating function only for unmigrated callers until Task 14. Add `TestPartitionOfPreservesMapping` for every partition residue and representative conversation IDs, and retain `TestPartitionCountMatches` to check the database count against the domain constant.
- [ ] Run `go test -p 1 ./internal/domain/... ./internal/adapter/http/chat ./internal/adapter/kafka ./internal/contract/proto ./internal/architecture` and the existing affected legacy tests. Confirm round trips against Task 1 fixtures.
- [ ] Commit as `refactor: separate business entities from wire and storage types`.

## Task 3: Preserve atomic append behind a repository port (phase 1)

**Files:** Create `internal/application/ports/{messages,epochs}.go`, `internal/infrastructure/postgres/{pool,messages,recall,audit_tx,outbox}.go`, `internal/application/chat/sequencer.go`; move `internal/sequencer/sequencer_test.go` and append/recall/isolation tests from `internal/store` to their new owners. Modify `internal/store/store.go`, `internal/sequencer/sequencer.go` and `cmd/zalo/core.go` for temporary bridges.

**Consumes:** Task 2 domain records.
**Produces:** `ports.MessageAppender` with `MaxSeq(context.Context, int64) (int64,error)` and `Append(context.Context, chat.NewMessage) (chat.Message,bool,error)`; `ports.PartitionEpochReader` with `PartitionEpoch(context.Context,int) (int64,error)`; `appchat.NewSequencer(ports.MessageAppender) *Sequencer`; `Sequencer.Append(context.Context,int64,chat.NewMessage) (chat.Message,bool,error)`. Postgres implements the complete atomic operation; no public pgx.Tx.

- [ ] Retain `TestAppendDedupes`, `TestDevSeqRetryIsDup`, `TestDedupeRejectsIDReuseAcrossConvs`, `TestAppendFencesOldEpoch`, `TestRecallRaceIsDuplicate`, `TestRecallIsAudited`, and `TestConcurrentAppendsGetDenseSeq` under the new boundary. Add `TestAppendRollbackLeavesNoMessageOutboxOrRecallAudit` using a controlled failed outbox insert in a test transaction/schema fixture.
- [ ] Run focused tests against the unimplemented port to expose the missing boundary. Extract SQL in its existing order, including racing duplicate handling and lock order; no SQL redesign. Move sequence cache, error-reset and duplicate logic unchanged.
- [ ] Run `go test -p 1 -race -v ./internal/infrastructure/postgres ./internal/application/chat ./internal/store ./internal/sequencer ./internal/architecture` with Postgres configured. Verify the rollback case checks original content, audit count, message count and outbox count.
- [ ] Commit as `refactor: isolate atomic message persistence and sequencing`.

## Task 4: Extract chat and conversation use cases (phase 2)

**Files:** Create `internal/application/chat/{send,sync,recall,receipts,inbox,errors}.go`, `internal/application/conversation/{membership,mode}.go`, `internal/application/ports/{membership,chat_reads,inbox,ownership,forwarding,attachments,delivery,observability}.go`, `internal/adapter/http/chat/{handler,errors,identity,forward}.go`; split `internal/router/{router,e2ee,senders}.go`; modify `cmd/zalo/core.go`. Relocate router tests alongside HTTP adapters; pure decision tests go beside application services.

**Consumes:** Sequencer from Task 3 and domain records. Introduce real legacy adapters for delivery/leases/media until Tasks 5–10 replace them; do not inject nil placeholders into running roles.
**Produces:** `appchat.SendCommand` with `Caller identity.Caller`, `Message chat.NewMessage`, `Forwarded bool`; `appchat.SendResult` with `Message chat.Message`, `Duplicate bool`; `SendService.Execute(context.Context,SendCommand) (SendResult,error)`. `chat.SendRequest` contains `Caller identity.Caller`, `Message chat.NewMessage`, and `Forwarded bool`; `ports.Forwarder.Send(context.Context,conversation.Owner,chat.SendRequest) (chat.Message,error)` uses that domain request record to avoid ports importing application. The use case maps SendCommand into SendRequest explicitly. `ports.Membership` exposes current IsMember/Members signatures. Sync/read/receipt APIs use domain request/result records retaining current inputs and pagination information.

- [ ] Pin existing `TestNonMemberIsForbidden`, `TestForwardToOwner`, `TestForwardIsResigned`, `TestRecallForwardedKeepsNotAllowed`, `TestOutOfOrderIs409`, `TestPageByBytes`, `TestSyncReadsYourWrites`, `TestSyncServedByReplicaWhenFresh`, `TestReadIsClamped`, and mode/attachment tests. Add an application test whose caller context is cancelled immediately after successful append; delivery scheduling must remain recoverable.
- [ ] Implement focused application services and narrow read/cursor/attachment/ownership ports using existing behavior. Keep the 200-row and 512-KiB SYNC bounds, final receipt snapshot behavior, member checks, and replica-to-primary fallback. Move HTTP decoding, signing, single-hop marker mapping, error translation and metrics recording into adapters.
- [ ] Add `TestForwardedRequestNeverForwardsAgain` and mapper error-fixture cases for ERROR.ref, expected sequence and retry metadata; verify their failure before changing the relevant boundary.
- [ ] Run `go test -p 1 -race -v ./internal/application/chat ./internal/application/conversation ./internal/adapter/http/chat ./internal/router ./internal/architecture` with Postgres/Redis and replica for RYW cases. Build `./cmd/zalo`.
- [ ] Commit as `refactor: extract chat use cases from HTTP routing`.

## Task 5: Separate leases and membership infrastructure (phase 3)

**Files:** Create `internal/application/chat/{ownership,partition}.go`, `internal/application/conversation/cache.go`, `internal/application/ports/leases.go`, `internal/infrastructure/redis/{leases,directory,membership}.go`, `internal/infrastructure/etcd/leases.go`, `internal/infrastructure/postgres/membership.go`; move `internal/sequencer/{lease,peers,etcd}.go` responsibilities and `internal/members/members.go`; modify core composition.

**Consumes:** Domain `conversation.Owner` and ports from Task 4.
**Produces:** Ownership coordinator methods `Epoch(int)(int64,bool)`, `Owner(context.Context,int)(conversation.Owner,bool,error)`, `TryAcquireWithinShare(context.Context,int)(int64,bool,error)`, `Fenced(context.Context,int,int64,int64) error`, `Run(context.Context)`, `Release(context.Context)`. Existing leaseBackend operations become the narrow LeaseBackend port using domain values. Partition count and calculation come from Task 2 `conversation.Partitions` and `conversation.PartitionOf`; ownership policy stays in application/chat. No domain or infrastructure caller imports application/chat to calculate a partition.

- [ ] Move existing lease/fairshare/claim/etcd and membership-cache tests. Add the architecture assertion that coordinator production imports contain no Redis client or etcd HTTP operations; observe failure against the extracted-but-still-coupled source.
- [ ] Separate fair-share/renewal policy from Lua, pubsub and JSON-gateway operations. Keep Redis epoch behavior, etcd 2^40 offset, stable node claims, cache singleflight/TTL, invalidation race protection and fenced healing intact.
- [ ] Run `go test -p 1 -race -v ./internal/application/chat ./internal/application/conversation ./internal/infrastructure/redis ./internal/infrastructure/etcd ./internal/architecture`; require real Redis/etcd for handover and fencing. Include `TestEtcdPausedOwnerIsFenced`, `TestLoadAfterInvalidationIsNotShared`, and `TestHandoverUnderLoad` at its new adapter test path.
- [ ] Commit as `refactor: separate ownership and membership policies from backends`.

## Task 6: Extract direct delivery and durable recovery (phase 3)

**Files:** Create `internal/application/delivery/{fanout,receipts,executor,relay}.go`, `internal/application/ports/{sessions,publisher,outbox,executor}.go`, `internal/infrastructure/redis/{inbox,receipts,sessions,publisher}.go`, `internal/infrastructure/postgres/{relay,outbox_batch}.go`; migrate `internal/fanout`, `internal/relay`, `internal/inbox`, `internal/registry` and router background-job code; modify `cmd/zalo/core.go`.

**Consumes:** Domain messages/cursors/sessions, membership port and Postgres pool. **Produces:** `DeliveryService.Deliver(context.Context,chat.Message) error`; `Scheduler.Schedule(context.Context,chat.Message) bool`; `Scheduler.Wait()`; `ports.OutboxCompletion.DoneOutbox(context.Context,int64,int64) error`; `ports.StaleOutbox.ClaimStale(context.Context,time.Duration,int,func(chat.Message)error)(int,error)`. Claim callback retains current locking/retry semantics. Redis batching is exposed as domain batch operations with no redis.Pipeliner in ports.

- [ ] Move inbox/session/fanout/relay/batched-completion tests. Retain `TestFanoutSpillsWhenFull`, `TestReceiptsHaveTheirOwnBulkhead`, `TestNoBackgroundAfterWait`, `TestOutboxCompletionFailureKeepsDurableRows`, `TestUnregisterFromStaleNode`, and `TestSweeperDeliversWhenFastPathDies`.
- [ ] Add `TestDuplicateSendSchedulesDirectRecovery` and `TestCancelledRequestDoesNotCancelCommittedDelivery`; fail before replacing scheduler dependencies. Preserve detached timeouts, traces, separate bulkheads, monotone cursors, bounded batching and outbox delete-after-success.
- [ ] Run `go test -p 1 -race -v ./internal/application/delivery ./internal/infrastructure/redis ./internal/infrastructure/postgres ./internal/adapter/http/chat ./internal/architecture`; build core/CS roles. Verify notification-enabled lab and normal SkipNotify polling remain distinct.
- [ ] Commit as `refactor: isolate direct delivery and outbox recovery`.

## Task 7: Separate Kafka delivery and statistics (phase 3)

**Files:** Create `internal/application/delivery/{pump,pumps,consumer,replay,redrive}.go`, `internal/application/stats/{process,restore}.go`, `internal/application/ports/{broker,statistics}.go`, `internal/adapter/kafka/{delivery,stats,codec}.go`, `internal/infrastructure/kafka/{producer,consumer,topics,admin,restore}.go`; migrate `internal/bus` and remaining `internal/stats`; modify `cmd/zalo/{core,kafka,poison,slo}.go`.

**Consumes:** Domain events/stats and Tasks 5–6 ports. **Produces:** `ports.EventProducer.Publish(context.Context,[]chat.Message) error`, `Close()`; `ports.PartitionOutbox.OutboxPartition(context.Context,int,int)([]chat.Message,error)` and `DeleteOutbox(context.Context,[]delivery.OutboxKey) error`; domain broker record/batch results for inbound handlers. EventProducer.Publish means one committed Kafka transaction for the whole batch. Stats processing exposes a whole consume-transform-produce-offset transaction capability implemented in Kafka infrastructure, not separate non-atomic methods.

- [ ] Move existing bus/stats tests; add contract fixtures comparing Kafka key bytes, partition, headers and value JSON with Task 1. Retain current transactional IDs, consumer groups and topic names. Kafka record codecs, replay and topic provisioning use Task 2 `conversation.PartitionOf` / `conversation.Partitions`, not application/chat or a legacy sequencer helper.
- [ ] Pin crash-after-publish-before-delete, cancellation after committed publish, fenced producer termination, rebalance/revocation, replay filtering, poison/DLQ and stats restore cases before replacing dependencies. Verify retry republishes retained rows and cannot acknowledge a later failed record early.
- [ ] Extract application policy and SDK I/O without altering transaction/offset boundaries. Broker errors map to explicit port failure categories (fenced, transient, permanent) used by application decisions.
- [ ] Run `go test -p 1 -race -v ./internal/application/delivery ./internal/application/stats ./internal/adapter/kafka ./internal/infrastructure/kafka ./internal/adapter/http/chat ./internal/architecture` with Kafka/Postgres/Redis; require `TestKafkaModeDelivers`, `TestKafkaModeDuplicateDeliveredOnce`, `TestKafkaModeRecallFlows` and `TestCounterExactAfterRestart` at moved paths.
- [ ] Commit as `refactor: separate Kafka workflows and statistics from SDK operations`.

## Task 8: Extract media upload/download boundaries (phase 4)

**Files:** Create `internal/application/media/{upload,download,attachments}.go`, `internal/application/ports/{media,blobs}.go`, `internal/adapter/http/media/{handler,range,identity,mapping}.go`, `internal/infrastructure/postgres/media.go`, `internal/infrastructure/filesystem/media.go`; split `internal/media/media.go`, `internal/store/media.go`; modify core composition and attachment bridge in chat.

**Consumes:** Domain media/attachments/caller and security capability bridge. **Produces:** `ports.MediaRepository` with current CreateMedia/Media/MarkChunk/ForgetChunks/Chunks/CompleteMedia/CanReadMedia operations using media.Media; `ports.AttachmentResolver.AttachmentFor(context.Context,string,chat.Attachment)(chat.Attachment,error)`. Blob port uses stream-oriented standard-library readers and domain metadata, never file paths supplied by callers.

- [ ] Move `TestUploadResumeDownload`, `TestLostChunkFileIsResent`, `TestFinishedFileNeverReplaced`, `TestReadFollowsConversation`, `TestNULInNameIsBadRequest`, and `TestMediaTrustsTheTokenNotTheHeader`. Add contract tests for HEAD, satisfiable/unsatisfiable Range and stored media response fixtures.
- [ ] Extract upload/access decisions into application and path/chunk/stream operations into filesystem. Keep 512-KiB chunks, 200-MiB cap, content addressing, completion verification, MIME policy and HTTP statuses unchanged. Remove media's import of router for filename validation.
- [ ] Run `go test -p 1 -race -v ./internal/application/media ./internal/adapter/http/media ./internal/infrastructure/filesystem ./internal/infrastructure/postgres ./internal/adapter/http/chat ./internal/architecture` with Postgres; verify attachment authorization still uses real media state.
- [ ] Commit as `refactor: separate media use cases from HTTP and filesystem`.

## Task 9: Preserve media saga atomic transitions (phase 4)

**Files:** Create `internal/application/media/processor.go`, `internal/application/ports/jobs.go`, `internal/infrastructure/postgres/jobs.go`, `internal/infrastructure/filesystem/{scanner,preview}.go`; migrate `internal/media/process.go`, `internal/store/jobs.go`; modify core lifecycle wiring.

**Consumes:** Domain Job/StepOutcome and Task 8 blob/media ports. **Produces:** `ports.JobRunner.RunJob(context.Context,func(media.Job)media.StepOutcome,func(media.Job,error)error) error`; `Processor.Once(context.Context) error`, `Run(context.Context)`. Claim, callback, transition, media state and audit commit remain under the existing job lock. ErrNoJob moves to the port error vocabulary.

- [ ] Preserve `TestRunJobRetriesTransientThenCompensates`, `TestRunJobPermanentFailureAndFailedCompensation`, `TestSagaHappyPath`, `TestSagaResumesAfterCrash`, `TestSagaCompensatesOnScanFailure`, and scanner-boundary tests. Add `TestCompleteMediaAndJobCreationRollbackTogether` and `TestConcurrentProcessorsCannotAdvanceSameJob` using real Postgres.
- [ ] Extract step decisions and effects while retaining retry counts/backoff, callback lock scope, cancellation handling, quarantine-original policy, idempotent preview effects and transaction-local audit. Do not replace locked callbacks with claim-then-release.
- [ ] Run `go test -p 1 -race -v ./internal/application/media ./internal/infrastructure/postgres ./internal/infrastructure/filesystem ./internal/adapter/http/media ./internal/architecture`; verify crash retry and rejected download/attachment paths together.
- [ ] Commit as `refactor: isolate media saga policy without changing lock semantics`.

## Task 10: Extract identity, key mailbox, and audit services (phase 5)

**Files:** Create `internal/application/identity/{keys,mailbox}.go`, `internal/application/audit/service.go`, `internal/application/ports/{keys,audit,security}.go`, `internal/adapter/http/keys/{handler,identity,mapping}.go`, `internal/infrastructure/postgres/{keys,audit}.go`, `internal/infrastructure/security/{tokens,signatures,tls}.go`; migrate `internal/keys`, `internal/auth`, `internal/tlsx`, `internal/store/{keys,audit}.go`; modify `cmd/zalo/{core,token,cert,audit}.go`.

**Consumes:** Domain identity/key/mail/audit records and conversation ports. **Produces:** Narrow key directory/mailbox repository methods preserving existing signatures with domain values; `ports.TokenVerifier.Verify(context.Context,string)(identity.Caller,error)`; key application services receive the verified caller, never a claimed body identity. Audit query APIs preserve Audit/VerifyAudit/AuditTail domain results; transaction-coupled audit append remains private to Postgres atomic operations.

- [ ] Move existing key/auth/TLS/audit tests. Retain `TestPrekeyPopIsOnce`, `TestAckDeletesOnlyWhatWasRead`, `TestMailSenderIsTheCaller`, `TestConvKeysAreMembersOnly`, `TestEnableE2EEIsOneWayFromNow`, `TestTamperedRowIsDetected`, and configured/unconfigured auth cases.
- [ ] Extract services and security adapters; retain atomic prekey pop, reinstall behavior, mailbox acknowledgment scope, existing token encoding/signature checks, and audit-chain locking. Wire a permissive demo identity strategy only when auth is unconfigured, preserving current errors.
- [ ] Run `go test -p 1 -race -v ./internal/application/identity ./internal/application/audit ./internal/adapter/http/keys ./internal/infrastructure/security/... ./internal/infrastructure/postgres ./internal/adapter/http/media ./internal/architecture` with Postgres; confirm recall/saga audit rollback tests remain green.
- [ ] Commit as `refactor: isolate identity key and audit boundaries`.

## Task 11: Separate CS transport and finish process composition (phase 6)

**Files:** Create `internal/adapter/tcp/{server,session,compat,cursors,rate,core_client}.go`, `internal/adapter/http/ops/handler.go`, `internal/application/ports/core_client.go`, `internal/infrastructure/redis/subscriber.go`; move CS tests from `internal/cs`; modify `cmd/zalo/{core,cs,config,ops,migrate}.go` and `cmd/zalo/{drain,main_roles}_test.go`; migrate `internal/breaker`, `ring`, `httpx`, `metrics`, `trace` to spec destinations.

**Consumes:** Caller/security, session/publisher ports, wire contract and app services. **Produces:** CS adapter config contains capability interfaces rather than redis.Client or concrete repositories; `ports.CoreClient` uses domain chat/sync/cursor request/results, implemented by HTTP adapter. Cmd constructs all concrete clients, injects dependencies and owns process readiness/drain.

- [ ] Retain v1/v2/v3 compatibility tests, ERROR.ref semantics, cursor coalescing/capacity, per-Redis-DB channels, rate limits, retry budgets, single-writer socket behavior and bounded session queues. Add import-guard assertions forbidding SDK clients in TCP/HTTP handler packages.
- [ ] Split socket handling from subscription/registry/core calls; translate wire DTOs at adapters. Keep 5s CS call timeout, 3s owner-forward timeout and current breaker behavior. Move pure utilities unchanged; inject application instrumentation via a focused port with a no-op implementation for uninstrumented tests.
- [ ] Run `go test -p 1 -race -v ./internal/adapter/tcp ./internal/adapter/http/... ./internal/platform/... ./internal/infrastructure/observability ./cmd/zalo ./internal/architecture`; include existing graceful-drain tests and TLS round-trip/untrusted-server cases with required services.
- [ ] Build `go build -o bin/zalo ./cmd/zalo`; smoke-test command help/config validation without starting shared demos. Commit as `refactor: isolate CS adapters and wire layered process lifecycle`.

## Task 12: Separate client application, presentation, state, and crypto (phase 7)

**Files:** Create `internal/domain/client/state.go`, `internal/application/client/{client,outbox,sync,retry,crypto,upload}.go`, `internal/application/ports/{client_state,client_crypto}.go`, `internal/adapter/cli/{interactive,commands}.go`, `internal/adapter/tcp/client.go`, `internal/adapter/http/media/client.go`, `internal/infrastructure/filesystem/{client_state,client_keys}.go`; move `internal/e2ee` primitives/tests to `internal/infrastructure/security/clientcrypto/`; split `internal/cli`; modify `cmd/zalo/cli.go`.

**Consumes:** Task 1 wire codecs, Task 2 domain messages and Task 10 security support. **Produces:** `domain/client.PendingMessage` preserving all current `proto.SendMsg` fields with domain attachment values, and `domain/client.StateSnapshot` with `Cursors map[int64]int64`, `Outbox []PendingMessage`, `DevSeqs map[int64]int64`, and `Inc string`, without wire JSON tags, file paths or mutexes. Application services own mutation, snapshot creation, incarnation recovery and retry policy; domain owns the records crossing persistence ports. `ports.ClientStateStore` exposes `Load() (client.StateSnapshot,error)`, `Save(client.StateSnapshot) error`, and `SaveLazy(client.StateSnapshot) error`, where `client` in these signatures means `internal/domain/client`. A missing file loads an empty snapshot; application applies the existing fresh-incarnation/legacy-outbox upgrade before use. Filesystem construction receives the path from cmd and uses private JSON DTOs preserving the existing serialization. Save retains both fsyncs; SaveLazy retains atomic replacement without those fsyncs. Snapshot capture and persistence retain existing locking/write-order guarantees and must not race or overwrite newer state with an older snapshot. Crypto and transport ports likewise exchange domain or standard-library values, never application/client structs or clientcrypto implementation types. Clientcrypto never becomes a server dependency.

- [ ] Pin Task 1 client-file fixtures for reading old state/keys and writing compatible files. Move existing state, crypto, upload, sync, liveness and recall tests. Add fixture verification that ambiguous ACK retries reuse the stored ciphertext, client_msg_id and per-conversation order after restart.
- [ ] Add architecture fixtures rejecting ports→application/client and filesystem→application/client imports. Add `TestClientStateSnapshotRoundTripPreservesLegacyFiles` against Task 1 fixtures, including nil/empty payloads, pending-message order, dev_seqs and incarnation, plus retain concurrent-save and legacy-incarnation recovery coverage. Verify the port and filesystem implementation compile without importing application/client, contract DTOs in ports, or crypto implementation types in ports.
- [ ] Extract durable enqueue-before-SEND, burst group commit, Save/SaveLazy distinction, file permissions/atomic replace, crypto/key persistence, retry/catch-up policy and terminal rendering without changing their behavior.
- [ ] Run `go test -p 1 -race -v ./internal/application/client ./internal/adapter/cli ./internal/infrastructure/filesystem ./internal/infrastructure/security/clientcrypto ./internal/adapter/tcp ./internal/architecture`; include existing SaveLazy/fsync and upload-resume cases at moved paths.
- [ ] Build the binary and commit as `refactor: separate client workflows from terminal state and crypto IO`.

## Task 13: Migrate load, simulation, and remaining operational tooling (phase 7)

**Files:** Create `internal/application/load/{run,check,device}.go`, `internal/application/simulation/{run,graph,user,observe,config}.go`, `internal/adapter/cli/{load,simulation,stats,audit,kafka}.go`, `internal/adapter/http/control/client.go`; migrate `internal/load`, `internal/sim`; modify `cmd/zalo/{load,sim,slo,kafka,poison,audit}.go` and applicable role tests.

**Consumes:** Client application, domain stats, broker/admin and control ports. **Produces:** Load/simulation orchestration APIs preserving current Run/config/result shapes except that external SDK/proto references become domain/application values. Terminal formatting, process-control transports and flag parsing remain outer-layer responsibilities; historical report JSON stays compatible.

- [ ] Move existing load/sim tests including `internal/load/device_qa_test.go`, `internal/sim/fleet_report_test.go`, `media_failover_test.go` and `sim_test.go`. Add contract fixture checks for report JSON and command role/flag inventory.
- [ ] Extract orchestration and presentation; use explicit clients/control ports and context cancellation. Retain scenario semantics; do not invoke destructive controls during planning or ordinary smoke validation.
- [ ] Run `go test -p 1 -race -v ./internal/application/load ./internal/application/simulation ./internal/adapter/cli ./cmd/zalo ./internal/architecture` with service coverage where required; rerun Task 1 healthy load/simulation scenario under the same settings and compare ACK/delivery/error counts and latency distributions. Investigate unexplained changes rather than imposing an invented universal threshold.
- [ ] Commit as `refactor: migrate load simulation and operational tooling`.

## Task 14: Remove bridges, refresh teaching material, and verify whole backend (phase 7)

**Files:** Delete emptied legacy `internal/{proto,router,store,sequencer,fanout,relay,bus,inbox,registry,members,media,keys,auth,tlsx,e2ee,cli,stats,load,sim,breaker,ring,httpx,metrics,trace}` packages after caller migration; empty `internal/architecture/legacy.json`; update `README.md`, `docs/ONBOARDING.md`, `CLAUDE.md`, `AGENTS.md`, `.claude/skills/zalo-backend/SKILL.md`, `.agents/skills/zalo-backend/SKILL.md` if separate copies, linked references, `docs/codegraph.md` in THIS worktree, `.github/workflows/gate.yml` and scripts with stale source paths. Keep migrations and internal/testenv in place, updating fixture imports only.

**Consumes:** All prior migrated capabilities. **Produces:** No legacy edges/aliases or dead implementations; accurate new package/request maps; final evidence report `docs/qa/clean-architecture-results.md` following docs/agent-output.md.

- [ ] Assert zero legacy entries and scan Go/source-path references before deletion. Preserve historical milestone text and annotate relocated entry points; do not rewrite old QA evidence as current results.
- [ ] Run `go test -p 1 ./internal/architecture` with no allowances, `git diff --check`, `go build -o bin/zalo ./cmd/zalo`, then `scripts/qa.sh gate`. Review gate logs for skips/setup failures. Run the explicit verbose full command `go test -p 1 -race -v ./...` when verbose evidence is needed; avoid repeated full runs unless something changed or coverage is unresolved.
- [ ] Set DESKFLOW_DIR to the real sibling DeskFlow path if this worktree lacks it. Run that project's transport validation (`pnpm test:transport`) in its own checkout with the documented isolated backend setup; log compatibility results. Do not modify DeskFlow source or run demo-disrupting/chaos/electron suites without separately agreed scope and infrastructure coordination.
- [ ] Refresh CodeGraph only if an index already exists; otherwise disclose that it remains unavailable. Review the final import graph, contract fixtures, transaction tests, binary roles and changed teaching links.
- [ ] Report branch/base/final commit, pre-existing versus new edits, exact test commands, counts/skips, runtime versions, environment/service state and remaining limitations. A missing mandatory service/client test leaves final acceptance incomplete.
- [ ] Commit as `docs: finalize clean architecture migration and verification evidence` after all required checks pass; retain truthful incomplete evidence if external coverage is blocked. No push, merge or deployment is included.

## Common task finish and rollback rule

For every task, run gofmt on touched Go files, relevant focused tests, architecture checks and `go build -o bin/zalo ./cmd/zalo` before committing. Temporary compatibility packages must delegate to one implementation. Update their task-owned allowance entries as consumers migrate. If tests fail, diagnose rather than weakening behavior checks. A whole atomic append, Kafka transaction or saga transition moves/reverts as one unit.

## Plan self-review

Spec coverage: all eight design phases and all 26 original internal packages have an owner above. Contract/DTO separation is Tasks 1–2; durable message safety Tasks 3–7; media Tasks 8–9; identity/audit Task 10; CS/lifecycle Task 11; client/tools Tasks 12–13; cleanup/documentation/final evidence Task 14. The five review-focus cases have concrete tests or retained integration scenarios in their owning tasks.

Shared partition values/rules are defined in domain/conversation in Task 2, before their stats and Kafka consumers migrate. Task 12 persistence ports use domain/client snapshots; application owns mutations and infrastructure owns file codecs, so neither ports nor filesystem imports application/client.

Domain and application ports never import use-case structs: Forwarder takes a domain request record, and Kafka capabilities describe whole transactions. Port methods retain current semantics and field shapes; implementation-specific constructors stay outside services. The plan deliberately preserves coarse atomic operations instead of introducing generic CRUD or a public unit-of-work abstraction.

## Review and execution handoff

The user accepted the reviewed spec and plan on 2026-11-04 and requested a handoff for a new implementation session. No task is checked off and no application tests have been run as part of document preparation. Recommended execution is native, one task at a time, because the type and port migrations share many interfaces; independent review at milestone boundaries is useful. This is a recommendation, not a user-selected execution method. Do not restart the architecture discussion or treat acceptance as completed implementation. Read the [session handoff](../../qa/HANDOFF-2026-11-04-clean-architecture.md), preserve the existing documentation edits, and begin Task 1 when the user starts implementation in the new session. No implementation is performed in this handoff session.
