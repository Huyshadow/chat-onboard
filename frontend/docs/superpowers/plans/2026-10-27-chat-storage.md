# Chat Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove normal desktop IndexedDB message storage while preserving drafts and moving search to encrypted SQLite history.

**Architecture:** Extend the existing SQLite worker and window DAL port; the renderer uses validated preload methods for drafts and search. A narrow transitional IndexedDB reader imports legacy drafts. Browser uploads remain a separate follow-up.

**Tech Stack:** Node 24, pnpm 10.33, Electron, TypeScript, React, node:sqlite, Zod, Vitest, Playwright, fake-indexeddb for migration tests.

**Spec:** [Approved design](../specs/2026-10-27-chat-storage-design.md).

Status: Approved by the user on 2026-10-27; execution in progress with subagent-driven implementation and TDD.

## Global Constraints

- Use Node 24 and pnpm 10.33.
- Keep existing unrelated working-tree changes intact.
- No backend protocol or message ACK semantics change.
- Do not introduce a generic storage adapter or make browser code depend on the desktop DAL.
- Text preserves whitespace and is bounded by `MAX_CHAT_BODY` (4,000 characters).
- Query length is bounded by `MAX_QUERY_CHARS` (200).
- Never reuse the `deskflow-chat` database for future uploads.
- Search accepted SQLite messages only; return at most 50 hits.
- No plaintext draft, FTS, folded-body column, or persistent renderer search index.
- Keep the 300 ms draft-save debounce and the 150 ms search debounce.
- UI copy: “Search local messages…” and “No local message matches.”
- Product code and implementation tests start after the spec and plan review gates.

## Review Focus

1. A pending save or legacy import must never enter a replacement account's DB (Tasks 3–5).
2. Sign-out must work with an inaccessible DB, while failed settings persistence must never be reported as successful sign-out (Task 3).
3. A cleared draft must not reappear after failed IDB cleanup or a fresh device ID (Tasks 1, 3, 4).
4. No-match searches over large histories must yield and stop touching a DB after close (Task 2).
5. Startup typing, StrictMode and delayed draft loads must not overwrite the user's latest input (Task 5).

## Execution rules

Read `README.md`, `docs/message-flow.md`, `AGENTS.md`, the spec and this plan first. Read project TDD and verification skills. At execution time read Superpowers subagent-driven-development and its referenced implementer/reviewer instructions.

Create one fresh implementer per task, then fresh spec and code reviewers; return fixes to that implementer. Execute tasks sequentially because they share contracts/schema files. Do not run two implementers against those files at once. A reviewer sees the task, spec, diff and actual verification output.

For every behavior: add its test, run it and record the expected missing-behavior failure, implement the smallest change, rerun, then refactor. A missing import/compiler error alone is not sufficient red evidence: once the interface exists, confirm an assertion fails for the intended behavior. Do not add file-move tests.

Before starting, capture `git status --short` and the existing diff. Several renderer files, README and package.json already have user changes. Stage only task changes; use patch staging for shared dirty files. Do not commit unrelated hunks. Each task's last step is a reviewable commit after its checks pass.

## File ownership and interfaces

Keep changes in the existing runtime layers. New files isolate behavior that otherwise makes `database.ts` or components harder to trace:

| File | Responsibility |
| --- | --- |
| `src/db/drafts.ts` | Encrypted draft reads/writes, migration tombstones and legacy import transaction |
| `src/db/message-search.ts` | Bounded, yielding search over encrypted message rows |
| `src/shared/ipc/channels/chat.ts` | Draft/search hit schemas and validated contracts |
| `src/renderer/features/chat/cache/legacy-drafts.ts` | Temporary read/import/cleanup of old IDB records |
| `src/renderer/features/chat/hooks/useLegacyDraftMigration.ts` | Active-identity migration state and retry UI state |
| `src/renderer/features/chat/hooks/useMessageSearch.ts` | Debounce, stale-result suppression and search error state |
| Existing `hooks/useDraft.ts` | Draft UI lifecycle and serialized saves |

Do not create barrel exports. Keep migration-specific types in `legacy-drafts.ts`, and shared IPC types in `channels/chat.ts`.

The following signatures are the contracts between tasks. Return objects from DB methods are plain data; preload wraps them in existing `ResultOf` envelopes.

