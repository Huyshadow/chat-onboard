# Frontend Legacy Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Remove old chat import machinery and unused DeskFlow APIs while preserving the current browser and Electron chat flows.

**Architecture:** Electron windows connect directly to the SQLite worker through the port broker. Remove the hidden migration renderer, legacy import channels and import-only database methods. Retain versioned storage upgrades needed to open existing current profiles.

**Tech Stack:** TypeScript, React, Electron, node:sqlite, IndexedDB, Zod, pnpm 10.33, Node 24, Vitest, Playwright.

**Status:** User approved full inline execution. Tasks 1–3 are committed; Task 4 verification remains in progress. See `../handoffs/2026-11-04-frontend-legacy-cleanup.md` for the handoff.

**2026-11-04 follow-up:** Applied the supplied configure patch, fixed the additional
automatic DAL publication race found in review, and verified 610 unit tests,
20 standard Electron integration tests (including profile relaunch), real-backend
ping-pong, packaging/ASAR contents, and native packaged send/ACK/quit/relaunch.
Packaged Playwright remains blocked by the existing debug-switch guard; actual
system-keychain access was unavailable. See `../../verification.md` for exact
commands, failures, and the mock-keychain limitation. Task 4 is not fully complete.

## Proposed scope and decisions

Branch: `refactor/frontend-legacy-cleanup`, based on Task 5 branch `refactor/frontend-architecture-05-session` at `17c980a4e1183afe6f9d77da5af26d3ba6e5ad07`.

The recommended approach removes obsolete runtime paths while preserving readable SQLite history, outbox, identity/device settings and current drafts. Old JSON/JSONL history and IndexedDB-to-SQLite draft imports cease to be supported. Do not delete, archive or automatically import old source files.

Alternatives: a smaller dead-code-only pass leaves the active hidden-window migration machinery in place; a fresh-profile reset removes more compatibility code but discards access to existing data. Neither meets the proposed balance of simpler runtime code and preserved current data.

Remove unused workspace/files/indexer/search/deep-link API contracts only after checking actual consumers. Keep chat search, active app information, settings, performance reporting and any currently used event APIs.

Keep SQLite schema upgrades, settings envelope upgrades, IndexedDB cache upgrades, input validation and crash recovery. A name containing `migration`, `DeskFlow` or `legacy` alone is not evidence that it should be removed. Preserve encryption AAD/canary strings, app origin, cache database name, cookie names and environment variables; renaming them would be a separate behavior change.

## Global constraints

- Use pnpm 10.33 and Node 24; add no dependencies.
- Keep Task 5 session retirement, attachment durability and shutdown draining behavior.
- Preserve current SQLite history, outbox, identity/device settings and current drafts.
- Do not delete, archive or automatically import old source files.
- Keep browser IndexedDB draft/cache behavior and temporary bridge sessions working.
- Leave pre-existing staged reaction tests, lab changes and the AGENTS.md edit untouched by cleanup commits.
- Use CodeGraph callers/callees/impact plus source inspection for dynamic IPC; sync after edits.
- Add meaningful behavior tests where behavior changes; do not add tests that merely assert file moves.

## Review focus

1. Existing settings v5 with migration flags must upgrade without losing identity, device or theme (Task 3).
2. Existing SQLite v2 data must reopen with intact encrypted messages, queued sends and drafts (Task 2).
3. Interrupted old imports must not silently resume with an untrustworthy outbox/cursor (Task 2).
4. A DB restart or sign-out must not give a renderer a stale identity's DAL port (Task 1).
5. Packaging must work without sqlite.html or preload-sqlite, and normal shutdown must still flush (Task 4).

## Evidence and dependency map

CodeGraph index was fresh during planning. `impact createMigrationHost --depth 2` reaches `composeChat` and `bootstrap`; `callers runMigration` and `callers createDalProxy` reach `preload-sqlite.ts`. Source inspection confirms these are active paths. CodeGraph did not resolve `importLegacyDrafts` as a symbol; inspect property routing and channel tables directly rather than treating that result as unused-code proof.

