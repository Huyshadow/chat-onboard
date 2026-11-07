> **Mac verification update (2026-11-07):** The original cloud record below is historical. See [current verification](2026-11-07-stack-verification.md) for the rebased Mac results and pending gates.

# Backend unit layout — results

Follows [`docs/agent-output.md`](../agent-output.md). The structure itself is described in [`docs/architecture.md`](../architecture.md); the design and plan are `docs/superpowers/specs/2026-11-06-backend-units-layout-design.md` and `docs/superpowers/plans/2026-11-06-backend-units-layout.md`. Per-task evidence is in `docs/qa/units-layout/R0.md` … `R11.md`.

## Result

The refactor is **complete in code and documentation and not yet fully verified.** Every package is in the frontend-style layout (runtime unit `core`, `cs`, `client`, `tools`, then `application` and `adapters`, plus shared `domain`, `contract`, `platform`). No legacy package remains, both allowance files are `[]`, and the architecture test has no escape hatch. Behaviour, SQL, wire frames, flags, defaults, metrics and client file formats are unchanged by design.

What is **not** proven: tasks R8, R9a, R9b, R10 and R11 were written in a cloud box that had Go 1.24.7, no Go 1.26.10, no third-party modules and no Postgres, Redis or etcd. Their gates, the `--full` gate, `scripts/qa.sh gate`, the healthy load scenario and the DeskFlow transport check have **not been run by anyone**. Tasks R0 to R7 have gate runs recorded in their task files (R2's task and full gates by the user on the Mac; R3a onward in a cloud sandbox with real Postgres, Redis and etcd; R0 and R1 as written in their files), so those are partly evidenced, but the Mac run is the authoritative one and is still to do for everything the sandbox ran.

Repository `chat-onboard`, Mac worktree `.worktrees/units-exec-chat`, one stacked local branch per task `refactor/backend-units-R<id>`; nothing is pushed or merged. Final branch: `refactor/backend-units-R11`, on top of R10 (`852e672`).

## Changes

- **Units.** `core` (orders, stores, delivers: `application/{chat,conversation,delivery,media,identity,audit}`, `adapters/{http/{chat,keys,media},postgres,redis,etcd,filesystem}`), `cs` (sockets: `application/session`, `adapters/{tcp,redis,corehttp}`), `client` (`application`, `adapters/{tcp,http,filesystem,e2ee,cryptosession,terminal}`), `tools/{load,sim}`.
- **Shared.** `domain/{chat,conversation,identity}`, `contract/{proto,presence}`, `platform/{auth,breaker,httpx,machine,ring,tlsx,observability/{metrics,trace}}`, `testenv` (+ `e2estack`).
- **Composition.** `cmd/chat` stays the composition root; `cmd/chat/corewire` and the new `cmd/chat/clientwire` hold the wiring that tests also start.
- **Guard rails.** `internal/architecture` enforces the dependency matrix on every production file; `TestNoLegacyPackagesRemain` fails if a package falls outside the layout; fixtures prove each forbidden edge is rejected.
- **Deleted.** `internal/{router,store,sequencer,fanout,relay,inbox,registry,members,media,keys,cs (root),cli,e2ee,load,sim,auth,tlsx,breaker,ring,httpx,metrics,trace}` and the legacy bridge in the architecture test.
- **Docs.** New `docs/architecture.md`; README tour, patterns table and edge map, `docs/ONBOARDING.md`, `CLAUDE.md`, the `chat-backend` skill and its security reference, `docs/codegraph.md`, `docs/qa/QA-PLAN.md` carry the new paths. Historical specs, plans, handoffs and QA records got a one-line "code moved" note, not a rewrite.

Deviations from the plan that a reviewer should know about (each is explained in its task file):

- R9b: the client composition is `cmd/chat/clientwire` instead of code in `cli.go`; `lagWriter` lives in `client/adapters/tcp`; the engine repeats a few wire constants, pinned by `TestEngineConstantsMatchTheContract`; one test assertion changed form (the sealed-file test decrypts instead of reading a printed line, and `TestOpenSealedRendersTextFileAndFailures` uses a fake `Crypto`), with the same expectations.
- R10: `sim` only imported `load` for the machine sampler and tools may not import tools, so the sampler moved to `platform/machine`.
- R11: `TestLegacyAllowanceCannotGrow` and `TestLegacyBridgesCanDependOnMigratedLayers` keep their names because the full gate compares test names with the pre-refactor baseline, but their meaning changed with the legacy machinery: the first now requires both allowance files to be empty, the second now asserts that an unplaced package gets no bridge. If you prefer deleting them, remove the two names from `docs/qa/fixtures/clean-architecture/test-names.baseline` in the same commit.

## Verification

Cloud-box runs below used Go 1.24.7 against a scratch copy with the `go` line lowered and `uuid` stubbed. Mac runs use Go 1.26.10, `CHAT_PG`, `CHAT_REDIS`, `CHAT_PG_REPLICA`, `CHAT_ETCD`, `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`, `-p 1`.

| Command or check | Status | Evidence |
| --- | --- | --- |
| `scripts/ca-gate.sh` task gates R1–R7 | passed (R2 on the user's Mac; R3a onward in a cloud sandbox with real Postgres 16, Redis, etcd) | pass counts and skip counts are in each `units-layout/R*.md`; R2's task and full gates were run by the user on the Mac |
| `scripts/ca-gate.sh --full` R5, R6b, R7 | passed in the cloud sandbox | 500, 516, 520 passes, no skips, no missing names (recorded in the task files) |
| `scripts/ca-gate.sh` R8, R9a, R9b, R10 | **not run** | no Go 1.26.10, no services in the cloud box |
| `scripts/ca-gate.sh --full R11` | **not run** | same |
| `scripts/qa.sh gate` | **not run** | same |
| `git diff --check` | not run on the final tree | run it on the Mac |
| `go test ./internal/architecture` | passed (cloud box, scratch copy) | at R10 and at R11, after the legacy machinery was removed; 11 tests |
| Unit tests that need no third-party module (`client/application`, `client/adapters/tcp`, `client/adapters/filesystem`, the 17 `clientwire` end-to-end tests against the scripted CS) | passed with `-race` (cloud box, R9b) | listed in `units-layout/R9b.md` |
| Report JSON tests (`TestReportJSONStable`, `TestReportJSONOptionalKeys` in `tools/load` and `tools/sim`) | passed in an isolated copy of the report types | proves the test logic and the golden, not that the real packages compile |
| Tolerant `go/types` check of every package touched in R8–R10 | passed apart from missing modules and Go 1.25 `WaitGroup.Go` | not a substitute for `go build` |
| Healthy load scenario (`load-settings.json`) against `load-baseline.json` | **not run** | R10 Step 3 |
| DeskFlow transport check (`DESKFLOW_DIR`, `pnpm test:transport`) | **not run** | needs the real DeskFlow checkout; DeskFlow was not modified |

## Remaining work

Run these on the Mac, in order, from the worktree's `backend/` directory (each task is its own branch; check out the branch, run, then the next one). Fix a failure on the branch where it first appears, never by skipping a test:

1. Gates for the tasks not yet run: `scripts/ca-gate.sh R8 ./internal/cs/... ./internal/contract/... ./cmd/chat`; `R9a` and `R9b` with the packages listed in their task files; `R10` with `./internal/tools/... ./internal/platform/... ./cmd/chat ./internal/architecture`.
2. The milestone gate on the final branch: `scripts/ca-gate.sh --full R11`, then `scripts/qa.sh gate`, then `git diff --check`. Expected: zero skips, no missing test names.
3. The healthy load scenario with the command in `docs/qa/clean-architecture-baseline.md`; compare counts and `check.ok` with `load-baseline.json` (latencies vary).
4. The DeskFlow transport check: set `DESKFLOW_DIR` to the real checkout and run `pnpm test:transport` there against the documented isolated backend.
5. Re-run the Mac gates for R3a–R7 if you want the authoritative record, since those were run in a cloud sandbox.

Known load-sensitive tests seen in earlier runs (all passed alone and on rerun, none touched by this refactor): `TestColdMissLoadsOnce`, `TestReceiptsHaveTheirOwnBulkhead`, `TestRunADayAgainstRealStack`. If one fails on the Mac, look at it properly before rerunning.

Nothing is pushed, merged or deployed. Remote `main` was not fetched in this work.
