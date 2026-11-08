# Handoff: browser IndexedDB chat store (piece 2a is DONE) → what's next

## Where it stands

- Repo: `chat-onboard` on your Mac (`~/Desktop/Onboarding_Project/chat-onboard`), package dir `frontend/`.
- Branch `feat/browser-indexeddb-store`, **local only, not pushed**. Head `70f1954`. Based on `22ea4cc` (last-fetched `origin/main`, merge of #32). Push from your Mac: `git push -u origin feat/browser-indexeddb-store` (the cloud session had no credentials).
- Piece 2a is implemented and reviewed. The spec and plan are in `frontend/docs/superpowers/{specs,plans}/2026-11-06-browser-indexeddb-store*.md` (both updated during the work; the spec is the source of truth).
- Commits on top of the two docs commits (`b11a7bf`, `28ebf98`), oldest first. Author and committer are `Claude <noreply@anthropic.com>` (a stop hook required it, so GitHub shows them as Claude's).

| Commit | Subject |
|---|---|
| `ec5bde7` | feat(chat): add history port and blob source registry |
| `14be109` | feat(chat): add the IndexedDB chat store schema |
| `1e81533` | feat(chat): add the chat-session store |
| `579d561` | test(chat): add the persistence conformance suite and the IndexedDB adapter append path |
| `18789b7` | test(chat): conformance cases for cursor visibility and paging |
| `b73f612` | feat(chat): IndexedDB save with outbox order and caps |
| `d971736` | test(chat): conformance cases for flush durability and write order |
| `95093d0` | test(chat): conformance cases for refused writes and unknown attachment sources |
| `54497ee` | test(chat): conformance case for outbox attachment round-trip |
| `9ea68f9` | test(chat): run the persistence coordinator over both backends |
| `cdabd4a` | test(chat): run the IndexedDB conformance cases in Chromium |
| `93519ea` | fix(chat): build the Chromium conformance page before the e2e run |
| `6cc1a43` | fix(chat): spec wording, blocked-open cleanup and conformance hardening |
| `70f1954` | docs: align the spec's C12 row with the discriminating case |

## What was verified (cloud clone, Linux, pnpm 10.33)

- `pnpm typecheck` exit 0, `pnpm lint` exit 0.
- `pnpm test`: 66 files, 879 tests pass (baseline was 60 files, 831 tests, all green).
- `pnpm vitest run tests/contract`: 45 pass = 16 cases × 2 backends + schema (4) + session store (5) + IndexedDB-only tests.
- `pnpm test:idb-browser`: 1 passed (all 16 cases in real Chromium IndexedDB).
- `tests/unit/extraction/architecture-boundaries.test.ts`: passes.
- Review: every task reviewed; Opus whole-branch review found no Critical or Important issues; its fixes (`6cc1a43`) were re-reviewed clean.
- Not run on the Mac. Run `pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm test:idb-browser` once in your Mac terminal before relying on it.

## What exists now (so you can build on it)

New production files, all under `frontend/src/chat/`:

- `application/history.ts`: `ChatHistory.readHistory(convId, { beforeSeq?, limit })` → `{ messages, hasMore }`. `hasMore` is computed against `min(limit, CHAT_PAGE)`, same as SQLite.
- `adapters/storage/blob-source-registry.ts`: source id ↔ `Blob`.
- `adapters/storage/indexeddb-schema.ts`: DB version 1, `chatDbName`, `upgradeChatDb`, `done`, `committed`, row types.
- `adapters/storage/indexeddb-store.ts`: `openIndexedDbStore(deps)` → `ChatPersistence & ChatHistory & { close() }`. One serialized write queue, strict durability, closes on `versionchange`, rejects `chat store upgrade blocked by another tab`.
- `adapters/storage/chat-session-store.ts`: `user@server` → `deviceId` / `dbName` (`chat-session` DB).

Conformance suite, in `frontend/tests/contract/chat-persistence/`:

- `cases.ts` is framework-free (it runs in Vitest and in a browser page). It exports `CASES` (C1–C16), `Backend`, `Check`, and the helpers `msg`, `batch`, `seqs`, `plain`, `key`, `entry`, `snapshot`.
- `sqlite-backend.ts`: `createSqliteBackend()` over the real encrypted DAL (`openDalLink`).
- `indexeddb-backend.ts`: `createIndexedDbBackend({ idb, keyRange, dbName? })`.
- Runners: `sqlite.test.ts`, `indexeddb.test.ts`, `indexeddb-only.test.ts`.
- Real browser: `tests/browser/idb-conformance/`, `vite.idb-conformance.config.ts`, `tests/e2e/idb-conformance.spec.ts`.
- The `e2e` script now also builds the conformance page, so `pnpm e2e` doesn't fail on a clean checkout.

Rule that held throughout: when SQLite and IndexedDB disagree, SQLite is correct, so change the IndexedDB adapter.

## What to do next (in this order)

### 1. Push and open the PR for 2a
- Push the branch. The PR description can lift the "Verified" list above. Note the author identity and the unverified-signature caveat.

### 2. Task K: record `dal/conformance` for KR1 (needs the harness rebase first)
- The harness lives on origin as three stacked, unmerged branches: `test/reaction-kr1-01-server`, `-02-simulation`, `-03-browser`. They are about 95 commits behind `main`. Rebase them onto a `main` that contains the merged 2a branch.
- Then, on the rebased `test/reaction-kr1-03-browser`: create `tests/stress/reaction/dal-conformance.stress.ts` (or whatever include `test:reaction` uses there; check `package.json`).
  - Run `CASES` on `createSqliteBackend()` and `createIndexedDbBackend({ idb: new IDBFactory(), keyRange: IDBKeyRange })` (from `fake-indexeddb`), count passes.
  - Call `recordCheck({ row: 'dal', name: 'conformance', tier: 'vitest', measured: '<passed>/<total> cases on sqlite+indexeddb', threshold: 'all cases pass on both backends', status })` from `tests/helpers/reaction/report.ts`, and `expect(passed).toBe(total)`.
  - `pnpm test:reaction`: `.run/kr1/dal--conformance.json` must exist with `status: "pass"`. `pnpm kr1`: the `dal` row no longer lists `conformance` as missing (it still lists `no-longtask-during-writes` until piece 3).
  - Commit: `test(reaction): record dal conformance from the shared suite`.
- Note: the conformance code is imported across tsconfig boundaries. Check that the harness branch's tsconfig/eslint `project` lists cover `tests/contract/chat-persistence` (they are excluded from `tsconfig.json` and typechecked by `tsconfig.browser-store.json`).

### 3. Still open from piece 1 (KR1 harness), untouched in this session
After the rebase, the review fixes from the earlier handoff are still to do:
- I1 (docs half): document `eventCursor` as the minimum over synced conversations.
- I2: label the reference-client rows; say in the doc that they prove the harness, not the app.
- I3: WS bridge block/unblock and a true-navigation reload test.
- I4: assert the device appears in `connections()`.
- I5: call `takeRecords()` inside `readProbes`, with a selfcheck.
- M1, M3, M4, M5: doc wording, the fps window count, the 30 s quiesce timeout, stricter `sync-p95`.
- Then run `pnpm test:reaction`, the selfcheck e2e and `pnpm kr1`, and do one scoped re-review.

### 4. Piece 2b (needs its own spec first, via brainstorming)
Event cursor, frame fields on `StoredMessage`, outbox ops with `kind`, SQLite schema migration, and the 200-per-conversation bound in IndexedDB. Each addition should land as new conformance cases. Message eviction, encryption, drafts and search are out of scope for 2a/2b unless the spec says otherwise.

### 5. Piece 3 (engine in the browser, wires 2a in)
Things the final review flagged that piece 3 will run into (they are not 2a defects):
- `runtime.openSession` is built around `AttachmentSourceRegistry` (source → file path). The browser needs `BlobSourceRegistry`, and upload reading needs a Blob path.
- After a `versionchange` the store closes and every write returns `ok: false`, but the store gives no "closed" signal. The coordinator will keep failing quietly, so piece 3 needs a signal.
- Two tabs on the same identity share one database and device id, and `save`'s `outbox.clear()` in one tab wipes the other tab's queued messages. Piece 3 needs one writer per identity (Web Locks or similar).
- `readHistory` does not wait for queued writes, same as the SQLite window read. The UI must not expect to read its own just-queued writes.
- Piece 4 then removes `cache-db.ts`.

## Known and deferred (decide later; none block 2a)

- After a successful `save`, the IndexedDB adapter replaces its in-memory snapshot; `dal-store` keeps `load()` frozen at open. Documented in spec §7 item 6. `load()` is called once per session today (`src/chat/runtime.ts`).
- `forget()` in the session store can hang forever if some connection never closes (no `onblocked` handling). Add a bounded wait before piece 3's logout path uses it.
- The IndexedDB-only tests and the session-store tests run only on `fake-indexeddb`, not in Chromium. The session store's `get` then `put` relies on the transaction staying alive across a promise callback (fine in modern browsers, unproven here).
- `chat.convs_capped` and `chat.source_missing` are never asserted by a case.
- The SQLite DAL validates malformed input at its IPC boundary; the IndexedDB adapter stores whatever it is sent (spec §7 item 5). The coordinator never sends such input.
- `e2e:quick` runs the conformance spec against whatever `.run/idb-conformance` was last built, so it can test a stale build.
- Minor test nits: weak `rejects.toThrow()` / `rejects.toBeDefined()` assertions, uncleared 1 s timers, C10 checks recent keys only, `limit < 1` returns empty where SQLite behaves oddly.

## Gotchas

- **Where to run:** the Mac shell bridge used by Claude is a Linux VM without `pnpm`, and `node_modules` there were installed for macOS. Run tasks in your Mac terminal, or in a fresh Linux clone with its own `pnpm install`. The cloud clone this work ran in is ephemeral and gone.
- **Chromium for `pnpm test:idb-browser`:** Playwright 1.63 needs its Chromium. On the Mac, run `pnpm exec playwright install chromium` if it is missing (the cloud had it preinstalled).
- **Commit conventions:** the plan's trailers were `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_016FQCbjCmixw85SaR4VTf7g`. A stop hook in the Claude environment requires `noreply@anthropic.com` as author and committer; if Codex commits as you instead, that hook doesn't apply.
- **Path aliases:** `cases.ts` and `indexeddb-store.ts` import through `@chat/*`, `@shared/*` and `@platform/*` (types). Any bundle (Vite config) must use `sourceAliases` from `vite.paths.config.ts`.
- **tsconfig split:** DOM-using IndexedDB files and their tests are excluded from `tsconfig.json` and typechecked by `tsconfig.browser-store.json`; that config is also in the eslint `project` list and the `typecheck` script. Add new DOM-using files there.
- `src/chat/adapters` must not import the renderer, main, db, preload, runtime or chat-worker, and must not import `cache-db.ts` (architecture-boundaries test enforces it).
- Project conventions are in `frontend/AGENTS.md`: neutral `chat` naming, short updates, run `pnpm lint`, `pnpm typecheck` and relevant tests for code changes.

## Out of scope (still)

Wiring into the web app and `window.__reactionHarness` (piece 3), removing `cache-db.ts` (piece 4), encryption, eviction, reaction contract fields (2b), drafts and search.
