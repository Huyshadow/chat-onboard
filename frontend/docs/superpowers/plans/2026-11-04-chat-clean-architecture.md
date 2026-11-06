# Frontend Clean Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement inline, task-by-task, then request one independent whole-branch review. Preserve the existing execution method. Steps use checkbox syntax for tracking.

**Goal:** Apply Clean Architecture throughout the Electron/browser client for easier long-term maintenance.

**Architecture:** Extend the completed messaging-core extraction using process-local application modules and owned ports. Keep I/O, frameworks and validation in adapters, with explicit state ownership and composition roots. Each task leaves the application runnable.

**Tech Stack:** TypeScript, React, Electron, Node 24, pnpm 10.33.0, Zod, SQLite, IndexedDB, ESLint, Vitest and Playwright.

**Spec:** `docs/superpowers/specs/2026-11-04-chat-clean-architecture-design.md`

## Global Constraints

- Use Node 24 and pnpm 10.33.0. Add no dependencies.
- Preserve runtime ownership and renderer organization in AGENTS.md.
- Preserve wire payloads, frame numbers, IPC channels, HTTP routes, validation limits, SQLite schema, encryption and settings formats.
- SQLite remains durable desktop storage; IndexedDB remains a renderer cache; browser bridge sessions remain temporary memory.
- Preserve request deduplication, ordering, catch-up, attachment metadata, cursor transactions, identity isolation and crash recovery.
- Preserve settings failure/read-only behavior, legacy migration, key-loss recovery, non-destructive reset/archive and shutdown flushes.
- Work on the existing frontend refactor branch; preserve unrelated edits and the external backend.

## Baseline and execution

Completed baseline: PR #1 at `343aca53d5d8cbbd450abc0541b9128dafe63e39`. Its original core extraction and verification are historical; all tasks below are pending. Do not repeat the extraction or use old results as new evidence.

Use `/Users/lap15231/.codex/worktrees/b735/chat-onboard/frontend`; obtain filesystem permission before writes outside the active writable workspace. Read AGENTS.md, README, message-flow, this plan and the spec. Inspect status and preserve unrelated changes. Paths below are frontend-relative; file lists describe proposed changes, not already-created files.

Task order is deliberate. Each task includes its configuration and documentation changes. Keep current public factories while replacing internals; remove obsolete paths through direct import updates, without compatibility barrels. Add no unused skeletons. Run new behavioral tests red before implementation, then green with existing affected tests, lint and typecheck. Commit only the task's files. Loopback EPERM requires escalation and rerun.

Reviewed spec clarifications are incorporated into Tasks 1–5, 7 and 9 below. This documentation revision does not complete implementation tasks.

## Review Focus

- Failed save followed by reconnect/another pump never transmits an undurable send or loses request identity: Tasks 2–3.
- Late append/upload completion from a replaced session cannot rewind committed state or publish stale changes: Tasks 2, 4–5.
- Sign-out/reset during migration or unavailable keys preserves encrypted data and blocked-state precedence: Task 6.
- Settings save failure preserves the ordinary-update versus durable-suppression distinction: Task 6.
- Identity/conversation switches during history/cache/search/draft work cannot leak data or mark unseen messages read: Task 8.

## Task 1: Normalize failures at the protocol boundary

**Files:** Modify `src/chat/application/chat-engine.ts`, `application/engine.ts`, `src/chat/engine.ts`, `tests/unit/chat/chat-application.test.ts`, `chat-engine.test.ts`.

**Interfaces:** Replace application `error` with `{ type: 'sendRejected'; clientMsgId: string; retryable: boolean }` and `{ type: 'catchUpRejected'; convId?: number; retryable: boolean }`. Keep `createEngine` as the wire adapter; raw codes/references stay outside application. The application retains catch-up activity, syncing conversations and stale-rejection relevance; the adapter must not duplicate that state.