Migration wiring spans `src/main/compose/chat.ts`, `src/main/ipc/handlers/chat.ts`, `src/main/ports/port-broker.ts`, `src/main/main.ts`, `src/main/compose/windows.ts`, DB host/runtime/control protocol, shared IPC and renderer status copy. The draft importer APIs are exposed by preload; no renderer call sites appeared in the source search.

### Task 1: Remove the hidden migration runtime and route DAL directly

**Files:**
- Delete: `src/main/migration/legacy-source.ts`, `legacy-files.ts`, `migration-host.ts`, `migration-window.ts`.
- Delete: `src/shared/migration/migrator.ts`, `dal-proxy.ts`, `src/shared/legacy-chat.ts`, `src/shared/ipc/migrate.ts`.
- Delete: `src/preload/preload-sqlite.ts`, `sqlite.html`.
- Modify: `src/main/compose/chat.ts`, `src/main/ipc/handlers/chat.ts`, `src/main/ports/port-broker.ts`, `src/main/main.ts`, `src/main/compose/windows.ts`, `forge.config.ts`, `vite.renderer.config.ts`.
- Modify: `src/db/runtime.ts`, `src/db/control-protocol.ts`, `src/main/db/db-host.ts`.
- Modify: `src/shared/ipc/channels/chat.ts`, `src/shared/ipc/channel-names.ts`, `src/shared/ipc/events.ts`, `src/shared/limits.ts`, `src/renderer/features/chat/hooks/useChatStatus.ts`, `src/renderer/features/chat/utils/model.ts`, `ui-copy.ts`.
- Test: `tests/unit/chat/chat-runtime.test.ts`, `tests/unit/db/db-runtime.test.ts`, `tests/component/chat-panel.test.tsx`; create `tests/unit/chat/chat-startup.test.ts` and `chat-port-broker.test.ts` for injected main-process dependencies.

**Interfaces:** Retain `PortBroker.openWindowLink`, `relinkHosts` and `retargetDal` (used for session rebinding); remove `dalTarget`, `dalWindow` and `connectViaWindow`. Remove `ChatDeps.sqliteUrl`, migration handler dependencies, migration status variants/progress and `shutdownMigration`. DB roles become `window | chat`; remove migrated control responses and migration-specific host subscriptions. Leave draft import channels for Task 2 so this task remains buildable.

- [x] Add startup tests: configure opens key/database then starts chat directly, including an empty database; sign-out during an awaited open cannot start an obsolete identity. Assert no legacy filesystem dependency is needed.
- [x] Add broker tests: trusted window gets the DB endpoint directly; `dalSession() === null` prevents attaching; a DB restart reattaches the current session; untrusted/destroyed windows receive no port. Run the new tests before implementation and record the expected failing assertions.
- [x] Remove migration startup and shutdown orchestration, hidden window filtering, status copy, build entries and shared migration events/channels. Preserve ordinary key/database failure handling and host disposal order.
- [x] Remove migrate routing from DB runtime and migrate roles/notifications from control protocol and host; retain normal open, draft cleanup, media and window/chat port operations.
- [x] Run `corepack pnpm exec vitest run tests/unit/chat/chat-startup.test.ts tests/unit/chat/chat-port-broker.test.ts tests/unit/chat/chat-runtime.test.ts tests/unit/db/db-runtime.test.ts tests/component/chat-panel.test.tsx` and `corepack pnpm typecheck`. Require exit 0.
- [x] Commit only this task's explicit paths with message `refactor: remove hidden legacy chat migration runtime`.

### Task 2: Remove legacy database and draft import APIs

**Files:** `src/db/database.ts`, `src/db/drafts.ts`, `src/db/schema.ts`, `src/db/runtime.ts`, `src/db/control-protocol.ts`, `src/main/db/db-host.ts`, `src/main/ipc/handlers/chat.ts`, `src/shared/ipc/dal.ts`, `src/shared/ipc/channels/chat.ts`, `src/shared/ipc/channels/index.ts`, `src/shared/ipc/channel-names.ts`, `src/shared/desktop-api.ts`, `src/preload/preload.ts`, `src/main/compose/chat.ts`.

