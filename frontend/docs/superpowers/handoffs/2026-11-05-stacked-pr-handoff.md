# Stacked PR handoff — frontend clean architecture (2026-11-05)

One pull request per plan task, each based on the previous one. Plan: `docs/superpowers/plans/2026-11-04-chat-clean-architecture.md`. Evidence and gaps: `docs/verification-clean-architecture.md`. Repository: `Huyshadow/chat-onboard`; the code is in `frontend/`.

## 1. Before you push (on your Mac)

The commits for Tasks 6–10 were made in your repo (`chat-onboard`) through a worktree that only existed in the VM. Run once, from the repo root:

```sh
git worktree prune                      # drops the VM worktrees (t6, t7); branch 10 is otherwise "already checked out"
git branch -vv | grep frontend-architecture
git fsck --no-dangling 2>&1 | head      # optional sanity check
```

Two older lock files from an earlier session are still in `.git`: `.git/stale-worktree-wt/HEAD.lock` and `.git/refs/heads/fix/chat-configure-generation.lock`. If no git process is running, delete them.

**Do not push the local branches `-01-protocol` to `-04-attachments`.** They are stale pre-rebase pointers (for example local `-04-attachments` is `02c0cfe`, which is Task 5's commit, while `origin/...-04-attachments` is `2336076`). The `origin/` copies are the correct stack and are already pushed through `-05-session` and `frontend-legacy-cleanup`.

Push only the five new branches:

```sh
git push -u origin \
  refactor/frontend-architecture-06-desktop-session \
  refactor/frontend-architecture-07-web-session \
  refactor/frontend-architecture-08-renderer-access \
  refactor/frontend-architecture-09-boundaries \
  refactor/frontend-architecture-10-verification
```

## 2. The stack, bottom to top

Every row's base is the row above it. `Existing` means the branch is already on `origin`; if its PR is already open, leave it alone.

| # | Branch (head) | Base | Tip | Commits | State |
| --- | --- | --- | --- | --- | --- |
| 0 | `refactor/frontend-clean-architecture` | `main` | `854e44d` | 1 | Existing (PR #1 core extraction) |
| – | `refactor/frontend-architecture-plan` | `refactor/frontend-clean-architecture` | `b851ed4` | 1 | Existing (plan and spec docs) |
| 1 | `refactor/frontend-architecture-01-protocol` | `...-plan` | `6242d05` | 2 | Existing |
| 2 | `refactor/frontend-architecture-02-persistence` | `...-01-protocol` | `6af6ff5` | 2 | Existing |
| 3 | `refactor/frontend-architecture-03-submission` | `...-02-persistence` | `3f6feb1` | 2 | Existing |
| 4 | `refactor/frontend-architecture-04-attachments` | `...-03-submission` | `2336076` | 1 | Existing |
| 5 | `refactor/frontend-architecture-05-session` | `...-04-attachments` | `17c980a` | 2 | Existing |
| – | `refactor/frontend-legacy-cleanup` | `...-05-session` | `2575a67` | 7 | Existing (removes the legacy import runtime; Task 6's base) |
| 6 | `refactor/frontend-architecture-06-desktop-session` | `refactor/frontend-legacy-cleanup` | `dcc5a2c` | 1 | **New** |
| 7 | `refactor/frontend-architecture-07-web-session` | `...-06-desktop-session` | `8aa431e` | 2 | **New** |
| 8 | `refactor/frontend-architecture-08-renderer-access` | `...-07-web-session` | `1672a31` | 1 | **New** |
| 9 | `refactor/frontend-architecture-09-boundaries` | `...-08-renderer-access` | `8a9a451` | 1 | **New** |
| 10 | `refactor/frontend-architecture-10-verification` | `...-09-boundaries` | see `git rev-parse` | 3 | **New** |

Ancestry was checked: each tip contains the one above it. Compare links: `https://github.com/Huyshadow/chat-onboard/compare/<base>...<head>?expand=1`.

## 3. Create the five new PRs

With the GitHub CLI (`gh auth login` first). Titles are the task commit subjects; bodies are in section 4.

```sh
gh pr create --base refactor/frontend-legacy-cleanup \
  --head refactor/frontend-architecture-06-desktop-session \
  --title "refactor: isolate desktop session and settings policies" --body-file /tmp/pr06.md
gh pr create --base refactor/frontend-architecture-06-desktop-session \
  --head refactor/frontend-architecture-07-web-session \
  --title "refactor: isolate browser session application policies" --body-file /tmp/pr07.md
gh pr create --base refactor/frontend-architecture-07-web-session \
  --head refactor/frontend-architecture-08-renderer-access \
  --title "refactor: inject renderer access and data coordinators" --body-file /tmp/pr08.md
gh pr create --base refactor/frontend-architecture-08-renderer-access \
  --head refactor/frontend-architecture-09-boundaries \
  --title "chore: enforce frontend clean architecture boundaries" --body-file /tmp/pr09.md
gh pr create --base refactor/frontend-architecture-09-boundaries \
  --head refactor/frontend-architecture-10-verification \
  --title "docs: record whole-frontend architecture verification" --body-file /tmp/pr10.md
```

Paste each body from section 4 into the matching `/tmp/prNN.md` first (or use the compare links and paste into the web form). Open them as drafts until the Mac-only checks in section 5 pass.

## 4. PR bodies

### PR 6 — `refactor: isolate desktop session and settings policies`

Moves the main-process policies into plain modules under `src/main/application/` with owned ports: `chat-session.ts` (configure, resume, reset, blocked-state precedence, database-port publication), `attachment-actions.ts` (attach and save, one dialog at a time) and `settings.ts` (merge, revision, failed-save semantics). `ipc/handlers/chat.ts` and `settings/settings-service.ts` become thin adapters that keep the hosts, key store, dialogs, Zod parsing and the mapping of plain failures to the same IPC errors.

Scope changes from the plan (noted in it): migration, `legacyDraftStatus` and suppression no longer exist after the legacy cleanup, so they are not recreated; there is no `dispose`; `configure` returns the status through the handler.

Evidence (Linux, Node 22): 658 tests in 55 files, 48 of them new; lint and typecheck pass. Not done: the red-first run was not recorded (modules were written before the tests; a deliberate break of blocked-state precedence did fail a test), and the DB/migration integration run after production builds still has to be done on the Mac.

### PR 7 — `refactor: isolate browser session application policies`

Moves the temporary browser session's rules into `src/chat/application/web-session.ts` (+ `web-session-ports.ts`): one id per request key, a changed payload under a used key is refused, 200 outbox entries (failed ones count), 1000 request keys, 2000 retained messages, and snapshots of at most 200 conversations and 300 messages. `scripts/web/session.ts` keeps Zod parsing, the loopback host, device id and the TCP client. Plain view types live in `src/shared/chat-view.ts`; the Zod schemas in `web-chat.ts` are checked against them at compile time. Behaviour and wire payloads are unchanged; a restarted bridge forgets every session (new test).

Includes one small separate commit: `test: pass MediaError status in the save-attachment test`. The Task 6 commit had a real typecheck error there (`new MediaError('not_found')` with one argument), contrary to what its summary said.

Rulings: errors are now `WebSessionError` with a code and the same messages; `send` input is Zod-parsed before the stopped check (the server already validates first, so users see no difference); `WebSessionDeps` also takes `user`, `server` and a `connection()` getter.

Evidence: new test file written red first (module missing), then 15/15 green; scripts 36/36; full suite 674 tests; lint, typecheck and `web:build` pass; loopback tests ran without EPERM.

### PR 8 — `refactor: inject renderer access and data coordinators`

Extracts the renderer's asynchronous data policy into `src/renderer/features/chat/application/`: `conversation.ts` (cache-first paint, 50 ms coalescing, newest-load-wins, visible-only read marking, load-older races), `drafts.ts` (300 ms debounce, typing before load, unmount flush), `browser-chat.ts` (poll versus action epochs, request keys retained across uncertain sends, selection fallback), `history-model.ts` (pure merge rules moved out of `utils/`) and `chat-access.ts` (`ChatAccess = DesktopChatAccess | BrowserChatAccess`, discriminated by `kind`). Hooks and `WebChat.tsx` are thin React bindings. Access is injected at `renderer/main.tsx` (`createDesktopChatAccess`) and `renderer/web/main.tsx` (`createBrowserChatAccess`); the browser never receives a desktop-only capability.

Scope changes (noted in the plan): status, submission and attachment calls go through `access.chat` rather than extra plain port types; drafts use the cache port; `act` resolves a boolean; the polling timer stays in the view.

Evidence: 33 new coordinator tests; component tests updated to pass one stable access object; full suite 707 tests (serial); lint, typecheck, `web:build` and the renderer build pass. Not done: the coordinators were written before their tests, so there is no red run; five deliberate mutations each failed a test, which is weaker evidence.

### PR 9 — `chore: enforce frontend clean architecture boundaries`

One ESLint helper now guards every application folder (`src/chat/application`, `src/main/application`, `src/renderer/features/chat/application`) and every plain shared module (`chat-domain`, `chat-view`, `chat-session-domain`, `settings-domain`): only siblings and the named plain shared values are importable, by import, type-only import, re-export, `import()`, `import()` type, `require` or an escaping path. Plain values import only each other, so schemas depend on them, never the reverse. `docs/architecture.md` gains the full ownership table, the browser and renderer policy sections and an infrastructure inventory (DB, preload and ports, media, migration, security and windows, worker supervision) naming composition roots and ports.

Evidence: 55 fixtures run through the real configuration; 17 failed before the rules existed, then all passed; lint and typecheck pass; full suite 763 tests. Known limit: the rules cover `.ts` imports only, not `.tsx`, ambient globals or `(0, require)(...)`; the doc says so.

### PR 10 — `docs: record whole-frontend architecture verification`

Records the verification of Tasks 6–10 in `docs/verification-clean-architecture.md`, including what was **not** run, and one review fix: an independent read-only review of Tasks 7–9 found that a poll in flight for the previous conversation could replace the newly selected one and blank the pane for one interval; selecting now invalidates in-flight polls (test red, then green).

Evidence (Linux, Node 22): lint, typecheck, 764 tests in 60 files (serial), transport 33, stress 61, `web:build` and renderer build pass. **Not run, must be run on the Mac before merging the stack:** `pnpm package`, the Electron Playwright specs, the packaged smoke launch, the real-backend `web-chat` run, the DB/migration integration run and the CodeGraph refresh. The review covered Tasks 7–9 only; Tasks 1–6 were not part of it.

Deferred minors: coordinator rebuilt when the IndexedDB cache opens (a "Load older" click in that instant can be dropped); lint rules do not cover `.tsx`, globals or indirect `require`; one weak assertion in `browser-chat-application.test.ts`; web session adapter validates before the stopped check.

## 5. Checks only your Mac can do (before merging)

The VM is Linux aarch64 with Node 22; the plan asks for Node 24 and macOS.

```sh
cd frontend
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm test:transport && pnpm stress
pnpm web:build && pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check
pnpm package
pnpm exec playwright test tests/e2e/chat.spec.ts tests/e2e/zalo-patterns.spec.ts tests/e2e/web-chat.spec.ts tests/e2e/db.spec.ts tests/e2e/migration.spec.ts tests/e2e/chat-layout.spec.ts
DESKFLOW_WEB_E2E_SERVER=localhost:7001 pnpm exec playwright test tests/e2e/web-chat.spec.ts --output .run/real-backend-results
bash scripts/codegraph.sh setup && bash scripts/codegraph.sh sync
```

Also smoke-launch `out/Chat Learning-darwin-arm64/Chat Learning.app` with a disposable profile (sign in, send, attach, quit, relaunch, history). `pnpm test` in parallel can fail intermittently in `tests/unit/chat/upload-manager.test.ts` under load (it did on the unchanged base too); rerun with `pnpm test --no-file-parallelism` before treating it as real. Then tick the matching boxes in the plan's Tasks 6, 7, 8 and 10 and update `docs/verification-clean-architecture.md` with real results.

## 6. Merging the stack

Merge bottom to top. After each merge, retarget the next PR's base to `main` (GitHub does it automatically if "Automatically delete head branches" is on; otherwise `gh pr edit <n> --base main`). If you squash-merge, rebase the remaining branches: `git rebase --onto origin/main <old-parent-tip> <branch>` for each, then force-push with `--force-with-lease`.

## 7. Still open

- Tasks 1–6 had no independent whole-branch review; the review in PR 10 covers Tasks 7–9.
- Tasks 6 and 8 have no recorded red run.
- The plan's Task 10 boxes for packaging, Electron Playwright, the packaged smoke launch, the real-backend run and the CodeGraph refresh stay unticked until you run them.
