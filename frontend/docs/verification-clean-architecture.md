# Clean architecture verification — 2026-11-04

> **Historical record.** The results below are from the date in the title and are not rerun. Some commands have since gone (`pnpm stress`, `pnpm kr1`). Current checks: `pnpm lint && pnpm typecheck && pnpm test`, `pnpm test:transport`, `pnpm e2e`, and the reaction OKRs in [verification-reaction.md](verification-reaction.md).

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
| Existing `chat`, `chat-patterns`, `web-chat` Playwright specs | 11 integration tests passed |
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

`application/session/session.ts` now owns the shared start/stop/request queue, admission,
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

## Tasks 6–10 — desktop policies, browser session, renderer access, boundaries (2026-11-05)

Branch: `refactor/frontend-architecture-10-verification`, stacked on `...-09-boundaries` → `-08-renderer-access` → `-07-web-session` → `-06-desktop-session`.
Environment: Linux aarch64 VM, Node 22.23.4 (the plan asks for Node 24), pnpm 10.33.0 installed with npm. The earlier sections above are historical evidence, not evidence for this stack.

| Check | Result |
| --- | --- |
| `pnpm lint` | Passed |
| `pnpm typecheck` | Passed across all three TypeScript projects |
| `pnpm test --no-file-parallelism` | 60 files, 764 tests passed |
| `pnpm test:transport` | 2 files, 33 loopback TCP/HTTP tests passed |
| `pnpm stress` | 2 files, 61 tests passed |
| `pnpm web:build` | Browser client and Node bridge built |
| `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check` | Passed |
| `git diff --check` | Passed |
| `pnpm package` | **Not run** (needs the macOS toolchain) |
| Playwright `chat`, `chat-patterns`, `web-chat`, `db`, `migration`, `chat-layout` specs | **Not run** (need Electron and a display) |
| Packaged macOS smoke launch with a disposable profile | **Not run** |
| `web-chat` spec against the external backend (`DESKFLOW_WEB_E2E_SERVER=localhost:7001`) | **Not run** |
| DB/migration integration after production builds (Task 6) | **Not run** |
| CodeGraph refresh (`docs/codegraph.md`) | **Not run** |

Run the unchecked rows on the Mac before merging the stack; nothing above substitutes for them.

`pnpm test` in parallel fails intermittently in `tests/unit/chat/upload-manager.test.ts` on this VM (a different test each run; it passes alone and repeatedly), and it did so on the unchanged base too. The serial run above is the evidence.

### Test-first record

- Task 7: `web-session-application.test.ts` failed on the missing module, then passed (15 tests).
- Task 9: 17 of 55 boundary fixtures failed before the ESLint rules existed, then all passed.
- Task 8: the coordinators were written before their tests, so there is no red run. Five deliberate mutations (visible-only reload, load-older after dispose, draft overwrite, stale poll, send-key reuse) each failed a test, which is weaker evidence.
- Task 6 had the same gap (see its plan notes).
- The review fix below was test-first: the new test failed (`expected 'one' to be 'two'`), then passed.

### Independent review

An independent read-only review of `dcc5a2c..HEAD` (Tasks 7–9) found no Critical issue and one Important issue: after switching conversations, an in-flight poll for the previous conversation could replace the new one and leave the pane blank for one poll interval. Fixed by invalidating in-flight polls on selection (`browser-chat.ts`), with `a poll for the previous conversation cannot replace the newly selected one` red then green; the suite was green afterwards. Tasks 1–6 were not part of this review.

Deferred minors (not fixed, by design):

- The conversation hook rebuilds its coordinator when the IndexedDB cache opens; a "Load older" click or a publish in that instant can be dropped or briefly overwritten, and the next load restores it.
- ESLint boundary rules cover `.ts` imports only: `.tsx` files, ambient globals (`process`, `document`) and `(0, require)(...)` are not restricted. `docs/architecture.md` says so.
- `tests/web/browser-chat-application.test.ts` "only ever calls the browser access operations" checks the coordinator's keys, not which access methods it calls.
- The web session adapter Zod-parses `send` before the stopped check and now throws synchronously; the server validates first, so users see no difference.