```ts
// Task 1: ChatDatabase additions
loadDraft(convId: number): { text: string };
saveDraft(convId: number, text: string): { saved: true };
importDrafts(rows: readonly { convId: number; text: string }[]): { accepted: number[] };
legacyDraftState(): { complete: boolean };
finishLegacyDraftImport(): { complete: true };
clearDrafts(): void;

// Task 2: ChatDatabase addition
search(query: string, signal?: AbortSignal): Promise<{ hits: ChatSearchHit[] }>;

// Task 3: window.desktop.chat additions
loadDraft({ convId });                  // ResultOf<typeof chatLoadDraft>
saveDraft({ convId, text });            // ResultOf<typeof chatSaveDraft>
search({ query });                     // ResultOf<typeof chatSearch>
importLegacyDrafts({ rows });           // ResultOf<typeof chatImportLegacyDrafts>
finishLegacyDraftImport();             // ResultOf<typeof chatFinishLegacyDraftImport>
legacyDraftStatus();                   // ResultOf<typeof chatLegacyDraftStatus>
legacyDraftState();                    // ResultOf<typeof chatLegacyDraftState>
```

`ChatSearchHit` is `{ convId: number; seq: number; sender: string; body: string; ts: number }`. `chatImportLegacyDrafts` takes 1–50 rows per request and returns `{ accepted: number[] }`, including rows whose destination already wins; safe source deletion requires a durable existing value or tombstone. `legacyDraftStatus` is a main IPC call with no input and returns `{ identity: string | null; allowed: boolean }`, deriving both from main's active settings and persistent suppression state. `legacyDraftState` is a DAL call with no input and returns `{ complete: boolean }` for the currently open database. Do not accept an identity/path/key from the page.

## Task 1: Encrypted SQLite drafts and schema upgrade

**Files:**
- Modify `src/db/schema.ts`, `src/db/aad.ts`, `src/db/database.ts`.
- Create `src/db/drafts.ts`.
- Extend `tests/unit/db/db-database.test.ts`; create `tests/unit/db/db-drafts.test.ts`.

**Consumes:** Existing `DatabaseSync`, `seal/open`, `aad`, DB transaction pattern and per-user/device file lifecycle.

**Produces:** All Task 1 `ChatDatabase` additions listed above, schema version 2, and `aad.draft(convId: number): string`.

- [ ] Add a real temporary-file test using the setup pattern in `db-database.test.ts`. Include this core behavior:

```ts
it('keeps an encrypted draft after reopen without changing the outbox', () => {
  const db = open();
  const before = db.load();
  expect(db.saveDraft(1, '  draft-secret-42\n')).toEqual({ saved: true });
  expect(db.load()).toEqual(before);
  db.checkpoint();
  db.close();
  expect(readFileSync(file).includes('draft-secret-42')).toBe(false);
  const again = open();
  expect(again.loadDraft(1)).toEqual({ text: '  draft-secret-42\n' });
  expect(again.loadDraft(2)).toEqual({ text: '' });
  again.close();
});
```

`open`, `file` and cleanup use real temporary directories, random keys and `openChatDatabase`, as in the existing suite. Do not mock SQLite or encryption.

- [ ] Run `pnpm exec vitest run tests/unit/db/db-drafts.test.ts`; establish an assertion failure for persistence/encryption after adding method declarations, before implementing storage.
- [ ] Add independent failing cases: whitespace preservation; empty save followed by legacy import cannot resurrect text; existing SQLite draft wins; import rollback on invalid input; duplicate import idempotence; clear removes drafts; swapped ciphertext fails rather than returning another conversation's text; separate DB files isolate accounts. A corrupt draft raises a storage error, not a successful empty load.
- [ ] Implement the v2 migration, leaving v1 DDL unchanged. New tables/index are:

```sql
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE draft_tombstones (conv_id INTEGER PRIMARY KEY);
CREATE TABLE draft_migration (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL CHECK (complete IN (0, 1)));
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
```

Use encrypted draft text with AAD `JSON.stringify(['draft', convId])`. Tombstones contain IDs only. Before migration completes, saving empty text deletes the draft and inserts a tombstone in one transaction; saving nonempty text removes its tombstone. Imports insert only when neither a draft nor tombstone exists. `finishLegacyDraftImport` commits the completion flag and can remove tombstones; reject further imports once complete. `clearDrafts` clears drafts/tombstones and marks import complete. Migration completion is distinct from main's cross-device sign-out suppression.
- [ ] Add a real v1 fixture in the test (original DDL plus sealed message/outbox rows and canary), reopen with the new code and assert history, outbox, IDs/cursors and key checks survive. Verify fresh DBs, repeat opens, transaction rollback and newer-version rejection. Do not fake a v1 DB by merely changing the version of a v2 database.
- [ ] Run `pnpm exec vitest run tests/unit/db`, then `pnpm typecheck`. Review and commit only this task: `feat: persist encrypted chat drafts in SQLite`.