- [x] Add direct application tests asserting retryable rejection keeps the head/ID, terminal send rejection releases the next send, terminal conversation rejection releases other catch-up, and retryable catch-up schedules one restart. Preserve adapter tests for null/absent fields and wire-code mappings.
- [x] Run `pnpm exec vitest run tests/unit/chat/chat-application.test.ts tests/unit/chat/chat-engine.test.ts`; confirm new event tests fail.
- [x] Translate wire errors in `engine.ts`; remove raw-code branching/reference inference from application, preserving diagnostic logs at the adapter.
- [x] Rerun that command, `pnpm lint`, `pnpm typecheck`; require exit 0. Commit `refactor: normalize chat failures at protocol boundary`.

## Task 2: Own persistence outcomes and messaging state in application

**Files:** Create `src/chat/application/persistence.ts`; modify application engine/ports, `src/chat/dal-store.ts`, `runtime.ts`, `scripts/web/session.ts`, `src/shared/ipc/dal.ts`; update `chat-application.test.ts`, `chat-dal-store.test.ts`, `chat-runtime.test.ts`, `tests/stress/chat-dal.stress.ts`.

**Interfaces:** Define detached `PersistenceSnapshot`, `AppendBatch`, `AppendResult`, `SaveResult = { ok: true } | { ok: false }`. `ChatPersistence` owns `load(): Promise<PersistenceSnapshot>`, `append(batch: AppendBatch): Promise<AppendResult>`, `save(snapshot: PersistenceSnapshot): Promise<SaveResult>`, `flush(): Promise<void>`. Batch/result identities include batch ID, generation and observed conversation revision; results include committed cursor derived from the exact successful DAL append request. Batch IDs, generations and revisions remain process-local; do not change DAL payloads/replies. Track durable commit watermark separately from observed revision. Persisted shapes remain unchanged through explicit DAL mapping. Engine read models are copies, not mutable collections. Capture engine state, request mapping and ID high-water mark at one serialized submission boundary; preserve the runtime submission path until Task 3 transfers ownership. `flush()` drains prior writes and applies outcomes; settling does not imply that failed writes committed.

- [x] Add tests asserting supplied snapshot mutation cannot change engine state; failed append recovers from committed cursor even after a newer live frame advanced memory; only newer proven durable commits obsolete old failures; failed save stays ineligible after reconnect/another pump; changed notification follows successful durable work. Add ACK-append/outbox-save failure and restart cases proving accepted messages recover through SYNC with their original identity and no newly minted send. Include timeout followed by late commit, same-ID resend, failed shutdown writes and old-session flush completion; no stale changed event or false durability claim is allowed.
- [x] Run `pnpm exec vitest run tests/unit/chat/chat-application.test.ts tests/unit/chat/chat-dal-store.test.ts tests/unit/chat/chat-runtime.test.ts`; confirm new ownership/failure tests red.
- [x] Replace shared DAL maps with detached requests/results. Move cursor recovery into application, preserve transactional append+cursor, proven holes, bounded batches and ordered flushes. Capture versions before writes; do not block inbound frames on DB latency. Update browser memory adapter for immediate success.
- [x] Run those tests, `pnpm exec vitest run tests/unit/chat/chat-storage-contracts.test.ts tests/unit/db`, `pnpm stress`, lint and typecheck. Commit `refactor: own persistence recovery in chat application`.

## Task 3: Extract durable submission and request identity

**Files:** Create `src/chat/application/message-submission.ts`; move `src/chat/client-id.ts` to `application/client-id.ts` and update direct imports; modify runtime/engine/persistence contracts; create `tests/unit/chat/chat-submission.test.ts`; update `chat-client-id.test.ts`, `chat-runtime.test.ts`.

**Interfaces:** `createMessageSubmission(deps: SubmissionDeps): MessageSubmission`; `submit(input: { requestKey: string; convId: number; body: string; attachment?: OutboxAttachment }): Promise<{ clientMsgId: string }>`; `observeServerTs(ts: number): void`. Dependencies own clock, bounded request mapping and queue port; Task 2 snapshots persist mapping, high-water ID and outbox together. Task 4 later replaces the attachment path value with an opaque source.