## Mac verification and PR publication — 2026-11-05

Checkout: `/private/tmp/chat-onboard-stack-verify/frontend`; macOS arm64,
Node 24.22.2, pnpm 10.33.0. Verified tree: `f44bb01` (subsequent changes
in this PR update documentation only). Logs: `.run/stack-verification/`.
This section supersedes the Linux section's pending Mac checks where stated.

| Fresh check | Result |
| --- | --- |
| Lint / typecheck | Passed; all three TypeScript projects |
| `pnpm test --no-file-parallelism` | 60 files, 764 tests passed |
| `pnpm test:transport` | 2 files, 33 tests passed |
| `pnpm stress` | 2 files, 61 tests passed |
| Browser/bridge and renderer production builds | Passed |
| `pnpm package` | macOS arm64 package passed with a local pnpm shim on PATH |
| Existing chat, chat-patterns, web-chat, db and chat-layout Playwright specs | 23 passed after production packaging |
| External-backend web-chat spec, `DESKFLOW_WEB_E2E_SERVER=localhost:7001` | 1 passed, including browser refresh and full desktop restart |
| Packaged startup with disposable profile and mock keychain | `app.ready` reports `packaged:true`; window reports interactive; process stayed alive for eight seconds before termination |
| CodeGraph setup, sync and status | Up to date: 276 files, 3,940 nodes, 11,817 edges |

The initial sandboxed unit run had seven loopback EPERM failures; the complete
rerun with loopback access passed. The first package attempt could not find
`pnpm`; adding the local Corepack shim resolved that environment issue.
The legacy cleanup removed `tests/e2e/migration.spec.ts`; supported SQLite
profile/relaunch compatibility is covered by the passing `db.spec.ts`.
The external backend was already running; it was not reset or reconfigured.

Artifact: `out/Chat Learning-darwin-arm64/Chat Learning.app`. The full native
packaged sign-in/send/attachment/quit/relaunch/history smoke remains unverified:
computer-use access to Chat Learning was not approved. The startup check and
production-output Playwright checks are separate evidence. Mock-keychain
startup does not verify system-keychain access. At that point, independent review of Tasks 1–6 was still outstanding; the
follow-up review below addresses it. The earlier review covered Tasks 7–9.

The frontend stack already contains current `origin/main` (`849f26f`), so no
commit rewrite or force push was necessary. Stale local Tasks 0–4 pointers were
backed up under `backup/2026-11-05-stack/` and aligned with origin. Task 6 now
ends at `046e059`, including its existing MediaError test/typecheck fix; Task 7
contains only its browser-session extraction. All five new branches were pushed.
PRs 14–18 are stacked on PR 13 and each preceding task. See the published
[stack handoff](superpowers/handoffs/2026-11-05-stacked-pr-handoff.md).

## Follow-up independent review and recovery fixes — 2026-11-05

The independent Tasks 1–6 review is complete. It found no Critical issue and
two Important recovery defects; both were fixed test-first and approved on
rereview, including follow-up reconnect and stale-database races. The review
and evidence limits are in [the review record](reviews/2026-11-05-frontend-tasks-1-6.md).

- Automatic DB reopening now restores DAL readiness/port publication only for
  the configuration that actually requested the keyed database target. An old
  target cannot be accepted after a newer identity's settings write fails.
- Attachment hash and outcome persistence failures now receive up to eight
  automatic storage retries, independently of the HTTP budget. The coordinator
  retains the hash and completed media result, avoids retransferring completed
  uploads, and handles reconnect while an outcome write is pending. Persistent
  storage failure leaves the queue held and reports `persistence_unavailable`;
  a later kick/reconnect can retry. Stop cancels scheduled recovery.