## Task 2: Search all local accepted history without blocking the worker

**Files:**
- Create `src/db/message-search.ts` and `tests/unit/db/db-search.test.ts`.
- Modify `src/db/database.ts`, `src/shared/ipc/channels/chat.ts` (hit schema only), and `src/shared/limits.ts` (search hit/page constants).

**Consumes:** Schema v2 timestamp index; encrypted messages and existing AAD; shared `foldTerm`.

**Produces:** `ChatSearchHit` schema/type, `MAX_CHAT_SEARCH_HITS = 50`, `CHAT_SEARCH_PAGE = 200`, and async `ChatDatabase.search`.

- [ ] Add a real DB fixture with 450 accepted messages inserted in legal `appendPage` batches. Put an accented match at seq 1 and another in a different conversation that no renderer has opened. Add a matching outbox entry. Core assertion:

```ts
expect((await db.search('tieng VIET')).hits.map(h => [h.convId, h.seq]))
  .toEqual([[2, 1], [1, 1]]);
expect((await db.search('   ')).hits).toEqual([]);
expect((await db.search('only-in-outbox')).hits).toEqual([]);
```

Use timestamps that explicitly make conversation 2 newer. Add a separate fixture with 60 equal-timestamp matches to assert a 50-hit cap and descending conversation/sequence tie order.
- [ ] Run `pnpm exec vitest run tests/unit/db/db-search.test.ts` and observe an assertion fail for incomplete history coverage before writing the scan.
- [ ] Implement query folding once, all-word substring matching on decrypted bodies, a newest-first SQL page and continuation tuple:

```sql
SELECT conv_id, seq, sender, server_msg_id, body_enc, ts
FROM messages
WHERE (ts, conv_id, seq) < (?, ?, ?)
ORDER BY ts DESC, conv_id DESC, seq DESC LIMIT 200;
```

The first page omits `WHERE`. Read every row needed to construct `aad.message`; validate hit values before returning. Advance using the final raw row, even if unreadable. Stop at 50 hits; otherwise yield via `setImmediate` between pages. Keep only hits and one page in memory. Aggregate unreadable-row metadata into bounded warnings without logging bodies or crypto exception text.
- [ ] Add tests that seed corrupt ciphertext and invalid metadata using raw SQL; good rows remain searchable with bounded warnings. Test a blank query does no scan, and an aborted signal stops subsequent pages.
- [ ] Add a no-match fixture of 2,000 rows. Start search, schedule `db.messages` with `setImmediate`, and assert it completes before search settles. Close while yielded and assert the search rejects without touching a subsequently opened DB. In `database.close`, abort lifetime search work before closing the handle; combine caller and lifetime signals.
- [ ] Run `pnpm exec vitest run tests/unit/db` and `pnpm typecheck`. Record the large-fixture run duration as diagnostic evidence, not a fixed timing assertion. Review and commit: `feat: search encrypted local chat history`.

## Task 3: Validated IPC, migration eligibility and safe sign-out

**Files:**
- Modify `src/shared/ipc/channel-names.ts`, `src/shared/ipc/channels/chat.ts`, `src/shared/ipc/channels/index.ts`, `src/shared/ipc/dal.ts`, `src/shared/desktop-api.ts`, `src/preload/preload.ts`.
- Modify `src/db/control-protocol.ts`, `src/db/runtime.ts`, `src/main/db/db-host.ts`, `src/main/ipc/handlers/chat.ts`, `src/main/compose/chat.ts`.
- Modify `src/shared/ipc/channels/settings.ts`, `src/main/settings/settings-service.ts`, `src/main/settings/migrations.ts`.
- Update `tests/helpers/fake-desktop.ts`; extend `tests/unit/db/db-runtime.test.ts`.
- Create `tests/unit/chat/chat-storage-contracts.test.ts`, `tests/unit/chat/chat-draft-lifecycle.test.ts`, `tests/unit/chat/chat-draft-settings.test.ts`, `tests/unit/chat/chat-draft-preload.test.ts`.

