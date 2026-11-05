# Legacy cleanup continuation handoff

**Follow-up completed on 2026-11-04:** The supplied `8a8a837` patch was applied
as `edd0b17`; review also reproduced and fixed stale DAL publication on automatic
DB link-up. Current results and remaining packaged-automation limitations are in
[the verification record](../../verification.md#legacy-cleanup-follow-up--2026-11-04)
and [the current handoff](CODEX-PROMPT.md). The remaining-work list below is the
historical handoff, superseded by those results.

User requested pushing all current work so Claude Code can finish it. Continue on `refactor/frontend-legacy-cleanup`; do not redo Tasks 1–3. Read AGENTS.md, README.md, docs/message-flow.md, docs/codegraph.md and the approved plan at `docs/superpowers/plans/2026-11-04-frontend-legacy-cleanup.md`.

## Implemented

- `999a753`: remove hidden migration renderer/runtime; connect DAL directly; guard obsolete startup after sign-out; preserve shutdown draining.
- `126fbc8`: remove history/draft import APIs; SQLite schema 3 drops only import bookkeeping tables; retain encrypted live data and frozen schema steps; reject interrupted imports with recoverable `E_DB_IMPORT_INCOMPLETE`.
- `995aef9`: settings version 6 preserves theme/user/server/device while removing import flags; remove unused desktop APIs after CodeGraph and dynamic wiring checks.
- Remaining changes add supported-profile restart coverage, packaged binary launch via `DESKFLOW_E2E_PACKAGED=1`, update API/test fixtures and compatibility documentation, and remove unused hidden-window tracking.
- User separately authored/staged reaction goals/tests, lab changes and AGENTS.md CodeGraph rules. They are included in the push at the user's explicit request to push all. Preserve them; they were not authored as cleanup changes.

## Verification already observed

Local logs are under `.run/legacy-cleanup/` (ignored, not pushed). Latest recorded executions: lint and typecheck exit 0; full tests 607/607 across 50 files; transport 33/33; stress 61/61; web build and renderer Vite build exit 0. CodeGraph sync completed and status was fresh. Focused Tasks 1/2/3 checks passed 109/90/26 tests respectively. These results do not establish packaged or external-backend correctness.

## Remaining work (finish before claiming complete)

1. Review the full branch diff against base `17c980a4e1183afe6f9d77da5af26d3ba6e5ad07`, particularly the five review-focus items in the plan. An attempted fresh reviewer failed with a model usage limit and produced no review. Do not treat it as reviewed.
2. Check startup configuration races in `src/main/ipc/handlers/chat.ts`: generation is captured inside signIn after settings persistence. Determine whether a second configure arriving during a pending settings write could still start an obsolete identity. Existing regression covers sign-out during awaited DB open. Investigate before changing behavior.
3. Package with Node 24 and pnpm 10.33 on PATH. Last `corepack pnpm package` stopped before building: `spawn pnpm ENOENT` during Forge system checks. Existing local `.run/bin/pnpm` shim can resolve this. Example local command: `env PATH="/Users/lap15231/.nvm/versions/node/v24.22.2/bin:$PWD/.run/bin:$PATH" pnpm package`. On another checkout, use that machine's Node/pnpm installation. This failure was tooling, not a successful package.
4. Run packaged Electron/fixture suites (request tool escalation for GUI or loopback EPERM): `DESKFLOW_E2E_PACKAGED=1 PLAYWRIGHT_BROWSERS_PATH="$PWD/.run/playwright" PATH="$PWD/.run/bin:$PATH" corepack pnpm exec playwright test tests/e2e/db.spec.ts tests/e2e/chat.spec.ts tests/e2e/web-chat.spec.ts tests/e2e/zalo-patterns.spec.ts`. Use installed Playwright browser location for the machine. Inspect skips and failures explicitly. No successful run of the new profile-relaunch test yet.
5. The new DB test seeds SQLite draft via actual `desktop.chat.saveDraft` separately from the composer (composer intentionally uses IndexedDB). It downgrades the closed encrypted current DB to genuine v2 bookkeeping layout, then verifies schema 3 restart, retained history/drafts/outbox and untouched old source files. First attempted run used stale dev artifacts and failed on draft expectation; fixture corrected, package/retest still pending. Do not delete valid current behavior assertions to make it green.
6. Inspect packaged asar for absence of `sqlite.html` and `preload-sqlite`. Confirm shutdown/queued persistence behavior using existing E2E coverage.
7. Backend localhost:7001 was reachable during this session. Recheck availability without starting/stopping it. If available, run the real-backend check with `DESKFLOW_WEB_E2E_SERVER=localhost:7001` (and packaged flag for desktop). These tests send messages. Fixture tests do not establish backend correctness.
8. Update docs/verification.md with actual runtime results. Resolve findings, rerun checks affected by any edits, sync CodeGraph, run `git diff --check`, finish Task 4 checkboxes, commit and push follow-up changes.

## Compatibility constraints

Keep existing SQLite history/outbox/drafts/IDs, current settings identity/device/theme, IndexedDB caches/drafts, encryption AAD/canary strings, origins, cookie names and environment variables. Old JSON/JSONL/IDB-to-SQLite imports are removed; old source files must remain untouched. Interrupted legacy imports are refused through existing retry/reset UX. Preserve Task 5 session retirement, attachment durability and shutdown draining.

## Execution rulings

- Used `.run/legacy-cleanup` ledger because the installed task-start helper failed (task-brief not executable) and default workspace was outside writable roots; cost: local-only execution records.
- Retired migration-only E2E fixtures in Task 1 to keep removed contracts typecheckable; replacement profile coverage added in Task 4 but not yet validated end to end.
- Preserved ordinary settings write-failure semantics: session memory may update while failed disk writes retain prior persisted settings; existing tests/UI require this behavior.
