# Clean architecture verification — 2026-11-04

Worktree: `/Users/lap15231/.codex/worktrees/b735/chat-onboard/frontend`
Branch: `refactor/frontend-clean-architecture`
Base: `ebb46e17ac484aedb84955dcfb60838fb0f5f119`
Runtime: Node 24.22.2, pnpm 10.33.0 through Corepack.

## Checks

| Check | Result |
| --- | --- |
| `pnpm lint` | Passed |
| `pnpm typecheck` | Passed across all three TypeScript projects |
| `pnpm test` | 40 files, 537 tests passed |
| `pnpm test:transport` | 2 files, 33 real loopback TCP/HTTP tests passed |
| `pnpm stress` | 2 files, 61 tests passed |
| `pnpm web:build` | Browser client and Node HTTP bridge built |
| `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check` | Passed |
| `pnpm package` | macOS arm64 Electron package built |
| Existing `chat`, `zalo-patterns`, `web-chat` Playwright specs | 11 integration tests passed |
| `web-chat` Playwright spec with `DESKFLOW_WEB_E2E_SERVER=localhost:7001` | 1 real-backend test passed |
| ESLint behavioral probes | Infrastructure/IPC imports rejected in application; domain imports rejected; local application and domain imports allowed, including checks for parent-directory escapes |
| CodeGraph sync/status | Current: 246 files, 3,657 nodes, 11,024 edges |
| `git diff --check` | Passed |

The real-backend test sent uniquely named Alice/Bob messages through browser HTTP and desktop TCP, checked server acceptance and peer delivery, refreshed the browser, and restarted Electron using the same desktop profile to verify SQLite recovery. This is a separate result from fixture transport tests.

The Electron integration specs launch the production Vite output using the repository's Electron helper; package generation was verified separately. No signed distribution or packaged ASAR launch was tested. Browser artifacts are in ignored `test-results/`; real-backend artifacts are in `.run/real-backend-results/`.

## Test and review notes

New application contract tests initially failed because the new core module was absent. They now cover persist-before-send, supplied history page size, gap/stale-page behavior, duplicate delivery, attachment acceptance and retry cancellation without protocol/storage adapters. An existing runtime test caught a stale uploader import after moving the retry helper; it was corrected before the full suite passed.

Independent read-only review found no blocking runtime issues. It identified an import-rule path escape using `./../protocol`; a failing behavioral lint probe reproduced it. The rule was tightened and probes, lint, typecheck and all 537 tests passed afterward. No review findings remain deferred.

Dependencies and browser binaries were installed under the isolated worktree. A local ignored `.run/bin` pnpm shim was required because Forge spawns `pnpm` directly. Rollup emitted existing third-party Zod annotation warnings; builds succeeded. The original checkout and its backend edits were left untouched.

## Task 5 — worker session extraction (2026-11-04)

Base: `2336076`; branch: `refactor/frontend-architecture-04-attachments`.
This section records Task 5 only; the earlier checks above are historical evidence
for the original messaging-core extraction, not whole-frontend completion.

`application/session.ts` now owns the shared start/stop/request queue, admission,
store-open retry exhaustion, replacement generations and flush-before-stop policy.
Runtime composes concrete resources and translates IPC replies; native paths and
media URLs remain in adapters. Selected-file tokens are released after the queued
request settles. The unused adapter `reply-error.ts` was removed.

| Fresh check | Result |
| --- | --- |
| `pnpm exec vitest run tests/unit/chat/chat-session-application.test.ts tests/unit/chat/chat-runtime.test.ts tests/unit/chat/chat-client-recovery.test.ts` | 3 files, 69 tests passed |
| `pnpm lint` / `pnpm typecheck` | Passed; all three TypeScript projects |
| `pnpm test` | 45 files, 597 tests passed, with loopback permission |
| `pnpm package` | macOS arm64 package built; local pnpm shim on PATH and download permission required |
| `pnpm exec playwright test tests/e2e/chat.spec.ts --output .run/task-5-e2e-results` | 5 passed: messaging/reconnect, worker/renderer recovery, attachment upload/range/save and media after worker restart |
| Packaged executable startup with a disposable profile | `app.ready` reports `packaged: true`; window became interactive and app remained running for 6 seconds before termination |
| `git diff --check` | Passed |

The initial session suite failed because the factory was absent. A cancelled store
retry callback was also reproduced red, then fixed with retry generation checks.
Existing DAL-link tests caught duplicate opening when start preceded the first DAL
port; the application now recognizes a session already opened in that generation.
Tests also cover stop waiting for write outcomes, failed writes, timed-out queued
requests, DAL loss during file inspection, and late old-session flush publication.

The Electron integration suite launches production Vite output against fixtures.
The packaged artifact is `out/Chat Learning-darwin-arm64/Chat Learning.app`.
Playwright's packaged messaging/restart attempt was rejected by the existing
security guard because Playwright adds debugging flags; normal packaged startup
was checked separately without those flags. Packaged messaging/restart and an
external-backend run were not verified in this task. Whole-branch review and the
remaining compatibility gates stay with Task 10.