- [x] Add tests for duplicate requests pending/sent/after restart, existing desktop semantics, high-water IDs after server-time observation, same-ID retry after save failure, duplicate request after failed/uncertain save that must confirm persistence before success, and eviction at existing `RECENT_REQUESTS` limit.
- [x] Run `pnpm exec vitest run tests/unit/chat/chat-submission.test.ts tests/unit/chat/chat-client-id.test.ts tests/unit/chat/chat-runtime.test.ts`; expect new factory tests red.
- [x] Extract mint/deduplication from runtime. Require explicit persistence success before submission success/transmission; adapters map failure to existing replies. Remove old clock path and update tests/imports.
- [x] Rerun those tests, lint and typecheck. Commit `refactor: extract durable message submission use case`.

## Task 4: Separate attachment policy from file/HTTP mechanics

**Files:** Create `src/chat/application/attachments.ts`, `attachment-ports.ts`; modify `upload-manager.ts`, `media/uploader.ts`, runtime, submission, shared domain and DAL mapping; create `tests/unit/chat/chat-attachment-application.test.ts`; update `upload-manager.test.ts`, `chat-attachments.test.ts`, media tests.

**Interfaces:** `createAttachmentCoordinator(deps: AttachmentDeps): AttachmentCoordinator`, with `kick(mediaAvailable: boolean): void`, `retry(clientMsgId: string): boolean`, `stop(): void`. Ports provide inspect/hash/upload/scheduler/progress, with source tokens and abort signals. Engine exposes copied uploading entries and `recordAttachmentHash(clientMsgId: string, sha256: string): void` alongside uploaded/failed operations. DAL maps application `source` to existing persisted `path`; URL construction and chunk I/O stay outside. Split persisted/IPC attachment DTOs from domain values in `src/shared/ipc/dal.ts` and `src/shared/chat-domain.ts`. Worker adapters register source tokens from existing path-bearing IPC requests and restored DAL entries, resolve them on save, and release them after pending work drains. Main and worker use separate session-scoped registries; tokens never replace paths on existing IPC channels.

- [ ] Add fake-port tests for missing/modified file, hash recorded through application, 8 retries after the initial attempt, offline resume, no-media refusal, attachment-before-text ordering and stale completion after stop/session replacement. Add restart tests for persisted-path token restoration without a picker, same-size modified files, missing files and token invalidation; the first hash is a durable restart comparison only after successful persistence.
- [ ] Run `pnpm exec vitest run tests/unit/chat/chat-attachment-application.test.ts tests/unit/chat/upload-manager.test.ts tests/unit/chat/chat-attachments.test.ts`; confirm new coordinator tests red.
- [ ] Extract retry/hash/cancellation policy and eliminate adapter mutation of entries. Keep disk, HTTP chunks/validation, actual media URLs and logging in adapters; preserve persisted compatibility and metadata.
- [ ] Run those tests plus `pnpm exec vitest run tests/unit/chat/media.test.ts tests/unit/chat/media-client.test.ts`, lint/typecheck. Commit `refactor: separate attachment policy from upload adapters`.

## Task 5: Compose worker runtime around session use cases

**Files:** Create `src/chat/application/session.ts`, `session-ports.ts`; modify runtime and port operations/server/protocol; create `tests/unit/chat/chat-session-application.test.ts`; update runtime/recovery tests.

**Interfaces:** `createChatSession(deps: SessionDeps): ChatSession`, `execute(command: SessionCommand): Promise<SessionReply>`, `stop(): Promise<void>`. Define plain send/attach/read/discard/retry command/reply unions matching existing semantics. Inject Task 3 submission, Task 4 attachments and owned lifecycle ports; no concrete `ChatClient`, `ChatStore`, transport schemas or IPC errors in application.