Verification checkout: `/private/tmp/chat-onboard-stack-followup/frontend`.
Runtime: macOS arm64, Node 24.22.2, pnpm 10.33.0. The following checks were rerun
after the final runtime changes; later changes only update documentation.

| Fresh check | Result |
| --- | --- |
| `pnpm lint` / `pnpm typecheck` | Passed |
| `pnpm test --no-file-parallelism` | 60 files, 773 tests passed |
| `pnpm test:transport` / `pnpm stress` | 33 / 61 tests passed |
| Browser/bridge and renderer production builds | Passed |
| `pnpm package` | macOS arm64 package passed |
| Existing chat, chat-patterns, web-chat, db and chat-layout Playwright specs | 23 passed |
| External-backend web-chat, `DESKFLOW_WEB_E2E_SERVER=localhost:7001` | 1 passed |
| Fresh packaged startup with disposable profile/mock keychain | `packaged:true`, interactive window; stayed alive eight seconds before termination |
| CodeGraph setup/sync/status | Current: 276 files, 3,948 nodes, 11,874 edges |
| `git diff --check` | Passed |

Separately, the published Task 6 tip `046e059` was checked alone: typecheck,
48 desktop policy/adapter tests, and all 658 tests in 55 files passed. This
checks the original intermediate tip; the newly reviewed recovery fixes live
in the top PR #18.

The first fix-verification lint run exposed call sites that needed to explicitly
ignore the new durability promises; those tests were updated, and the complete
final verification above passed. Nine added regression cases were observed red
before their fixes (eight attachment cases and one stale-database case); the
existing DB recovery test also failed on missing DAL readiness before its fix.
The reviewer independently reran 48 affected tests on the final fixes.

One minor resource cleanup is deferred: a cancelled runner whose save succeeds
can retain its hash/outcome cache until session stop. It cannot retransmit the
already completed upload. No Critical or Important review finding remains open.

Full native packaged sign-in/send/attachment/quit/relaunch/history smoke remains
unverified because computer-use access to Chat Learning was not approved. The
mock keychain does not verify system-keychain access. These remain distinct
from passing packaged startup and production-output integration tests. Logs and
artifacts are under this checkout's `.run/stack-verification/`.

## Layer folders — branches 12 to 16 (2026-11-05)

Pure restructure: `src/chat`, `src/db`, `src/main` and `src/renderer/features/chat` gained `adapters/` (and `presentation/` in the renderer). No behaviour change is intended; each branch is a stack of single-folder renames whose only edits are import paths, path assertions and the `styles.css` `@import`, plus the ESLint rules and fixtures below.

| Check (Linux aarch64, Node 22, run on each of branches 12 to 15) | Result |
| --- | --- |
| `pnpm typecheck` after every folder move | Passed |
| `pnpm exec eslint src tests scripts eslint.config.mjs` | Passed |
| Serial `vitest run` in two parts (`tests/{unit/extraction,unit/scripts,unit/chat,web}` and the rest, including component tests) | 12: 774 passed. 13: 782. 14: 792. 15: 805 |
| `pnpm web:build` and the renderer `vite build` (branch 15) | Passed; search worker and chat styles are in the output |
| Diff of each move commit | Only import, path-assertion and `@import` lines changed |

Test-first record: for each process, the fixtures were written against a real moved file before the ESLint rule existed and failed for the intended reason (chat 4, db 3, main 6, renderer 6 failures), then passed once the rule was added. One db rule was first placed above an older `src/db/**` block that replaced it; the test caught that before any commit was kept.

Not run: `pnpm test` as one invocation (it did not finish in this VM, so the suite ran in the two serial parts above), `pnpm package`, the Electron Playwright specs, a packaged-app launch, the real-backend `web-chat` spec, database migration integration, the CodeGraph refresh, and Node 24. Run those on the Mac before merging the stack. `upload-manager.test.ts` failed once under load on branch 13 and passed alone three times and in the next full serial run, as it has on unchanged code.
