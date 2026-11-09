# Kafka removal: verification results

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../architecture.md) for the current map.

Plan: [2026-11-05-remove-kafka.md](../superpowers/plans/2026-11-05-remove-kafka.md). Spec: [2026-11-05-remove-kafka-design.md](../superpowers/specs/2026-11-05-remove-kafka-design.md).

## Baseline (before any deletion)

### Result

Direct-mode baseline on the Clean Architecture branch before Kafka removal: `go vet`, `go build` and the full `go test -p 1 -race` run all exit 0 with 486 passed, 0 failed and 32 skipped, the same counts the Task 3 handoff recorded. The end-to-end suite was not run.

Repository `backend`, branch `refactor/backend-ca-03b-remove-kafka`, commit `f0aa0b4` (the branch only adds documents on top of base `1894ab2`, so product code equals `ca-03`). Working tree clean; no pre-existing changes.

### Verification

| Command or check | Status | Evidence |
| --- | --- | --- |
| `docker compose up -d --wait postgres redis` | passed | exit 0; both containers healthy |
| `go vet ./...` | passed | exit 0, no output |
| `go build ./cmd/chat` | passed | exit 0, no output |
| `go test -p 1 -race -json ./... -count=1` | passed | exit 0; 38 package results (33 pass, 5 skip-only); 486 tests passed (incl. subtests; 419 top-level), 0 failed, 32 skipped |
| `scripts/e2e.sh --fg` | not run | Needs the `kafka` compose profile (3 brokers); not started for the baseline. The plan allows recording it as not run; Kafka e2e is deleted in Task 3 and the direct e2e suite is run in Task 6 |

Environment: macOS 27.0.0 arm64 (Darwin kernel 27.0.0), go1.26.10 darwin/arm64, Docker 29.9.2, Compose v5.6.1, postgres:17-alpine and redis:7-alpine (linux/arm64). Variables set: `CHAT_PG`, `CHAT_REDIS`, `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`. Unset on purpose: `CHAT_KAFKA`, `CHAT_PG_REPLICA`, `CHAT_ETCD`. The demo database `chat` and Redis DB 0 were not used by tests. Run on 2026-11-05 from the plan's worktree by the user's Mac shell using `run-baseline.sh` (kept outside the repository with the raw JSON).

### Skipped tests (32)

| Reason | Count | Tests |
| --- | --- | --- |
| Kafka brokers not configured (`CHAT_KAFKA` unset) | 25 | `internal/bus` 17 (`TestBoundsMissingTopicErrors`, `TestCrashAfterPublishRepublishes`, `TestDeliveryConsumesInOrder`, `TestGracefulStopCommitsOffsets`, `TestInitIsIdempotent`, `TestMissingTopicHint`, `TestOldOwnerIsFenced`, `TestPingTellsBrokerUpFromDown`, `TestPoisonToDLQAndRedrive`, `TestPublishLandsInConvPartition`, `TestPumpDeletesOnlyAfterCommit`, `TestReadToFailsWhenNotCaughtUp`, `TestReadToFinishesOnCompactedTopic`, `TestReadToSurfacesFetchError`, `TestRebalanceKeepsDelivering`, `TestRecordLandsInConvPartition`, `TestReplayFiltersConvAndTime`); `internal/router` 3 (`TestKafkaModeDelivers`, `TestKafkaModeDuplicateDeliveredOnce`, `TestKafkaModeRecallFlows`); `cmd/chat` 3 (`TestKafkaAdminCommands`, `TestKafkaRedriveMovesDLQBack`, `TestRunStatsCountsCommittedRecords`); `internal/stats` 2 (`TestCounterExactAfterRestart`, `TestRestoreFailureStopsRun`) |
| Read replica not configured (`CHAT_PG_REPLICA` unset) | 2 | `internal/router`: `TestSyncReadsYourWrites`, `TestSyncServedByReplicaWhenFresh` |
| etcd not configured | 5 | `internal/sequencer`: `TestEtcdEpochsOnlyGrow`, `TestEtcdFairShare`, `TestEtcdFencedDropsOurKey`, `TestEtcdPausedOwnerIsFenced`, `TestNewEtcdLeasesUsesEtcdEpochs` |

Skipped integration tests prove nothing about the cases they cover. The 25 Kafka-dependent skips are deleted by the removal; the 7 replica and etcd skips remain unresolved coverage.

### Not run

- `scripts/e2e.sh --fg` (reason above).
- Frontend e2e, Electron specs and `./run.sh up`: planned for Task 6.
- Replica and etcd test profiles.

### Remaining work

Task 6 reruns these commands after removal and compares passing test names against the baseline list (`k0-baseline.json` in the plan workspace, outside the repository). Nothing is pushed; services `backend-postgres-1` and `backend-redis-1` were left running on the Mac.

## Post-removal

### Result