**Tests:** `tests/unit/db/db-database.test.ts`, `db-drafts.test.ts`, `db-runtime.test.ts`; `tests/unit/chat/chat-draft-preload.test.ts`, `chat-draft-lifecycle.test.ts`; add `tests/unit/db/db-schema-upgrade.test.ts`.

**Interfaces:** Keep `loadDraft(convId): { text: string }`, `saveDraft(convId, text): { saved: true }`, `clearDrafts(): void`; remove `importDrafts`, `legacyDraftState`, `finishLegacyDraftImport`, `migrateBegin`, `migrateAppend`, `migrateFinish`, legacy draft status/import preload APIs and `allowLegacyDraftImport`. Remove `hasData`/opened metadata if no non-import consumer remains, updating host/runtime together.

- [x] Add tests that seed a genuine v2 SQLite schema with encrypted history, draft, outbox and ID state; open with the new code and compare all values after reopening. Assert wrong keys and future schemas still fail.
- [x] Define interrupted-import behavior: if `ids.migrating` exists, refuse opening with a distinct recoverable DB failure surfaced through existing retry/reset UX; preserve files and do not start chat. Add a regression assertion. Do not silently remove the marker or trust partially imported cursors/outbox. This narrow safety check remains until interrupted profiles are explicitly unsupported.
- [x] Add draft tests covering empty deletion, encrypted persistence/reopen, sign-out cleanup and writes rejected after window quiescence. Run the new behavior tests and record failures before changing implementation.
- [x] Advance SQLite schema to v3. Preserve existing v1/v2 steps; add a transactional v3 step dropping only `draft_tombstones` and `draft_migration`. Never drop `drafts`, messages, outbox, conv_state or ids. Assert fresh and v2-upgraded databases reach v3 with the same live tables.
- [x] Delete import-only database statements/methods and all legacy draft channel/API routes. Simplify draft deletion to delete its row and clearDrafts to clear drafts transactionally. Keep identity checks and clear-before-close behavior.
- [x] Run `corepack pnpm exec vitest run tests/unit/db tests/unit/chat/chat-draft-preload.test.ts tests/unit/chat/chat-draft-lifecycle.test.ts tests/unit/chat/chat-storage-contracts.test.ts` and `corepack pnpm typecheck`. Require exit 0.
- [x] Commit explicit task paths with message `refactor: remove legacy import APIs from chat storage`.

### Task 3: Narrow settings and unused desktop contracts

**Files:** `src/main/settings/settings-service.ts`, `src/main/settings/migrations.ts`, `src/shared/ipc/channels/settings.ts`, `src/main/ipc/handlers/chat.ts`, `src/shared/desktop-api.ts`, `src/preload/preload.ts`, `src/shared/ipc/channel-names.ts`, `src/shared/ipc/events.ts`, `src/shared/ipc/channels/app.ts`, `src/renderer/lib/errors.ts`, `tests/helpers/fake-desktop.ts`.

**Deletion candidates after consumer checks:** `src/shared/ipc/channels/workspace.ts`, `files.ts`, `indexer.ts`, `search.ts`, `src/shared/ipc/rel-path.ts`. Remove only modules with no remaining live consumer; preserve shared primitives still used by chat/security.

**Tests:** `tests/unit/chat/chat-draft-settings.test.ts`, `tests/unit/extraction/scope.test.ts`, `tests/component/chat-only-app.test.tsx`, `tests/web/chat-untrusted.test.ts`; create `tests/unit/chat/chat-settings-upgrade.test.ts`.

**Interfaces:** Settings become `{ appearance: { theme }, chat: { user, server, device } | null }`; remove `migrateFullyDone`, `legacyDraftSuppressed` and `SettingsService.suppressLegacyDraftImport`. Advance `SETTINGS_VERSION` from 5 to 6; add step 5 projecting supported fields while preserving user/server/device/theme. Keep steps 1–4 unchanged.