**Consumes:** Tasks 1–2 DB methods; existing port/result schemas and handlers' serialized `configureNow` lifecycle.

**Produces:** All preload signatures in the interface map, main-only `SettingsService.suppressLegacyDraftImport(identity: string): Promise<SettingsView>`, and `DbHost.clearDrafts(): Promise<{ cleared: boolean }>`.

- [ ] Add validation tests before contracts: reject oversized drafts/queries, nonpositive IDs, extra identity/path/key fields and >50 import rows. Preserve exact draft whitespace. Search/draft operations belong in `DAL_WINDOW_CHANNELS` and `PORT_ONLY_CHANNELS`; the status operation belongs in main handler channels. Add this runtime behavior using existing `make/open/attach/answered` helpers:

```ts
const rt = make();
open(rt);
const win = attach(rt, 'window');
win.request('save', 'chat:saveDraft', { convId: 1, text: 'unsent' });
await answered(win);
win.request('load', 'chat:loadDraft', { convId: 1 });
expect((await answered(win, 2))[1]!.result)
  .toMatchObject({ ok: true, data: { text: 'unsent' } });
```

- [ ] Run the new contract/lifecycle suites and `tests/unit/db/db-runtime.test.ts`; observe failing validation/routing assertions.
- [ ] Define explicit request/response schemas, no text/query log fields, and existing unavailable errors. Use 3-second draft timeouts, 5-second search/import timeouts. `chatLegacyDraftStatus` is main IPC, not a window DAL request; `chatLegacyDraftState` is a DAL request. DB runtime replaces its current messages fallback with explicit handling for every window channel. Pass the router's existing `ctx.signal` to search and combine it with the database lifetime signal.
- [ ] Add `allowLegacyDraftImport: boolean` to trusted DB open targets/control messages, derived in main from suppression settings; DB runtime rejects imports/completion when disabled. Cancel searches on DB/port closure. If 5 seconds expires, stop page work rather than leaving an unbounded scan running; stale UI answers remain ignored.
- [ ] Extend settings from v4 to v5 with a default-empty `legacyDraftSuppressed: string[]`, main-only mutation and an added migration from version 4. Keep the field out of `SettingsPatch`. Deduplicate exact identity keys. Persist suppression before any successful `configure(null)`; preserve unrelated settings. Treat read-only settings as unsuccessful persistence for this operation.

```ts
// Run inside the existing serialized configuration lifecycle.
await settings.suppressLegacyDraftImport(`${previous.user}@${previous.server}`);
// Then quiesce/clear the currently open DB before existing close/sign-out work.
const cleanup = await db.clearDrafts();
```

`settings-service.commit` currently updates memory before file.save and skips equal values. Test that a failed suppression write followed by retry cannot falsely succeed from an in-memory value. Give this main-only mutation a durable-write path that updates memory only after successful save; preserve existing settings.update semantics and serialize this write with other settings changes.
- [ ] Add main↔DB control messages `{ type: 'clearDrafts', requestId }` / `{ type: 'draftsCleared', requestId, cleared: boolean }`. DB closes window ports and disables new window writes for that open generation before clearing. Chat-worker persistence remains available until existing `stopChat`; the next trusted open resets quiescence. Host correlates responses, rejects stale generations and resolves `{ cleared: false }` on timeout/crash/unavailable. Do not expose this operation directly to renderer DAL.
- [ ] Add optional `storageWarning: 'draft_cleanup_incomplete'` to `ChatStatus`, set on successful sign-out when cleanup was impossible and cleared at the next successful configuration. Keep configure's existing ChatStatus response shape. Renderer warning is wired in Task 5. Test that locked/key-lost/newer DBs still permit sign-out, that settings failure returns `E_NOT_SAVED` before stopping a usable session, and that stale clear acknowledgements cannot apply to another target.
- [ ] In preload, invalidate pending draft/import calls on configuration transitions and DAL detach; never replay an old mutation on a new account's port. Capture a local session generation before any wait/queue and fail mismatched calls with the existing unavailable result. Test the exact race: queue save while no port exists → switch account → attach new port → new DB receives no old mutation. Preserve ordinary same-session DB recovery.
- [ ] Run `pnpm exec vitest run tests/unit/chat/chat-storage-contracts.test.ts tests/unit/chat/chat-draft-lifecycle.test.ts tests/unit/chat/chat-draft-settings.test.ts tests/unit/chat/chat-draft-preload.test.ts tests/unit/db/db-runtime.test.ts`, plus `pnpm typecheck`. Review and commit: `feat: expose SQLite drafts and search through validated chat APIs`.

