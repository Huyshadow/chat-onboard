## R6b — media saga (milestone)

Branch / commit: refactor/backend-units-R6b, stacked on refactor/backend-units-R6a; commit containing this report.

Changed: `internal/media` (the saga processor) and `internal/store/jobs.go` are deleted. The saga now has the same shape as the other units: policy in the application, SQL in the Postgres adapter, files in the filesystem adapter.

- `core/application/media/processor.go`: `Processor` (`Run`, `Once`), `JobRunner`, `Scanner`, `Previewer`, `ErrInfected`. A scan that returns `ErrInfected` is a permanent failure; any other scan or preview error is transient; an unknown step is permanent. The compensation removes the preview and nothing else (quarantine, not deletion). `job.go` (steps, states, `Job`, `StepOutcome`, `ErrNoJob`, `JobMaxAttempts = 5`) came in R6a.
- `core/adapters/postgres/jobs.go`: `RunJob` and `JobState`, the same SQL, the same `FOR UPDATE SKIP LOCKED`, the same back-off (`1<<attempts` seconds, a failed compensation retries in 5 s), the same audit row in the job's transaction (`media.ready` allow, `media.reject` deny) through the adapter's `appendAudit`. The `run` and `compensate` callbacks still execute inside the transaction while the row is locked; there is a comment saying not to turn this into claim-then-release. Methods of `*Pool`, so `*store.Store` has them by promotion.
- `core/adapters/filesystem`: `Scanner` (EICAR signature, 64 KiB reads overlapping by `len(sig)-1`), `Previewer` (first 4 KiB, temp, fsync, rename; `Remove` tolerates a missing file).
- `cmd/chat/corewire.NewMediaProcessor(MediaConfig)`; `cmd/chat/core.go` starts it where it started `media.NewProcessor`, with the same shutdown order.
- Allowance rows removed: 2 (both code 110: `internal/media` importing `uuid` and `store`; the plan's code 109 had no rows of its own left); `grep -c '"task": 109'` and `'"task": 110'` print 0; the ceiling file mirrors `legacy.json`; remaining total: 18. `internal/media` is also gone from the matrix's server-root list.

Tests moved by name: `TestRunJobAdvancesAndFinishes`, `TestRunJobRetriesTransientThenCompensates`, `TestRunJobPermanentFailureAndFailedCompensation`, `TestJobStateUnknownMedia` to `core/adapters/postgres` (they read the audit rows through `store.AuditTail`, so they live in the external test package, beside the other bridge tests); `TestScannerFindsSignatureAcrossReads` to `core/adapters/filesystem` (it calls `contains` directly, as before); `TestSagaHappyPath`, `TestSagaCompensatesOnScanFailure`, `TestSagaResumesAfterCrash`, `TestProcessorRunDrivesSagaUntilCancelled` to `cmd/chat/corewire` (they compose the upload endpoint, the processor and the real adapters). `TestDevicesListsWithoutPopping` stays in `internal/store` (it moved to `devices_test.go`; it tests the key directory, which leaves in R7). `TestMissingChunkErrorNamesTheChunk` and `TestStoreFailureAnswers503Retry` already moved in R6a.

New tests: `TestCompleteMediaAndJobCreationRollbackTogether` (a trigger on `media_jobs` raises; `CompleteMedia` fails, the media is not complete and not processing, its chunk row remains and no job exists; the trigger is dropped in `t.Cleanup`, because the test database is shared), `TestConcurrentProcessorsCannotAdvanceSameJob` (the first worker holds the locked row inside its callback while the second calls `RunJob`: it gets `ErrNoJob` and exactly one callback runs) and `TestProcessorMapsStepsToOutcomes` (pure, with fakes: the table of step to outcome, permanence and compensation).

`TestSagaResumesAfterCrash` used a private `afterEffect` hook in the legacy processor. The processor no longer has a test hook: the test wraps the real `Previewer` so that its `Preview` does the real work and then cancels the context, which is the same "dies between effect and COMMIT" point. The assertions are unchanged.

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, `-p 1`): the gate lines are at the end of this file.

Signature deviations and rulings:

- `NewProcessor(j JobRunner, s Scanner, p Previewer)` has no `Blobs` parameter (the plan had a fourth). The only thing it would have done is remove the preview on compensation, which belongs to the previewer, so `Previewer` has `Remove` next to `Preview`. `Scanner.Scan` and `Previewer.Preview` take the media id and own the paths, as the plan said; `ErrInfected` is the application's name for the signature match.
- `PreviewSize` is exported from the filesystem adapter (the saga test checks the preview's length).
- The first run of `TestHotQueriesUseTheirIndex` under `-race` failed (the planner chose `messages_pkey` for the dev_seq query on a nearly empty table, which `explain` is meant to show can use the index); it passes without `-race`, 8 of 8 alone and 4 of 4 as a package, on the R6a commit too. It is planner-statistics timing and not related to this task; no assertion changed.

Findings: none.

Gate lines:

- `scripts/ca-gate.sh R6b ./internal/core/... ./cmd/chat ./internal/store ./internal/cli ./internal/sim ./internal/load`: `GATE R6b OK pass=355`.
- `scripts/ca-gate.sh --full R6b` (the whole module, with the test-name baseline check): `GATE R6b OK pass=516`, no skips, no missing names.
- The author ran these in a cloud sandbox with local Postgres 16, Redis and etcd, not the Mac's Docker services. The Mac run is authoritative.