After removing Kafka, `go vet`, `go build` and the full `go test -p 1 -race` run exit 0 with 440 passed, 0 failed and 7 skipped (baseline: 486 / 0 / 32). The direct end-to-end suite passes (21 passed, 1 skipped), including `TestStartupGuards`, which now asserts that `-bus` and `-kafka` are undefined flags. The DeskFlow integration check did not run (see below), and the frontend e2e and live demo were not run.

Repository `backend`, branch `refactor/backend-ca-03b-remove-kafka`, product code as of commit `491de85` plus the documentation commit `7e8ca4c`. Working tree clean before this document.

### Changes

The pass count falls by 46 (486 - 53 + 7 = 440) and skips by 25 (32 to 7).

- 53 baseline passes no longer exist, and every one belonged to deleted code: `internal/bus` (32), `internal/stats` (6), `internal/domain/stats` (5), `internal/adapter/kafka` (1), `cmd/chat` Kafka, stats, poison and core-flag tests (7: `TestCrashAfterPublishExits3`, `TestFanoutForOnlyWhenAsked`, `TestPoisonInputErrors`, `TestPoisonRefusesRealConversation`, `TestRunKafkaRejectsFlagsAfterPositional`, `TestRunKafkaUsageErrors`, `TestValidateCoreFlags`), `internal/router.TestKafkaModeSkipsFastPath` and `internal/sequencer.TestClaimRefusesMixedMode`. The outbox-partition and `DeleteOutbox` tests were kept because surviving code uses them.
- 7 new passes: `TestNoKafkaInProductionImports`, `TestGoModHasNoKafkaClient`, `TestDuplicateSendStillStartsFanout`, `TestRunDeliversRowsLeftByAFormerKafkaCore`, `TestPeerMemberHasTwoFields`, `TestParsePeerAcceptsOldThreeFieldEntry`, `TestParsePeerRejectsMalformedEntries`.
- All 25 Kafka-dependent skips are gone. No new skips and no failures.

### Verification

| Command or check | Status | Evidence |
| --- | --- | --- |
| `docker compose up -d --wait postgres redis` | passed | exit 0 |
| `go vet ./...` | passed | exit 0, no output |
| `go vet -tags e2e ./e2e/` | passed | exit 0, no output |
| `go build ./cmd/chat` | passed | exit 0, no output |
| `go test -p 1 -race -json ./... -count=1` | passed | exit 0; 440 passed (incl. subtests; 373 top-level), 0 failed, 7 skipped; names compared with the baseline list |
| `scripts/e2e.sh --fg` | passed with one skip | exit 0 (`ok github.com/huydang/backend/e2e 173s`); 21 tests passed; `TestDeskFlowLive` skipped because `deskflow/tests/lab/chat-live.lab.ts` is not in this checkout, so the DeskFlow integration check did NOT run |
| `docker compose config -q` (all profiles) | passed | `COMPOSE-OK` in Task 4 |
| `go mod tidy` | passed | Task 4: removals only, no franz-go entries remain (`TestGoModHasNoKafkaClient` passes) |
| `grep -ri kafka` over scripts, compose, CI and `go.mod` | passed | no matches |
| `grep -ri kafka` over the whole backend | passed with expected matches | matches only in the historical documents (M5 spec and plan with a superseded banner, earlier QA, handoff and milestone documents, the Clean Architecture Task 1 evidence and Task 7 stub, this feature's own spec, plan and results), the architecture guard test, the removed-flag assertions in `e2e/direct_test.go`, the old three-field peer test in `internal/sequencer/claim_test.go`, the `TestRunDeliversRowsLeftByAFormerKafkaCore` name, and comments comparing designs in `internal/store/store.go`, `internal/relay/relay.go` and `migrations/001_init.sql` (the schema is deliberately untouched) |

Environment: same as the baseline (macOS arm64, go1.26.10, Docker 29.9.2, Compose v5.6.1, postgres:17-alpine, redis:7-alpine). Test variables: `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`. The e2e suite uses its own database `chat_e2e` and Redis DB 2. The demo database `chat` and Redis DB 0 were not used.

### Not run

- `gofmt -l .`: 25 files already fail on the baseline (import ordering and doc-comment style, including files this change does not touch). The CI gate (`test -z "$(gofmt -l .)"`) would already fail before this work; fixing it is out of scope.
- DeskFlow live check (`TestDeskFlowLive`): the lab file is absent from this checkout.
- `./run.sh up` / `demo.sh` live check and the frontend `web-chat` and Electron specs: they use the demo database and Redis DB 0, which this work must not touch.
- Replica (2 skips) and etcd (5 skips) test profiles: unresolved coverage, unchanged from the baseline.

### Remaining work

- Frontend `tests/live` cleanup is a separate branch and PR (plan Task 7 of the removal plan); no frontend source change is needed.
- Nothing is pushed or merged. The `backend-postgres-1` and `backend-redis-1` containers are still running on the Mac.