## Task 4: Import legacy drafts without retaining a message cache

**Files:**
- Create `src/renderer/features/chat/cache/legacy-drafts.ts`, `src/renderer/features/chat/hooks/useLegacyDraftMigration.ts`, and `tests/web/legacy-drafts.test.ts`.
- Extend `tests/component/chat-panel.test.tsx` for warning/retry integration in Task 5; keep existing cache code until Task 5 switches consumers.

**Consumes:** Task 3 main eligibility and DAL import/completion methods.

**Produces:**

```ts
type LegacyDraftMigrationResult = { state: 'complete' | 'retryable'; message?: string };
// Callbacks capture one active session; abort prevents later cleanup/import calls.
migrateLegacyDrafts(opts: {
  identity: string;
  signal: AbortSignal;
  importRows(rows: { convId: number; text: string }[]): Promise<{ accepted: number[] }>;
  finish(): Promise<void>;
  indexedDB: IDBFactory;
  IDBKeyRange: typeof IDBKeyRange;
}): Promise<LegacyDraftMigrationResult>;
useLegacyDraftMigration(identity: string): {
  settled: boolean;
  warning: string | null;
  retry(): void;
};
```

The hook checks `legacyDraftStatus` first and verifies its identity matches the mounted identity. Suppression skips imports and permits best-effort cleanup only for that identity. A DB-complete migration skips imports but still retries leftover IDB cleanup; derive this from `ChatDatabase.legacyDraftState` in the DAL completion/status data as described below.

- [ ] Read Task 3's `legacyDraftState()` result before opening IDB. Keep DB migration completion separate from main's sign-out suppression. Never mark completion when IDB inspection fails or malformed source rows remain.
- [ ] Build fake-indexeddb v1/v2 fixtures with the actual old store key paths and two identities. Use the real new temporary SQLite DB as the import callback destination where the Vitest Node project permits it. Core test:

```ts
db.saveDraft(1, 'newer text');
const result = await migrateLegacyDrafts({
  identity: 'bob@localhost:7001', signal: new AbortController().signal,
  indexedDB: factory, IDBKeyRange,
  importRows: async rows => db.importDrafts(rows),
  finish: async () => { db.finishLegacyDraftImport(); },
});
expect(result.state).toBe('complete');
expect(db.loadDraft(1)).toEqual({ text: 'newer text' });
// Inspect the original IDB: acknowledged Bob rows are removed; Alice is untouched.
```

Seed Bob and Alice rows explicitly before invoking; assert source rows by real IDB reads rather than callback call counts.
- [ ] Run `pnpm exec vitest run tests/web/legacy-drafts.test.ts`; confirm assertion failures for import/cleanup semantics before implementing.
- [ ] Implement opening old `deskflow-chat` without upgrading it or running folded-message migrations. If absent, abort any accidental creation from `onupgradeneeded`, classify as absent and complete safely. Bound open attempts and close a late successful connection after blocked/timeout/abort. Handle `versionchange` by closing. Cursor-read active identity rows, validate text/convId, import batches of ≤50 outside the IDB transaction, and delete only acknowledged source keys afterward in a new transaction. Never hold an IDB transaction across an awaited DAL call.
- [ ] Invalid/oversized rows remain in IDB and produce a retryable migration warning; valid rows still import. Import failure retains source rows. Cleanup failure remains retryable; when a destination is already complete, retry source cleanup without sending disallowed imports. Remove active-identity cached messages only after all valid drafts have durable acknowledgement and malformed rows are resolved; never erase other identities or recreate a message writer.
- [ ] Add tests for missing database, blocked/late open, abort between import and cleanup, malformed/oversized rows, unavailable IDB, failed commit, duplicate/import-after-crash, existing tombstone and cleanup retry after completion. Run two concurrent importers to simulate StrictMode/multiple windows; duplicate work cannot overwrite later edits. Verify sign-out suppression survives DB recreation in the Task 3 lifecycle suite.
- [ ] Run `pnpm exec vitest run tests/web/legacy-drafts.test.ts tests/unit/db/db-drafts.test.ts` and `pnpm typecheck`. Review and commit: `feat: migrate legacy IndexedDB drafts safely`.

