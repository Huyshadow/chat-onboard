> **Mac verification update (2026-11-07):** This original record is historical. The stack is now rebased onto current main, preserving its etcd/replica removal. See [current verification](../../qa/2026-11-07-stack-verification.md) for completed checks and remaining gates.

# Handoff: backend units layout, final (after R11)

Date: 2026-11-07. Worktree `.worktrees/units-exec-chat`, stacked local branches `refactor/backend-units-R8` … `refactor/backend-units-R11` (R11 = `79acc0c`, backend tree `64089d9c97c7b9c3fe466ad9a2a5d6e48edcb310`). Nothing pushed, merged or deployed.

## Active goal
Behaviour-preserving move of the Go backend into the unit layout (`core`, `cs`, `client`, `tools` with `application`/`adapters`, shared `domain`, `contract`, `platform`). Plan: `docs/superpowers/plans/2026-11-06-backend-units-layout.md`. Result summary: `docs/qa/clean-architecture-results.md`. Structure: `docs/architecture.md`.

## State
All eleven tasks (R0 to R11) are committed. No legacy package remains; `legacy.json` and its ceiling are `[]`; `TestNoLegacyPackagesRemain` guards it.

## Not verified (read this first)
R8, R9a, R9b, R10 and R11 were written without Go 1.26.10, third-party modules or any service. Their task gates, `--full R11`, `scripts/qa.sh gate`, `git diff --check` on the Mac, the healthy load scenario and the DeskFlow transport check have **not been run by anyone**. In the cloud box only the architecture test, the module-free unit tests, the report JSON tests (isolated copy) and a tolerant type check were run. Details per task: `docs/qa/units-layout/R<id>.md`.

## Next commands (Mac, in order)
1. Per branch: `scripts/ca-gate.sh R8 ./internal/cs/... ./internal/contract/... ./cmd/chat`; R9a and R9b with the package lists in their files; `scripts/ca-gate.sh R10 ./internal/tools/... ./internal/platform/... ./cmd/chat ./internal/architecture`.
2. On `refactor/backend-units-R11`: `scripts/ca-gate.sh --full R11`, `scripts/qa.sh gate`, `git diff --check`.
3. Load scenario from `docs/qa/clean-architecture-baseline.md` with `load-settings.json`; compare with `load-baseline.json` (counts and `check.ok`, not latencies).
4. DeskFlow: `DESKFLOW_DIR=<checkout> pnpm test:transport` in DeskFlow (do not modify it).
Env: `CHAT_PG`, `CHAT_REDIS`, `CHAT_PG_REPLICA`, `CHAT_ETCD`, `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`, `-p 1`.

## Decisions to review
- R9b: client composition is `cmd/chat/clientwire`; `lagWriter` in `client/adapters/tcp`; engine repeats a few wire constants, pinned by `TestEngineConstantsMatchTheContract`; two sealed-file tests changed how they observe the result, not what they expect.
- R10: machine sampler moved to `internal/platform/machine` because tools may not import tools.
- R11: `TestLegacyAllowanceCannotGrow` and `TestLegacyBridgesCanDependOnMigratedLayers` keep their names (baseline comparison) but check new things. Delete both plus their two lines in `test-names.baseline` if you prefer.

## Rules that held
Tests keep their names when moved; teaching comments moved word for word; `permitted` was never weakened; no `legacy.json` row was added; no `t.Skip` to get a gate green.

## Known load-sensitive tests
`TestColdMissLoadsOnce`, `TestReceiptsHaveTheirOwnBulkhead`, `TestRunADayAgainstRealStack`: passed alone and on rerun in earlier sandbox runs. If one fails on the Mac, investigate before rerunning.