- [x] Test serialized start/stop/request order, immediate DAL-loss rejection, existing `STORE_RETRY_MS` exhaustion, replacement generation invalidation and stopped acknowledgement only after writes drain and outcomes apply. Failed writes are reported through existing error/logging paths without hanging shutdown or claiming durability; a flush from a replaced session cannot emit changed events into the new session.
- [x] Run `pnpm exec vitest run tests/unit/chat/chat-session-application.test.ts tests/unit/chat/chat-runtime.test.ts tests/unit/chat/chat-client-recovery.test.ts`; confirm new session tests red.
- [x] Extract session availability/dispatch/replacement policy. Keep message validation, port binding, dependency construction and reply/error translation in runtime/adapters. Remove duplicate business branches.
- [x] Rerun those tests, lint/typecheck. Commit `refactor: isolate worker session application policies`.

## Task 6: Extract desktop session and settings policies

**Files:** Create `src/main/application/chat-session.ts`, `chat-session-ports.ts`, `attachment-actions.ts`, `attachment-action-ports.ts`, `settings.ts`, `settings-ports.ts`, `src/shared/chat-session-domain.ts`, `settings-domain.ts`; modify `main/ipc/handlers/chat.ts`, `main/settings/settings-service.ts`, `main/compose/chat.ts`, `main/compose/settings.ts`, shared chat/settings schemas; create `tests/unit/chat/desktop-session-application.test.ts`, `desktop-attachment-application.test.ts`, `settings-application.test.ts`; update existing draft lifecycle/settings tests.

**Adjusted scope (2026-11-04, after the legacy cleanup, base `2575a67`):** migration, `legacyDraftStatus`, `legacyDraftSuppressed` and `suppressLegacyDraftImport` no longer exist, so their policies and tests are dropped. `configure` returns the status through the handler instead of `void`; `reset` raises `ChatSessionError`; there is no `dispose` (composition still disposes the hosts). Attachment actions are generic over a per-request context so the adapter keeps `correlationId` and the request logger. The application modules import only plain shared values; the lint boundary for `src/main/application` is Task 9.

**Interfaces:** `createDesktopChatSession(deps: DesktopSessionDeps)` owns `configure(input: ChatConfiguration | null): Promise<void>`, `resume(): Promise<void>`, `reset(): Promise<void>`, `status(): DesktopChatStatus`, `legacyDraftStatus(): { identity: string | null; allowed: boolean }`, `dispose(): Promise<void>`. Ports describe keys, DB/worker lifecycle, settings and migration without concrete hosts. `createDesktopAttachmentActions(deps: DesktopAttachmentDeps)` owns `attach(input: { convId: number; caption?: string; requestKey: string }): Promise<{ clientMsgId: string | null; queued: boolean }>` and `saveAttachment(mediaId: string): Promise<{ saved: boolean }>`. Its ports select normalized source/destination tokens, inspect files, submit and export; export results distinguish not-found/download/copy failures. `createSettingsApplication(deps: SettingsDeps)` implements current settings operations with plain values/results; the existing factory composes files, schemas and theme effects. Handlers map failures to current channel errors.

- [x] Add tests for unavailable/lost keys, newer/failed DB, sign-out/reset during migration, legacy-draft eligibility, resume/restart and exact blocked-state precedence copied from existing behavior. Attachment-actions tests cover unconfigured admission, busy dialog, cancellation, empty/non-file/oversize rejection and distinct not-found/download/copy failures; existing adapter tests prove the cache lease spans copying.
- [x] Add settings tests: ordinary failed save retains in-memory revision/event; failed suppression save changes nothing; read-only mode and concurrent updates retain current semantics.
- [ ] Run `pnpm exec vitest run tests/unit/chat/desktop-session-application.test.ts tests/unit/chat/desktop-attachment-application.test.ts tests/unit/chat/settings-application.test.ts tests/unit/chat/chat-draft-settings.test.ts tests/unit/chat/chat-draft-lifecycle.test.ts`; confirm new use cases red. (Linux/Node 22: the new tests and the affected suites pass; the red-first run was not recorded because the modules were written before the tests, so mutation checks stand in for it.)
- [x] Extract policies/plain values. Keep native paths, Buffer filename checks, dialogs, key storage, migration I/O, Zod and IPC error mapping outside application. Audit reset/archive/legacy migration adapter interactions explicitly.
- [x] Rerun those tests, lint/typecheck and DB/migration integration using the existing runner after production builds. Commit `refactor: isolate desktop session and settings policies`. (Mac/Node 24 follow-up: full suite 764 tests, lint/typecheck and 23 production-output integration tests pass, including supported SQLite profile/relaunch compatibility. Legacy migration.spec.ts was removed by the legacy cleanup.)

