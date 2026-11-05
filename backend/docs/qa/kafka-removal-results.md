# Kafka removal: verification results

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
| `go build ./cmd/zalo` | passed | exit 0, no output |
| `go test -p 1 -race -json ./... -count=1` | passed | exit 0; 38 package results (33 pass, 5 skip-only); 486 tests passed (incl. subtests; 419 top-level), 0 failed, 32 skipped |
| `scripts/e2e.sh --fg` | not run | Needs the `kafka` compose profile (3 brokers); not started for the baseline. The plan allows recording it as not run; Kafka e2e is deleted in Task 3 and the direct e2e suite is run in Task 6 |

Environment: macOS 27.0.0 arm64 (Darwin kernel 27.0.0), go1.26.10 darwin/arm64, Docker 29.9.2, Compose v5.6.1, postgres:17-alpine and redis:7-alpine (linux/arm64). Variables set: `ZALO_PG`, `ZALO_REDIS`, `ZALO_TEST_DB=zalo_ca_verify`, `ZALO_TEST_REDIS_DB=12`. Unset on purpose: `ZALO_KAFKA`, `ZALO_PG_REPLICA`, `ZALO_ETCD`. The demo database `zalo` and Redis DB 0 were not used by tests. Run on 2026-11-05 from the plan's worktree by the user's Mac shell using `run-baseline.sh` (kept outside the repository with the raw JSON).

### Skipped tests (32)

| Reason | Count | Tests |
| --- | --- | --- |
| Kafka brokers not configured (`ZALO_KAFKA` unset) | 25 | `internal/bus` 17 (`TestBoundsMissingTopicErrors`, `TestCrashAfterPublishRepublishes`, `TestDeliveryConsumesInOrder`, `TestGracefulStopCommitsOffsets`, `TestInitIsIdempotent`, `TestMissingTopicHint`, `TestOldOwnerIsFenced`, `TestPingTellsBrokerUpFromDown`, `TestPoisonToDLQAndRedrive`, `TestPublishLandsInConvPartition`, `TestPumpDeletesOnlyAfterCommit`, `TestReadToFailsWhenNotCaughtUp`, `TestReadToFinishesOnCompactedTopic`, `TestReadToSurfacesFetchError`, `TestRebalanceKeepsDelivering`, `TestRecordLandsInConvPartition`, `TestReplayFiltersConvAndTime`); `internal/router` 3 (`TestKafkaModeDelivers`, `TestKafkaModeDuplicateDeliveredOnce`, `TestKafkaModeRecallFlows`); `cmd/zalo` 3 (`TestKafkaAdminCommands`, `TestKafkaRedriveMovesDLQBack`, `TestRunStatsCountsCommittedRecords`); `internal/stats` 2 (`TestCounterExactAfterRestart`, `TestRestoreFailureStopsRun`) |
| Read replica not configured (`ZALO_PG_REPLICA` unset) | 2 | `internal/router`: `TestSyncReadsYourWrites`, `TestSyncServedByReplicaWhenFresh` |
| etcd not configured | 5 | `internal/sequencer`: `TestEtcdEpochsOnlyGrow`, `TestEtcdFairShare`, `TestEtcdFencedDropsOurKey`, `TestEtcdPausedOwnerIsFenced`, `TestNewEtcdLeasesUsesEtcdEpochs` |

Skipped integration tests prove nothing about the cases they cover. The 25 Kafka-dependent skips are deleted by the removal; the 7 replica and etcd skips remain unresolved coverage.

### Not run

- `scripts/e2e.sh --fg` (reason above).
- Frontend e2e, Electron specs and `./run.sh up`: planned for Task 6.
- Replica and etcd test profiles.

### Remaining work

Task 6 reruns these commands after removal and compares passing test names against the baseline list (`k0-baseline.json` in the plan workspace, outside the repository). Nothing is pushed; services `backend-postgres-1` and `backend-redis-1` were left running on the Mac.

## Post-removal

To be filled by plan Task 6.