## Task 5: Switch the renderer and remove the message cache

**Files:**
- Modify `src/renderer/features/chat/components/ChatPanel.tsx`, `ChatBody.tsx`, `ConversationView.tsx`, `Composer.tsx`.
- Modify `src/renderer/features/chat/hooks/useConversationMessages.ts`, `useDraft.ts`; create `hooks/useMessageSearch.ts`.
- Modify `src/renderer/features/chat/utils/model.ts`, `utils/ui-copy.ts`.
- Remove `cache/cache-db.ts`, `cache/cache-schema.ts`, `hooks/useChatCache.ts`, `search/search-client.ts`, `search/search-core.ts`, `search/search.worker.ts` once no production consumers remain.
- Update `tests/component/chat-fixtures.ts`, `chat-panel.test.tsx`, `chat-history.test.tsx`, `chat-visibility.test.tsx`, `tests/web/chat-model.test.ts`, `chat-untrusted.test.ts`, `chat-cache.test.ts`, `chat-cache-failures.test.ts` to retain applicable behavior and move migration cases to Task 4.
- Update `README.md`, `docs/message-flow.md`, `src/renderer/README.md`, `AGENTS.md` and other tracked cache/worker references that become inaccurate. Keep `fake-indexeddb` for migration tests.

**Consumes:** Task 3 preload methods and Task 4 migration hook.

**Produces:** Renderer history/drafts/search work through SQLite with only transitional legacy IDB access.

- [ ] Before switching the renderer, write Task 6's full-history search and draft-reload E2E cases, package the existing implementation and record a failing search assertion for a message outside the old cache. This is Task 6's red phase; keep the cases for the final packaged green run. Do not accept a missing-method exception as the search failure evidence.
- [ ] In component fixtures, default the new draft/status/import methods to successful empty results. Replace FakeCache fixtures with the desktop API methods. Add a failing behavior test before switching production code:

```tsx
signedIn();
api.chat.loadDraft.mockResolvedValue(ok({ text: 'half typed' }));
render(<StrictMode><ChatPanel /></StrictMode>);
await openConversation(1);
await waitFor(() => expect(composer().value).toBe('half typed'));
fireEvent.change(composer(), { target: { value: 'half typed more' } });
await waitFor(() => expect(api.chat.saveDraft)
  .toHaveBeenCalledWith({ convId: 1, text: 'half typed more' }));
```

Migration defaults should be suppressed/complete in ordinary component fixtures so these tests isolate drafts, not IDB.
- [ ] Run `pnpm exec vitest run tests/component/chat-panel.test.tsx`; confirm the draft is not restored through the API yet.
- [ ] Remove `cache` props and cached painting/writes. `useConversationMessages` retains its authoritative load, merging, pagination, read marking and visibility behavior. Remove `fromCache` and now-unused types/imports. Use shared `ChatSearchHit` directly.
- [ ] Implement `useDraft` with immediate React text updates, a revision counter for typing, a per-conversation promise chain for saves, and generation checks before starting each queued call. Migration settles before load; a failed/blocked attempt unlocks new SQLite drafts with a warning. Late loads must not apply after typing or cleanup. Flush only dirty initialized/typed drafts on unmount; StrictMode's discarded effect must not save emptiness. Preserve text on load/save errors and expose a retryable draft error near Composer.

```ts
// Essential ordering, within the hook's effect-owned session.
const revisionAtLoad = revision.current;
const reply = await desktop.chat.loadDraft({ convId });
if (alive && reply.ok && revision.current === revisionAtLoad) setDraft(reply.data.text);
```

On successful message queueing, enqueue a durable empty draft after previous saves. Keep the existing request key and text on failed sends; preserve attachment-caption behavior. A clear failure displays a save error even though the submitted message was queued. Do not promise a zero-loss crash flush before the 300 ms debounce commits.
- [ ] Implement `useMessageSearch` with 150 ms debounce, query/identity generation, and loading/error/hits state. Empty query shows conversations. Changing query clears stale hits immediately; errors are separate alerts, not empty results. Successful search hit selection still opens its conversation. Display migration retry and optional sign-out cleanup warning accessibly.
- [ ] Add explicit deferred-promise tests: typing before load, save failure, first save delayed while later clear queued, conversation change/unmount flush, StrictMode replay, account switch while save queued, two queries answered backward, search failure, and unavailable IndexedDB. Preserve attachment media URLs, pending→sent dedupe, older-page scroll/read behavior and hidden-tab coalescing tests.
- [ ] Remove obsolete cache-only assertions/tests after their applicable behaviors have moved. Search the complete repo with `rg -n 'cache-db|cache-schema|useChatCache|fromCache|search\.worker|Search cached|No cached' src tests docs README.md AGENTS.md`; only historical migration/spec references should remain. Do not add runtime upload scaffolding.
- [ ] Run `pnpm exec vitest run tests/component tests/web` and `pnpm typecheck`. Review the overlapping user edits carefully and commit only task changes: `refactor: use SQLite for renderer drafts and search`.