- [x] Add a version-5 settings fixture containing both migration flags; assert upgrade preserves exact user/server/device/theme, emits version 6 on save, and does not enter read-only mode. Assert a future version remains protected and failed saves retain prior settings. Run and record expected failures.
- [x] Implement the v6 projection and remove suppression writes and migration flag reads/writes from chat handlers/settings service.
- [x] Query CodeGraph callers/impact for each deletion candidate, inspect preload/event registries and test fixtures, then remove unreachable workspace/files/index/search and deep-link surface together with stale errors. Keep chat search and any proven active app/menu API.
- [x] Update fake desktop API implementations to match the actual preload surface; do not stub removed capabilities back in.
- [x] Run `corepack pnpm exec vitest run tests/unit/chat/chat-settings-upgrade.test.ts tests/unit/chat/chat-draft-settings.test.ts tests/unit/extraction/scope.test.ts tests/component/chat-only-app.test.tsx tests/web/chat-untrusted.test.ts` and `corepack pnpm typecheck`. Require exit 0.
- [x] Commit explicit task paths with message `refactor: narrow settings and desktop APIs to chat`.

### Task 4: Replace migration coverage and verify the complete app

**Files:** Delete `tests/e2e/migration.spec.ts` and `tests/e2e/legacy-fixture.ts` after moving any reusable current-profile setup into `tests/e2e/helpers.ts`. Update `tests/e2e/db.spec.ts`, `tests/e2e/chat.spec.ts`, `tests/unit/extraction/scope.test.ts`, `README.md`, `docs/architecture.md`, `docs/message-flow.md`, `docs/verification.md`; inspect `src/renderer/README.md` for affected references. Historical design/plan documents remain historical.

**Interfaces:** Packaged app uses only the normal renderer and preload; tests verify current profile persistence through restart without migration helpers.

- [ ] Extend packaged DB tests to open a pre-existing supported SQLite profile, preserve history/drafts/outbox, and send after relaunch. Cover sign-out and shutdown during queued persistence using existing fixtures. Run relevant new behavior assertions before implementation/fixture replacement.
- Standard Electron profile coverage passed with all original assertions; native packaged history/composer draft relaunch passed. Automated packaged profile coverage remains blocked.
- [x] Retire tests proving removed import behavior; retain and adapt encryption, reset, storage failure and current draft lifecycle coverage. Do not delete failing current-behavior tests to make the suite pass.
- [x] Update current documentation: remove claims of legacy import support, explain old source files are left alone, document supported current profile upgrades and interrupted-import recovery. Record actual verification commands/results only.
- [x] Run `corepack pnpm lint`, `corepack pnpm typecheck`, `corepack pnpm test`, `corepack pnpm test:transport`, `corepack pnpm stress`, `corepack pnpm web:build`, and `corepack pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`. All must exit 0; rerun loopback tests with escalation if sandbox EPERM blocks them.
- [ ] With source edits finished, run `corepack pnpm package` once, then `corepack pnpm exec playwright test tests/e2e/db.spec.ts tests/e2e/chat.spec.ts tests/e2e/web-chat.spec.ts`. Use the documented installed browser path where needed; require zero failures and explicitly report skips. Check artifact build output for absence of preload-sqlite and sqlite.html.
- [x] Run the real-backend browser/desktop check with `DESKFLOW_WEB_E2E_SERVER=localhost:7001` only when that backend is available; these tests send messages. Record unavailable backend coverage as unverified, never infer success from fixture tests.
- [x] Search active source/build/docs for removed symbol names and inspect every remaining match. Run `bash scripts/codegraph.sh sync`, `bash scripts/codegraph.sh status`, `git diff --check` and inspect the staged diff for unrelated files.
- [x] Commit explicit task paths with message `test: verify chat after legacy removal`; summarize passed checks, unverified checks and retained compatibility boundaries.

## Execution handoff

User approved execution, then requested committing and pushing all current work for Claude Code to continue. See [the continuation handoff](../handoffs/2026-11-04-frontend-legacy-cleanup.md). Task 4 is not complete until its remaining runtime checks and review are resolved.