## Task 7: Isolate browser policies from the HTTP bridge

**Files:** Create `src/chat/application/web-session.ts`, `web-session-ports.ts`, `src/shared/chat-view.ts`; modify `scripts/web/session.ts`, actions/server, `src/shared/web-chat.ts`; create `tests/unit/scripts/web-session-application.test.ts`; update script session/server tests.

**Interfaces:** `createWebSessionApplication(deps: WebSessionDeps): WebSessionApplication`; `snapshot(convId?: number): WebSnapshot`, `send({ convId, body, requestKey }): Promise<string>`, `retry(id: string): boolean`, `stop(): void`. Inject engine, clock, memory storage and stop callback. Plain snapshots conform to boundary schemas. Do not force desktop durable submission semantics onto browser sessions.

- [x] Test same-key/same-payload reuse, conflicting payload rejection, unknown conversation, stopped sessions, 200 outbox entries including failed entries/1000 request-key limits, 2000-message retention and existing 200-conversation/300-message snapshot behavior.
- [x] Run `pnpm exec vitest run tests/unit/scripts`; confirm new factory tests red. (Red first: the new test file failed on the missing `web-session` module; then 15/15 green.)
- [x] Extract policy/snapshot mapping; leave cookies, validation, loopback mapping, device generation and sockets in adapters. Verify bridge restart clears temporary state.
- [x] Rerun script tests with loopback permission, lint/typecheck and `pnpm web:build`. Commit `refactor: isolate browser session application policies`. (Linux/Node 22: scripts 36/36, full suite 674 tests in 56 files, lint, typecheck and `web:build` exit 0; loopback worked without escalation.)

**Adjusted scope (2026-11-05):** `WebSessionDeps` also takes `user`, `server` and a `connection()` getter, and the application exposes `recordMessage` for the adapter to wire into the engine's `persistMessage`. Failures are `WebSessionError` with a code and the same messages as before. Zod parsing of `send` input stays in the adapter and now runs before the stopped check, so an invalid payload on a closed session reports the validation error; the HTTP server already validated first. The chat-application lint allowlist now also admits `shared/chat-view`. `shared/web-chat.ts` schemas are checked against the plain types at compile time.

## Task 8: Inject renderer access and extract asynchronous data policy

**Files:** Create `src/renderer/features/chat/application/chat-access.ts`, `conversation.ts`, `drafts.ts`, `browser-chat.ts`, `src/renderer/lib/desktop-chat-access.ts`, `src/renderer/web/chat-access.ts`; modify existing chat components/hooks/cache/search consumers, `src/renderer/app/App.tsx`, `src/renderer/web/main.tsx`, `WebChat.tsx`, `api.ts`; create `tests/web/chat-conversation-application.test.ts`, `chat-draft-application.test.ts`, `browser-chat-application.test.ts`; update web/component tests and renderer README.