## Task 6: Packaged verification and final review

**Files:** Extend `tests/e2e/db.spec.ts` and, where needed, `tests/e2e/helpers.ts`; update verification evidence in `docs/verification.md` without replacing existing records.

**Consumes:** Completed Tasks 1–5.

**Produces:** Packaged preload/DAL evidence, browser regression results and a final reviewed diff.

- [ ] Complete the green run of the packaged Electron cases written at the beginning of Task 5, using the existing `fakeServer`, `launchApp`, `signIn` and temporary profile helpers. The draft case includes:

```ts
await signIn(page, port);
await page.getByLabel('Message', { exact: true }).fill('unfinished desktop draft');
await expect.poll(async () => page.evaluate(async () =>
  (window as unknown as DesktopWindow).desktop.chat.loadDraft({ convId: 1 })
)).toMatchObject({ ok: true, data: { text: 'unfinished desktop draft' } });
await page.reload();
await page.getByRole('button', { name: /Conversation 1\b/ }).click();
await expect(page.getByLabel('Message', { exact: true })).toHaveValue('unfinished desktop draft');
```

Add the methods to the actual test `DesktopWindow` type. Use a controlled fixture containing >200 accepted history rows and matching text outside the renderer's newest page; search must find it. Also close/relaunch the same profile without sign-out, verify the draft survives, then sign out/in and verify it is cleared. Test legacy seed migration and failed cleanup suppression via an injected IDB failure at the renderer boundary, not an external backend mutation.
- [ ] Package once after source edits settle: `pnpm package`. Do not edit source while packaging. Run `pnpm exec playwright test tests/e2e/db.spec.ts` against the produced app; confirm draft reopen, search through preload, account switches and existing attachment checks. Use existing E2E configuration for Electron launch permissions; request escalation if sandbox prevents GUI/loopback access.
- [ ] Run independent final checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm web:build`, `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`. Record complete exit codes. If HTTP tests encounter EPERM, request escalation and rerun; never count blocked runs as passing.
- [ ] Run `pnpm test:transport` for existing byte-transfer/loopback behavior. Run the existing browser/desktop fixture E2E. If the separate local backend is available, use the documented `DESKFLOW_WEB_E2E_SERVER=localhost:7001 pnpm e2e` flow and record that it sends messages. Otherwise state that real-backend verification is outstanding; fixture results do not prove it.
- [ ] Have a fresh reviewer inspect the final task diff against every acceptance criterion, especially encrypted drafts, IPC role validation, queued cross-account mutations, settings persistence retry and legacy import cleanup. Fix findings and rerun affected tests; do not repeat unrelated passing checks without a reason.
- [ ] Run `git diff --check`, inspect `git status --short`, and verify unrelated baseline edits remain intact. Commit reviewed task-owned E2E/docs changes: `test: verify SQLite chat storage through packaged Electron`.
- [ ] Final report: what changed, exact checks passed, any blocked/failed checks, and that browser upload persistence remains the next separate spec. Do not claim uploads or backend verification from desktop cache removal.

## Plan self-review record

- Spec coverage: draft schema/encryption/migration → Task 1; search semantics/yielding → Task 2; contracts/suppression/sign-out → Task 3; legacy origin-specific import → Task 4; renderer behavior and docs → Task 5; packaged/browser/real-backend verification → Task 6.
- All five Review Focus conditions have owning tests in the listed tasks.
- No database/key/path selection is exposed in the public draft/search payloads.
- `legacyDraftState()` is an explicit additional migration-only DAL method; it uses the Task 1 DB method, not main's suppression flag as a substitute for DB completion.
- Detailed implementation is gated on review of this plan. Preserve the already chosen subagent/TDD execution method.
