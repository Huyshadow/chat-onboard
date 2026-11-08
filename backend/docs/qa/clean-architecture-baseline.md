# Clean Architecture baseline — Task 1

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../architecture.md) for the current map.

> **Note 2026-11-05:** Kafka was removed from the backend ([design](../superpowers/specs/2026-11-05-remove-kafka-design.md)). The Kafka record and the skipped-test sections below describe the pre-removal baseline; post-removal results are in [kafka-removal-results.md](kafka-removal-results.md).

> **Note 2026-11-06:** The read replica and the etcd lease backend were removed from the backend ([results](etcd-replica-removal-results.md)). The replica/etcd containers, variables and tests named below describe the pre-removal baseline.

## Result and ownership

Repository: `chat-onboard/backend`; task branch `refactor/backend-ca-01-baseline`, stacked on `refactor/backend-clean-architecture` ([documentation PR #2](https://github.com/Huyshadow/chat-onboard/pull/2)). Native execution selected by the user; one draft PR per task, targeting its predecessor. No merge, force-push or deployment authorized/performed.

Original design base: `ebb46e1`; session starting HEAD: `f6945d2`; implementation baseline/checkpoint: `0d81cc8`. The three pre-existing accepted spec/plan/handoff edits were preserved in that checkpoint. The separate main checkout's configuration/codegraph edits were not touched. This task changes import paths and adds guardrails/fixtures; wire source and original tests were verified byte-for-byte against the checkpoint before formatting new tests. No schema/dependency changes.

## Runtime and isolation

Host: macOS arm64. Required toolchain: `go version go1.26.10 darwin/arm64`, downloaded from the official Go distribution and extracted under `/private/tmp/backend-ca-toolchain/go`. The existing project-root `.tools/go` is 1.27.3; it was left untouched.

Postgres `postgres:17-alpine` and Redis `redis:7-alpine` were already healthy at `localhost:55432` / `localhost:56379`. Kafka, replica and etcd containers were absent. Existing two-core/two-CS demo processes remained running and were neither signalled nor reconfigured. No services were started/stopped except two owned temporary baseline roles, which drained normally afterward. No chaos/destructive drills ran.

Relevant variable names: `CHAT_PG`, `CHAT_REDIS`, `CHAT_KAFKA`, `CHAT_PG_REPLICA`, `CHAT_ETCD`, `CHAT_TEST_DB`, `CHAT_TEST_REDIS_DB`, `CHAT_REDIS_DB`. Initially all were unset. Test overrides were explicitly set to `chat_ca_test` / Redis 11 for both full runs. The final focused run used `chat_ca_verify` / Redis 12, independently of load capture. Tests never truncated demo database `chat` or flushed Redis 0. The standalone baseline load used `CHAT_PG` pointing directly at `chat_ca_test` and `CHAT_REDIS_DB=11`.

CodeGraph reported no index in this worktree. `bash scripts/codegraph.sh sync` exited 1 because it is not installed here. No installation/index creation attempted; targeted source inspection used instead.

## Frozen contracts and checks

- Wire contract moved from `internal/proto` to `internal/contract/proto`; all Go consumers migrated immediately, so no alias bridge is needed. Existing framing and schema tests moved with it. The compatibility test first passed against the old implementation, then failed against the missing canonical package, then passed after the byte-identical move.
- Frame IDs remain HELLO=1 through RECEIPT=15. Framing remains four-byte big-endian length (including the type byte), one-byte type, then JSON; max frame 1 MiB. Protocol min/max remain 1/3. Literal tests cover v1/v2/v3 HELLO/SEND, attachment, recall/recalled original, millisecond timestamp, opaque base64 sealed bytes and nil/empty omission, SYNC null/empty messages and final receipts, ERROR.ref/expect/retry metadata. v1 rewrites remain in `cs/compat.go` and existing tests; ERROR.ref belongs only to failed SEND.
- Routes include POST `/send`, `/read`, `/delivered`, `/sync`, `/inbox`, media and key-directory routes. The [role/route inventory](fixtures/clean-architecture/role-route-inventory.json) records literal registrations from current source. Dynamic media/key dispatch and readiness/ops routes retain existing tests and implementations. Roles remain migrate/core/cs/cli/kafka/stats/load/sim/audit/token/slo/cert.
- Kafka remains `msg.committed`, `msg.committed.dlq`, compacted `conv.stats`, with optional namespace prefix. Records use an eight-byte big-endian conv_id key, partition `conv_id % 16`, `type=msg.committed` and `v=1` headers, JSON proto.Message value. DLQ adds error/src.partition/src.offset/attempts. Source: `internal/bus/topics.go`; existing codec tests ran, broker integrations skipped.
- [Client state](fixtures/clean-architecture/client-state.json) retains cursors/outbox/dev_seqs/inc, FIFO pending messages, ciphertext and attachment/recall fields. [Key-file fixture](fixtures/clean-architecture/client-keys.json) retains identity/spk/opks/next_opk/sessions/own/peers/pinned/seen/e2ee. These are synthetic JSON codec fixtures; key bytes are deliberately not usable keys. `TestLegacyClientFileContracts` checks current LoadState/SaveLazy and key-file JSON before extraction. Existing fsync/concurrent-save/crypto tests remain authoritative for their behaviors.
- Architecture tests parse production files (including alternate build-tag files), exclude tests/testdata, enforce layer directions, forbid production testenv imports, and transitively prohibit server→legacy E2EE/clientcrypto imports. Forbidden domain→Postgres, application→proto and indirect server→clientcrypto fixtures are under testdata and are never compiled. Explicit legacy edges have numbered task owners and an initial frozen ceiling; mutable allowances can shrink but cannot add/reassign an edge. Task 14 removes all remaining allowances. This import gate does not prove transaction semantics or detect concrete SDK construction by AST; later tasks retain the designated integration and handler checks.

## Verification

All Go commands used `/private/tmp/backend-ca-toolchain/go/bin/go`; all integration tests were serial (`-p 1`). Full logs are under `.run/clean-architecture/` (gitignored); frozen load report/settings are committed under `docs/qa/fixtures/clean-architecture/`.

| Command | Result | Evidence |
| --- | --- | --- |
| `go test -p 1 ./internal/architecture` before checker implementation | expected failure | Missing checker functions; then real graph and forbidden fixtures passed after implementation. |
| `go test -p 1 ./internal/contract/proto` before moving codecs | expected failure | Literal fixtures had already passed against the old import; new path reported no non-test files; passed after move. |
| `go vet ./...` before/after move | passed | Both exit 0. |
| `go test -p 1 -race -v ./...` before move, configured Postgres/Redis | failed | Exit 1: 399 top-level passed, 1 failed, 32 skipped. `before-test.log`. |
| `go test -p 1 -race -v ./internal/store -run '^TestHotQueriesUseTheirIndex$' -count=1` | passed | Isolated rerun exit 0. Initial SYNC query plan used Bitmap Heap Scan + Sort although the index existed; exact cause of intermittency unconfirmed. No query/test changes made. |
| `go test -p 1 -race -v ./...` after move, configured Postgres/Redis | passed with coverage gaps | Exit 0: 406 top-level passed, 0 failed, 32 skipped. `after-test.log`; some unaffected packages cached. |
| `go test -p 1 ./internal/architecture ./internal/contract/proto ./cmd/chat` with configured Postgres/Redis | passed with broker skips | Exit 0; `focused.log`. Kafka roles still require brokers. |
| `go build -o /private/tmp/backend-ca-chat ./cmd/chat` | passed | Exit 0; temporary output avoids replacing the shared demo executable. |
| `git diff --check` | passed | Exit 0 before task commit. |
| Healthy direct load, exact settings below | passed | 20 ACKs, 20 live deliveries, 0 lost/unacked/failed/duplicates, outbox left 0; owned roles drained. |
| DeskFlow transport validation | not run | Reserved for Task 14; source compatibility fixtures and existing CS v1/v2/v3 tests ran here. |

Counts above are top-level Go tests, excluding nested subtests. Successful exit with 32 skipped tests is not a complete integration gate.

### Healthy load comparison

One isolated core + one CS, direct bus, auth/E2EE/TLS off, body 64 bytes, 20 users, conversation size 2. Command: `chat load --cs <isolated-cs> --steps 20 --step 1s --drain 5s --machine=false --out <report>`. Other defaults unchanged. Settings include actual ephemeral endpoints and owned-role startup commands in [load-settings.json](fixtures/clean-architecture/load-settings.json); reruns should use fresh free loopback ports and equivalent isolated data stores.

[Frozen report](fixtures/clean-architecture/load-baseline.json): 20 sent/ACKed; ACK p50 54.798250 ms, p95 59.154916 ms, p99 62.184666 ms; delivery p50 55.592000 ms, p99 63.654000 ms. No backlog, errors, lost messages, failed messages, duplicates or reconnects. This is a one-second healthy correctness/latency sample, not a capacity benchmark. Capture was after the wire-only move and before any domain/use-case extraction; the pre-move real-cluster load test also passed with the same load flags. Compare distributions under the same scenario/environment at Task 13; no invented universal performance threshold.

### Explicit skipped infrastructure tests

- `TestKafkaAdminCommands`
- `TestKafkaRedriveMovesDLQBack`
- `TestRunStatsCountsCommittedRecords`
- `TestDeliveryConsumesInOrder`
- `TestPoisonToDLQAndRedrive`
- `TestGracefulStopCommitsOffsets`
- `TestRebalanceKeepsDelivering`
- `TestInitIsIdempotent`
- `TestRecordLandsInConvPartition`
- `TestPublishLandsInConvPartition`
- `TestOldOwnerIsFenced`
- `TestMissingTopicHint`
- `TestPumpDeletesOnlyAfterCommit`
- `TestCrashAfterPublishRepublishes`
- `TestPingTellsBrokerUpFromDown`
- `TestReadToSurfacesFetchError`
- `TestReadToFailsWhenNotCaughtUp`
- `TestBoundsMissingTopicErrors`
- `TestReadToFinishesOnCompactedTopic`
- `TestReplayFiltersConvAndTime`
- `TestKafkaModeDelivers`
- `TestKafkaModeDuplicateDeliveredOnce`
- `TestKafkaModeRecallFlows`
- `TestSyncReadsYourWrites`
- `TestSyncServedByReplicaWhenFresh`
- `TestEtcdEpochsOnlyGrow`
- `TestEtcdPausedOwnerIsFenced`
- `TestEtcdFairShare`
- `TestNewEtcdLeasesUsesEtcdEpochs`
- `TestEtcdFencedDropsOurKey`
- `TestCounterExactAfterRestart`
- `TestRestoreFailureStopsRun`

## Remaining acceptance work

Kafka, replica, etcd and DeskFlow transport coverage remain unresolved; final acceptance is incomplete until configured services and the client gate run without skips. The pre-change intermittent query-plan failure remains evidence to monitor. No SQL/schema changes were bundled into this task.

Task 2 next extracts domain records, pure rules and mappings; do not repeat Task 1. Continue the stack from this branch. No remote-main fetch/sync was requested or performed. Documentation PR #2 is pushed; Task 1 is committed/pushed separately when its task gate records completion.