**Interfaces:** `ChatAccess = DesktopChatAccess | BrowserChatAccess`, discriminated by `kind: 'desktop' | 'browser'`. Desktop owns history/status/submission/draft/cache/search/read/attachment ports; browser owns snapshot and configure/signOut/send/retry action ports. `createConversationCoordinator(deps: ConversationDeps)` provides `load(): Promise<void>`, `loadOlder(): Promise<void>`, `setVisible(visible: boolean): void`, `dispose(): void`. `createDraftCoordinator(deps: DraftDeps)` provides `load(): Promise<void>`, `edit(text: string): void`, `dispose(): Promise<void>`. `createBrowserChatCoordinator(deps: BrowserChatDeps)` provides `poll(): Promise<void>`, `act(action: BrowserAction): Promise<void>`, `selectConversation(convId: number): void`, `dispose(): void`; it owns poll/action epochs, retained send request keys and selection fallback. Types are plain values. Inject scheduling, access and publication; no React/DOM/desktop global/IndexedDB in application.

- [x] Add tests for stale history/cache/search completions across identity changes, cache failures, 50 ms coalescing, visible-only reads, load-older races, 300 ms draft debounce, typing-before-load, StrictMode cleanup, disposal and unmount flush. Browser tests assert old poll cannot replace a newer action result, uncertain sends retain requestKey, selection falls back when absent, sign-out invalidates pending work, and no desktop-only operation is called.
- [ ] Run `pnpm exec vitest run tests/web tests/component`; confirm new coordinator tests red. (Not recorded: the coordinators were written before their tests. Five deliberate mutations then each failed a test: visible-only reload, load-older after dispose, draft overwrite, stale poll and send-key reuse. That is not the same as a red run, so this box stays unticked.)
- [x] Extract policy and inject adapters at renderer entry points. Keep DOM effects, scroll refs, view formatting and worker implementation in existing folders. Preserve browser polling and capability differences. Update test mocks and worker URLs with any changed import.
- [x] Run `pnpm test`, lint/typecheck, `pnpm web:build`, `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`; require exit 0. Commit `refactor: inject renderer access and data coordinators`. (Linux/Node 22: 59 files, 707 tests, run serially; lint, typecheck and both builds exit 0. In a parallel full run `upload-manager.test.ts` fails intermittently under load, also on the unchanged base, and passes alone.)

**Adjusted scope (2026-11-05):** `DesktopChatAccess` owns history, read marking and the cache opener; the renderer-level `DesktopRendererAccess` adds the preload `chat` API object and the search factory, so status, submission and attachment calls go through `access.chat` rather than five more plain port types. Drafts use the cache port instead of a separate draft port. The browser coordinator's `act` resolves a boolean so the view can clear its draft, and the polling timer loop stays in the view. Pure history rules (`mergeLatest`, `prependOlder`, `oldestSeq`, `trimOldest`, `PAGE`, `MAX_RENDERED`, `ViewMessage`) moved into `application/history-model.ts`, and the tests import them from there. ESLint restricts the new folder to its own modules plus `shared/chat-domain` and `shared/chat-view`. Component tests pass one stable access object, because a new object per render would re-wire the effects.

## Task 9: Enforce and document the full architecture

**Files:** Modify `eslint.config.mjs`, `docs/architecture.md`, message-flow, CodeGraph guide, README and renderer README; create `tests/unit/extraction/architecture-boundaries.test.ts`.

**Interfaces:** Import allowlists cover every application folder and plain shared module. Boundary tests use the installed ESLint API with representative source fixtures at real module paths. Apply syntax restrictions for dynamic imports if the import rule does not cover them.

- [x] Add failing forbidden-import fixtures for frameworks/Node/adapters, cross-process application imports, path escapes, and forbidden dependencies through type-only imports, dynamic imports and re-exports; allowed same-process/domain fixtures, including valid type-only imports, must have no boundary errors. Include schema-to-plain-value imports as allowed and the reverse as forbidden.
- [x] Run `pnpm exec vitest run tests/unit/extraction/architecture-boundaries.test.ts`; confirm missing enforcement red. (Red first: 17 of 55 failed: dynamic imports, `import()` types, `main/application` and plain shared modules had no rule.)
- [x] Implement allowlists while preserving process rules. Document each ownership-table row, including browser renderer policy, concrete composition roots and existing compliant adapters. Inventory DB runtime/storage, preload/ports, media cache/protocol, migration I/O, security/windows and worker supervision; identify implemented/invoked application ports or explain why the capability needs no separate policy module. Remove stale direct dependencies and whole-project completion claims.
- [x] Rerun boundary tests, lint/typecheck. Commit `chore: enforce frontend clean architecture boundaries`. (55/55 boundary tests; lint and typecheck exit 0.)

**Adjusted scope (2026-11-05):** the three application folders and the four plain shared modules are generated from one helper in `eslint.config.mjs`, with `no-restricted-syntax` selectors for `ImportExpression`, `TSImportType`, `TSImportEqualsDeclaration` and `require`. The renderer application allowlist names only `chat-view` and the main one only the session and settings domains. `chat-domain.ts` stays import-free. The whole-project completion claims in `docs/architecture.md` were replaced by the ownership table and inventory.

## Task 10: Verify runtime compatibility and review the branch

**Files:** Update `docs/verification-clean-architecture.md` and completed checkboxes using fresh evidence; review fixes belong to their owning modules/tests.

- [x] Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:transport`, `pnpm stress`; require exit 0 and record counts. Escalate loopback EPERM and rerun. (Linux/Node 22: lint and typecheck exit 0; 764 tests in 60 files, serial; transport 33; stress 61.)
- [x] Run `pnpm web:build`, `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`, `pnpm package`; avoid overlapping output/packaging jobs. (Mac/Node 24: both builds and macOS arm64 package pass.)
- [x] Run the existing chat, chat-patterns, web-chat, db and chat-layout Playwright specs after production builds. (Mac/Node 24: 23 passed. Legacy migration.spec.ts no longer exists; supported SQLite profile/relaunch compatibility is covered by db.spec.ts.)
- [ ] Smoke-launch the packaged macOS artifact with a disposable profile; verify sign-in, messaging, attachment, quit/relaunch and history. (Startup passed with packaged:true and interactive window logs; full native UI smoke is still incomplete because computer-use access was not approved. Artifact: out/Chat Learning-darwin-arm64/Chat Learning.app. Production-output integration launches are separate evidence.)
- [x] Run `DESKFLOW_WEB_E2E_SERVER=localhost:7001 pnpm exec playwright test tests/e2e/web-chat.spec.ts`; verify refresh/full desktop restart against the external backend. (Mac/Node 24: 1 passed; artifacts under .run/stack-verification/real-backend-results.)
- [x] Refresh CodeGraph following `docs/codegraph.md`; run `git diff --check`; obtain independent whole-branch review against every acceptance criterion. Resolve material findings and rerun affected checks. (CodeGraph setup/sync/status passes on Mac: 276 files, 3,948 nodes, 11,874 edges. `git diff --check` passes after the documentation update. The independent review covered Tasks 7–9 only; its one Important finding is fixed and rerun. Follow-up independent review of Tasks 1–6 found two Important recovery defects; both were fixed test-first, including reconnect and stale-database races, then approved on rereview. Historical red-first gaps remain recorded separately.)
- [x] Record actual results and task status, commit `docs: record whole-frontend architecture verification`. Update PR title/body to the final implemented scope and actual evidence when authorized; never publish future plan checks as passed.

## Handoff

Tasks 6–9 are implemented and committed, one branch per task, and Task 10's record is in `docs/verification-clean-architecture.md`. The final Mac follow-up passed lint/typecheck, 773 tests, transport 33, stress 61, both builds, packaging, 23 Electron/browser/DB/layout integration tests, the real-backend run, packaged startup, and CodeGraph refresh. Independent review of Tasks 1–6 is complete; its two Important recovery findings were fixed and approved on rereview. Full native packaged UI smoke remains open. Historical missing red-first runs remain unticked. Published frontend stack: PRs #1, #3, #4, #6, #8, #11–18; merge bottom to top.
