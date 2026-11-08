# Browser IndexedDB Chat Store (piece 2a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A second `ChatPersistence` backend on IndexedDB, plus a `chat-session` store, proven equal to the SQLite DAL by one conformance case list that runs on both backends (Vitest) and on IndexedDB in real Chromium (Playwright).

**Architecture:** A framework-free case list (`tests/contract/chat-persistence/cases.ts`) drives a `Backend` interface implemented for SQLite (`openDalLink` + `openChatPersistence`) and IndexedDB (`openIndexedDbStore`). The adapter is built case by case: each task adds cases, sees them fail on IndexedDB only, then adds adapter code. Recovery policy stays in `createPersistenceCoordinator`; adapters only store atomically and report.

**Tech Stack:** TypeScript, Vitest (`node` project), `fake-indexeddb` 6.2.5, `node:sqlite` via the existing DB runtime, Vite, Playwright 1.63 (Chromium).

**Spec:** `frontend/docs/superpowers/specs/2026-11-06-browser-indexeddb-store-design.md` (read it before task 1; section numbers below refer to it).

All paths are relative to `frontend/`. Run every command from `frontend/`.

## Global Constraints

- Branch `feat/browser-indexeddb-store`, base `22ea4cc`. One commit per task. Commit trailer lines (both, exactly):
  `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_016FQCbjCmixw85SaR4VTf7g`.
- Do not change behaviour of any existing file under `src/`. Allowed edits to existing files: `tsconfig.json` (exclude list), `eslint.config.*` (parser `project` list), `package.json` (scripts). Nothing else existing is modified.
- New production files live in `src/chat/application/history.ts` and `src/chat/adapters/storage/`. They must not import `src/renderer`, `src/main`, `src/db`, `src/preload`, `runtime`, or `chat-worker` (eslint + `tests/unit/extraction/architecture-boundaries.test.ts` enforce this). Do not import `cache-db.ts`; copy its helper shapes.
- Sequence keys are plain `Number`s. Message key `['convId', 'seq']`.
- DB version `CHAT_DB_VERSION = 1`. DB name `chat-${user}-${deviceId}`. Session DB name `chat-session`, store `sessions`, keyPath `identity` = `` `${user}@${server}` ``, `deviceId = 'web-' + newId()`.
- Caps reused from `src/shared/limits.ts`: `CHAT_PAGE` (200), `MAX_DAL_CONVS` (10 000), `RECENT_REQUESTS` (64). Never hard-code the numbers in `src/`.
- Log event names (exact): `chat.append_failed` `{ convId, count, code: 'E_IDB' }`, `chat.state_save_failed` `{ code: 'E_IDB' }`, `chat.convs_capped` `{ dropped, cap }`, `chat.source_missing` `{ clientMsgId }`.
- Open-blocked error message (exact): `chat store upgrade blocked by another tab`.
- Bodies are stored as plain text (spec D3). No message eviction (2b).
- When a case shows SQLite and IndexedDB differ, SQLite's behaviour is correct; change the IndexedDB adapter, never the case, unless the case contradicts spec §3 (then stop and report).
- **DOM types:** `tsconfig.json` (lib `ES2023`, no DOM) must not see IndexedDB code. All files that use IDB/DOM types are typechecked by the new `tsconfig.browser-store.json` (task 2) and excluded from `tsconfig.json`.
- **Where to run:** `pnpm` commands need the macOS terminal (or a Linux clone with its own `pnpm install`); the repo's `node_modules` were installed on macOS.

## Review Focus

1. **Another tab upgrades the database** while a store is open → our connection closes instead of blocking the upgrade. Test: task 4, `indexeddb-only.test.ts` "versionchange closes the store".
2. **Save with an attachment source nobody registered** → `{ ok: false }`, nothing written, on both backends. Test: task 8, conformance case C16.
3. **Write after `close()`** → `append` resolves `ok: false` and `save` `{ ok: false }`; neither throws nor hangs. Test: task 7, `indexeddb-only.test.ts` "writes after close report failure".
4. **Two identities in one browser** → one identity's messages are invisible to the other. Test: task 4, `indexeddb-only.test.ts` "identities are isolated".
5. **Non-ASCII bodies and the lowest page edge** → Vietnamese/emoji bodies round-trip unchanged; `beforeSeq: 1` returns empty. Tests: C3 body text and C7's last assertion (task 4 / task 5).

---

## File map

| File | Responsibility | Task |
|---|---|---|
| `src/chat/application/history.ts` | `ChatHistory` port + `HistoryPage` | 1 |
| `src/chat/adapters/storage/blob-source-registry.ts` | source id ↔ `Blob` | 1 |
| `tsconfig.browser-store.json` | typecheck DOM-using files | 2 |
| `src/chat/adapters/storage/indexeddb-schema.ts` | version, name, upgrade, `done`, `committed` | 2 |
| `src/chat/adapters/storage/chat-session-store.ts` | `user@server` → `deviceId` | 3 |
| `tests/contract/chat-persistence/cases.ts` | `Backend`, `Check`, `Case`, `CASES` | 4–10 |
| `tests/contract/chat-persistence/sqlite-backend.ts` | SQLite `Backend` | 4 |
| `tests/contract/chat-persistence/indexeddb-backend.ts` | IndexedDB `Backend` (fake or real IDB) | 4 |
| `tests/contract/chat-persistence/sqlite.test.ts`, `indexeddb.test.ts` | Vitest runners | 4 |
| `tests/contract/chat-persistence/indexeddb-only.test.ts` | adapter-specific behaviour (Review Focus 1, 3, 4) | 4, 7 |
| `src/chat/adapters/storage/indexeddb-store.ts` | the adapter | 4–9 |
| `tests/browser/idb-conformance/*`, `vite.idb-conformance.config.ts`, `tests/e2e/idb-conformance.spec.ts` | real Chromium run | 11 |

---

### Task 0: Baseline

**Files:** none (record results in the task report only).

- [ ] **Step 1:** `git log --oneline -1` → `b11a7bf` or a later plan commit on `feat/browser-indexeddb-store`.
- [ ] **Step 2:** Run `pnpm typecheck`, `pnpm lint`, `pnpm test`. Record every failing test file by name. Known: `tests/unit/chat/upload-manager.test.ts` may fail on base; it is not a regression. Later tasks compare against this list.

---

### Task 1: History port and blob source registry

**Files:**
- Create: `src/chat/application/history.ts`
- Create: `src/chat/adapters/storage/blob-source-registry.ts`
- Test: `tests/unit/chat/blob-source-registry.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // history.ts
  import type { StoredMessage } from '@shared/domain/chat-domain';
  export interface HistoryPage { messages: StoredMessage[]; hasMore: boolean }
  export interface ChatHistory {
    /** Sent messages with seq <= the conversation's cursor and seq < beforeSeq, newest `limit` (max CHAT_PAGE), ascending. */
    readHistory(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage>;
  }
  // blob-source-registry.ts
  export interface BlobSourceRegistry { register(blob: Blob): string; resolve(source: string): Blob | null; clear(): void }
  export function createBlobSourceRegistry(): BlobSourceRegistry
  ```

- [ ] **Step 1: Write the failing test** `tests/unit/chat/blob-source-registry.test.ts`:
  - `register` returns distinct UUID strings for two blobs (`/^[0-9a-f-]{36}$/`).
  - `resolve(source)` returns the same `Blob` instance (`toBe`).
  - `resolve('unknown')` → `null`; after `clear()`, a registered source → `null`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/chat/blob-source-registry.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement both files. The registry mirrors `src/chat/adapters/media/attachment-source-registry.ts` (`crypto.randomUUID()`, a `Map`). `history.ts` is types only.
- [ ] **Step 4:** Same command → PASS. `pnpm typecheck` → no new errors.
- [ ] **Step 5: Commit** `feat(chat): add history port and blob source registry`.

---

### Task 2: IndexedDB schema and the DOM tsconfig

**Files:**
- Create: `tsconfig.browser-store.json`
- Modify: `tsconfig.json` (add `"exclude"`), `eslint.config.*` (parser `project` list, line ~79), `package.json` (`typecheck` script)
- Create: `src/chat/adapters/storage/indexeddb-schema.ts`
- Test: `tests/contract/chat-persistence/schema.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const CHAT_DB_VERSION = 1;
  export function chatDbName(user: string, deviceId: string): string;            // `chat-${user}-${deviceId}`
  export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void;      // creates the four stores when oldVersion < 1
  export function done<T>(request: IDBRequest<T>): Promise<T>;
  export function committed(tx: IDBTransaction): Promise<void>;                  // complete → resolve; error/abort → reject
  export interface OutboxRow { clientMsgId: string; convId: number; body: string; ts: number; state: 'uploading' | 'pending' | 'failed'; position: number;
    attachment?: { blob: Blob; name: string; size: number; mime: string; sha256?: string; mediaId?: string } }
  export interface ConvRow { convId: number; cursor: number; lastSeq: number; readSeq: number }
  export type MetaRow = { k: 'lastClientId'; v: number } | { k: 'recentRequests'; v: [string, string][] };
  ```
  Stores: `messages` keyPath `['convId','seq']`; `convs` keyPath `convId`; `outbox` keyPath `clientMsgId`; `meta` keyPath `k`.

- [ ] **Step 1: Config.**
  - `tsconfig.browser-store.json`:
    ```json
    { "extends": "./tsconfig.base.json",
      "compilerOptions": { "lib": ["ES2023", "DOM", "DOM.Iterable"], "types": ["node"] },
      "include": ["src/chat/adapters/storage/indexeddb-*.ts", "src/chat/adapters/storage/chat-session-store.ts",
                  "tests/contract/chat-persistence", "tests/contract/chat-session-store.test.ts", "tests/browser"] }
    ```
  - `tsconfig.json`: add `"exclude": ["src/chat/adapters/storage/indexeddb-*.ts", "src/chat/adapters/storage/chat-session-store.ts", "tests/contract/chat-persistence/**", "tests/contract/chat-session-store.test.ts"]`.
  - eslint `parserOptions.project`: append `'./tsconfig.browser-store.json'`.
  - `package.json` `typecheck`: append ` && tsc -p tsconfig.browser-store.json`.
- [ ] **Step 2: Write the failing test** `schema.test.ts` (uses `new IDBFactory()` from `fake-indexeddb`):
  - `chatDbName('alice', 'web-1')` → `'chat-alice-web-1'`.
  - Open `x` at `CHAT_DB_VERSION` with `onupgradeneeded = (e) => upgradeChatDb(req.result, e.oldVersion)`: `[...db.objectStoreNames].sort()` → `['convs','messages','meta','outbox']`; `db.transaction('messages').objectStore('messages').keyPath` → `['convId','seq']`; `convs` keyPath `'convId'`; `outbox` `'clientMsgId'`; `meta` `'k'`.
  - Numeric order: put seqs 10, 2, 100 for conv 1 in `messages`, `getAll()` → seqs `[2, 10, 100]`.
  - `committed(tx)` rejects when the transaction is aborted with `tx.abort()`.
- [ ] **Step 3:** `pnpm vitest run tests/contract/chat-persistence/schema.test.ts` → FAIL.
- [ ] **Step 4:** Implement `indexeddb-schema.ts` (`done`/`committed` same shape as `src/renderer/features/chat/adapters/cache/cache-db.ts` lines 39–53; one `if (oldVersion < 1)` step).
- [ ] **Step 5:** Test → PASS. `pnpm typecheck` and `pnpm lint` → no new errors (proves the tsconfig split).
- [ ] **Step 6: Commit** `feat(chat): add the IndexedDB chat store schema`.

---

### Task 3: chat-session store

**Files:**
- Create: `src/chat/adapters/storage/chat-session-store.ts`
- Test: `tests/contract/chat-session-store.test.ts`

**Interfaces:**
- Consumes: `chatDbName`, `done`, `committed` (task 2).
- Produces:
  ```ts
  export interface ChatSessionRecord { identity: string; deviceId: string; dbName: string; lastActive: number }
  export interface ChatSessionStore {
    resolve(user: string, server: string): Promise<ChatSessionRecord>;  // creates if missing; sets lastActive = now()
    forget(user: string, server: string): Promise<void>;                // deletes the record, then idb.deleteDatabase(dbName)
    close(): void;
  }
  export const CHAT_SESSION_DB = 'chat-session';
  export async function openChatSessionStore(deps: { idb: IDBFactory; now(): number; newId(): string }): Promise<ChatSessionStore>;
  ```

- [ ] **Step 1: Write the failing tests** (fresh `new IDBFactory()` per test; `now` from a counter starting at 1000; `newId` returns `'id1'`, `'id2'`, …):
  - S1 `resolve('alice','localhost:7000')` → `{ identity: 'alice@localhost:7000', deviceId: 'web-id1', dbName: 'chat-alice-web-id1', lastActive: 1000 }`; `close()`, reopen, `resolve` again → same `deviceId` and `dbName`.
  - S2 `resolve('bob', same server)` → `deviceId 'web-id2'`, different `dbName`.
  - S3 second `resolve` for alice → `lastActive` greater than the first.
  - S4 create the identity database `chat-alice-web-id1` (raw `idb.open`, put one row, close), `forget('alice', server)` → `resolve('alice', server)` now returns a new `deviceId` (`web-id2` or later); `idb.databases()` no longer lists `chat-alice-web-id1`.
  - S5 `Object.keys(record).sort()` → `['dbName','deviceId','identity','lastActive']`.
- [ ] **Step 2:** `pnpm vitest run tests/contract/chat-session-store.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Same open conventions as task 4 (`onversionchange` → close; `onblocked` → reject).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(chat): add the chat-session store`.

---

### Task 4: Conformance harness, both backends, first append cases

**Files:**
- Create: `tests/contract/chat-persistence/cases.ts`, `sqlite-backend.ts`, `indexeddb-backend.ts`, `sqlite.test.ts`, `indexeddb.test.ts`, `indexeddb-only.test.ts`
- Create: `src/chat/adapters/storage/indexeddb-store.ts`

**Interfaces:**
- Consumes: `ChatPersistence`, `AppendBatch` (`src/chat/application/persistence.ts`), `ChatHistory`, `HistoryPage` (task 1), `BlobSourceRegistry` (task 1), schema (task 2), `openDalLink` (`tests/helpers/dal-link.ts`), `openChatPersistence` (`src/chat/adapters/storage/dal-store.ts`), `createAttachmentSourceRegistry`.
- Produces (`cases.ts`):
  ```ts
  export type Store = ChatPersistence & ChatHistory;
  export interface Check { equal(actual: unknown, expected: unknown, label: string): void; ok(value: unknown, label: string): void }
  export interface Backend {
    name: string;
    open(): Promise<Store>;                       // fresh, empty data
    reopen(): Promise<Store>;                     // closes the current store, opens the same data
    breakNextWrite(): void;                       // next append or save fails inside the backend
    attachment(): { source: string; name: string; size: number; mime: string };
    sameAttachment(a: string, b: string): Promise<boolean>;
    dispose(): Promise<void>;
  }
  export interface Case { name: string; run(backend: Backend, check: Check): Promise<void> }
  export const CASES: Case[];
  // helpers exported for indexeddb-only.test.ts:
  export function msg(convId: number, seq: number, body?: string): StoredMessage;   // serverMsgId `s-${convId}-${seq}`, sender 'alice', ts 1_700_000_000_000 + seq, body default `m${seq}`
  export function batch(convId: number, messages: StoredMessage[], cursor: number, id?: number): AppendBatch; // batchId=id (default 1), generation 1, observedConversationRevision=id, proposed { cursor, lastSeq: max seq, readSeq: 0 }
  export function seqs(page: HistoryPage): number[];
  export function plain(s: PersistenceSnapshot): { convs: [number, { cursor: number; lastSeq: number; readSeq: number; above: number[] }][]; outbox: OutboxEntry[]; last: number; recent: [string, string][] }; // convs sorted by id, outbox in Map order
  ```
- Produces (`indexeddb-store.ts`):
  ```ts
  export interface IndexedDbStoreDeps { idb: IDBFactory; keyRange: typeof IDBKeyRange; dbName: string; sources: BlobSourceRegistry; log: Logger }
  export type IndexedDbStore = ChatPersistence & ChatHistory & { close(): void };
  export async function openIndexedDbStore(deps: IndexedDbStoreDeps): Promise<IndexedDbStore>;
  ```
- Produces (`indexeddb-backend.ts`, used by task 11): `export function createIndexedDbBackend(env: { idb: IDBFactory; keyRange: typeof IDBKeyRange; dbName?: () => string }): Backend` (default `dbName` = `chat-conf-${crypto.randomUUID()}`, chosen once per backend). Uses a no-op `Logger` object (do not import `src/platform/logger`).
- Produces (`sqlite-backend.ts`): `export function createSqliteBackend(): Backend`.

- [ ] **Step 1: Runners.** `sqlite.test.ts` / `indexeddb.test.ts`: `describe(backendName, () => { for (const c of CASES) it(c.name, async () => { const b = make(); try { await c.run(b, vitestCheck) } finally { await b.dispose() } }) })`, where `vitestCheck.equal = (a, e, label) => expect(a, label).toEqual(e)` and `ok = (v, label) => expect(v, label).toBeTruthy()`. The IndexedDB runner uses `createIndexedDbBackend({ idb: new IDBFactory(), keyRange: IDBKeyRange })` from `fake-indexeddb`.
- [ ] **Step 2: SQLite backend.**
  - `open()`: `openDalLink(dir, key)` with a temp dir and key fixed per backend; `openChatPersistence(wrapped, log, sources)` where `sources` is one `createAttachmentSourceRegistry()` per backend (kept across reopen) and `log = createLogger([])`.
  - `readHistory`: `link.databases.at(-1)!.messages('bob', req)` → keep `seq !== null` → map to `{ convId, seq, serverMsgId: '', sender, body, ts, ...(clientMsgId && { clientMsgId }) }`. Cases compare via `view()` (below) so `serverMsgId` is ignored.
  - `reopen()`: `link.shutdown()`, then `openDalLink(sameDir, sameKey)` and `openChatPersistence` again.
  - `breakNextWrite()`: arm a wrapper around `link.client` whose `call(channel, payload, id)` answers `{ ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'broken by test', retryable: true }, correlationId: id }` once for `dalAppendPage` or `dalSaveState`; other members delegate.
  - `attachment()`: write a temp file `att-<n>.bin` with bytes `[1,2,3,4]`, register its absolute path, return `{ source, name: 'a.bin', size: 4, mime: 'application/octet-stream' }`.
  - `sameAttachment(a, b)`: both sources resolve to paths whose file bytes are equal.
  - `dispose()`: `link.close()`.
- [ ] **Step 3: IndexedDB backend.** One `BlobSourceRegistry` per backend. `breakNextWrite` uses this factory wrapper (the algorithm the plan fixes):
  ```ts
  function faultyFactory(real: IDBFactory, armed: { on: boolean }): IDBFactory {
    return new Proxy(real, { get(target, prop) {
      if (prop === 'open') return (name: string, version?: number) => {
        const req = target.open(name, version);
        req.addEventListener('success', () => {          // runs before the adapter's onsuccess
          const db = req.result; const tx = db.transaction.bind(db);
          db.transaction = ((stores, mode, options) => {
            if (armed.on && mode === 'readwrite') { armed.on = false; throw new DOMException('broken by test', 'InvalidStateError'); }
            return tx(stores, mode, options);
          }) as typeof db.transaction;
        });
        return req;
      };
      const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value;
    } });
  }
  ```
  `attachment()` registers `new Blob([new Uint8Array([1,2,3,4])], { type: 'application/octet-stream' })`. `sameAttachment` compares `arrayBuffer()` bytes. `reopen()` = `store.close()` then `openIndexedDbStore` with the same `dbName`. `dispose()` closes and `deleteDatabase`.
- [ ] **Step 4: Write cases C1–C5** in `cases.ts` (use `const view = (p: HistoryPage) => p.messages.map(({ convId, seq, sender, body, ts }) => ({ convId, seq, sender, body, ts }))`):
  - **C1 `empty load`**: `plain(await s.load())` equals `{ convs: [], outbox: [], last: 0, recent: [] }`; `readHistory(1, { limit: 50 })` equals `{ messages: [], hasMore: false }`.
  - **C2 `append echoes identity`**: `append({ ...batch(1, [msg(1,1)], 1, 7), generation: 3 })` → `{ batchId: 7, generation: 3, observedConversationRevision: 7, ok: true, committed: { cursor: 1, lastSeq: 1, readSeq: 0 } }`.
  - **C3 `pages arrive out of order`**: append seqs 4–6 (cursor 0, id 1), then 1–3 with cursor 6 and `proposed.lastSeq` 6 (id 2). Bodies: seq 1 `'Xin chào 👋'`, seq 2 `'tiếng Việt có dấu'`, others default. `seqs(readHistory(1,{limit:50}))` → `[1,2,3,4,5,6]`; `view(...)[0].body` → `'Xin chào 👋'`, `[1].body` → `'tiếng Việt có dấu'`.
  - **C4 `numeric seq order`**: append seqs 2, 10, 100 with cursor 100 → `[2, 10, 100]`.
  - **C5 `first write wins`**: append `msg(1,1,'a')` cursor 1, then `msg(1,1,'b')` cursor 1 → second append `ok: true`; history body `'a'`, one message.
- [ ] **Step 5:** Run `pnpm vitest run tests/contract/chat-persistence` → SQLite file PASS (C1–C5); IndexedDB FAIL (no adapter). If a SQLite case fails, the case is wrong: fix it against spec §3, not the backend.
- [ ] **Step 6: Implement `openIndexedDbStore`**: open (spec §4.4 "open", using the exact blocked message), initial read of all four stores into `current` (outbox sorted by `position`, each attachment blob registered → `source`), `load()` detached copy (same shape as `dal-store.ts` `copy`), `append` (spec §4.4: one `readwrite` tx over `['messages','convs']` with `{ durability: 'strict' }`, `add` per message with `ConstraintError` suppressed via `event.preventDefault(); event.stopPropagation()`, then `convs.put`; a synchronous throw from `db.transaction` or a rejected `committed` → `ok: false` + `chat.append_failed`), `readHistory` (spec §4.4), `close()`. All writes go through one `serialize()` queue identical in behaviour to `dal-store.ts`. `save` and `flush` may be stubs returning `{ ok: false }` / resolved until task 6.
- [ ] **Step 7: `indexeddb-only.test.ts`** (Review Focus 1 and 4):
  - "versionchange closes the store": open a store on `dbName`, then raw `idb.open(dbName, 2)` resolves `success` within 1 s (not `blocked`).
  - "identities are isolated": two stores on `chat-a-web-1` and `chat-b-web-2` in one factory; append `msg(1,1)` to the first; second's `readHistory(1,{limit:50})` → empty.
  - "open rejects a newer on-disk version": raw `idb.open(dbName, 5)`, close it, then `openIndexedDbStore` on the same `dbName` (version 1) → `rejects.toThrow()`.
- [ ] **Step 8:** `pnpm vitest run tests/contract/chat-persistence` → all PASS. `pnpm typecheck`, `pnpm lint` → clean.
- [ ] **Step 9: Commit** `test(chat): add the persistence conformance suite and the IndexedDB adapter append path`.

---

### Task 5: Cursor visibility and paging

**Files:** Modify `tests/contract/chat-persistence/cases.ts`; modify `src/chat/adapters/storage/indexeddb-store.ts` only if a case fails.

- [ ] **Step 1: Add cases.**
  - **C6 `cursor hides the gap`**: append seqs 1, 2, 4 with cursor 2 (`lastSeq` 4) → `seqs` `[1,2]`; then append seq 3 with cursor 4 → `[1,2,3,4]`.
  - **C7 `history paging`**: append seqs 1–7 cursor 7. `{limit:3}` → seqs `[5,6,7]`, `hasMore true`; `{beforeSeq:5, limit:3}` → `[2,3,4]`, `true`; `{beforeSeq:2, limit:3}` → `[1]`, `false`; `{beforeSeq:1, limit:3}` → `[]`, `false`; `readHistory(99, {limit:3})` → `[]`, `false`.
- [ ] **Step 2:** `pnpm vitest run tests/contract/chat-persistence` → note any IndexedDB failures.
- [ ] **Step 3:** Fix the adapter's `readHistory` until both backends pass.
- [ ] **Step 4:** → all PASS.
- [ ] **Step 5: Commit** `test(chat): conformance cases for cursor visibility and paging`.

---

### Task 6: Save and reopen

**Files:** Modify `cases.ts`, `indexeddb-store.ts`.

- [ ] **Step 1: Add cases.** Fixed request keys `K1 = '00000000-0000-4000-8000-000000000001'`, `K2 = '…0002'`, and so on (valid v4 UUIDs, zero-padded index in the last group). Conversation state values use `above: new Set()`.
  - **C8 `save round-trip`**: `save` with convs `{1: {cursor 3, lastSeq 5, readSeq 2}, 2: {cursor 0, lastSeq 0, readSeq 0}}`, outbox in order `101` (`pending`, conv 1, body `'p'`, ts 1), `102` (`failed`, conv 2, `'f'`, ts 2), `103` (`uploading`, conv 1, `'u'`, ts 3), `ids { last: 42, recent: [[K1,'101'],[K2,'102']] }` → `{ ok: true }`; `plain((await reopen()).load())` equals `plain` of what was saved.
  - **C9 `save replaces outbox, keeps convs`**: save convs 1 and 2 with outbox `[a, b]` (ids `'201'`, `'202'`); save only conv 2 (cursor 9) with outbox `[b]` → reopen: outbox ids `['202']`; conv ids `[1, 2]`; conv 2 cursor 9.
  - **C10 `save caps recent`**: 70 recent entries `K1…K70` → reopen `recent` = the last 64 (`K7…K70`), in order.
- [ ] **Step 2:** Run → IndexedDB fails on C8–C10.
- [ ] **Step 3: Implement `save`** per spec §4.4 (cap convs at `MAX_DAL_CONVS` with `chat.convs_capped`, keep the last `RECENT_REQUESTS`, resolve attachment sources before opening the transaction, one tx over `['convs','outbox','meta']`, `outbox.clear()` then `put` with `position` = index, both `meta` rows) and `flush` (await the queue). Update `current` only after `committed` resolves.
- [ ] **Step 4:** → all PASS.
- [ ] **Step 5: Commit** `feat(chat): IndexedDB save with outbox order and caps`.

---

### Task 7: Durability, ordering, writes after close

**Files:** Modify `cases.ts`, `indexeddb-only.test.ts`, `indexeddb-store.ts` if needed.

- [ ] **Step 1: Add cases.**
  - **C11 `flush makes writes durable`**: call `append(batch(1,[msg(1,1),msg(1,2)],2))` and `save(<conv 1 cursor 2, outbox [301]>)` **without awaiting**, then `await s.flush()`; reopen → history `[1,2]`, outbox ids `['301']`.
  - **C12 `writes are serialized`**: `const a = s.append(batch(1, seqs 1–5, 5)); const b = s.save(<conv 1 {cursor 5, lastSeq 5, readSeq 0}>)`; `await Promise.all([a, b])`; reopen → conv 1 cursor 5 and history `[1..5]`.
- [ ] **Step 2: Add to `indexeddb-only.test.ts`** "writes after close report failure" (Review Focus 3): `store.close()`; `await store.append(batch(1,[msg(1,1)],1))` → `ok: false`; `await store.save(snapshot)` → `{ ok: false }`; both settle within 1 s.
- [ ] **Step 3:** Run; fix the adapter until all pass.
- [ ] **Step 4: Commit** `test(chat): conformance cases for flush durability and write order`.

---

### Task 8: Refused writes and missing attachment sources

**Files:** Modify `cases.ts`, `indexeddb-store.ts` if needed.

- [ ] **Step 1: Add cases.**
  - **C13 `refused write reports and recovers`**: `breakNextWrite()`; `append(batch(1,[msg(1,1)],1))` → `ok false` with batch identity echoed and no `committed`; next `append(batch(1,[msg(1,1)],1,2))` → `ok true`; `breakNextWrite()`; `save(x)` → `{ ok: false }`; `save(x)` again → `{ ok: true }`; reopen → history `[1]`.
  - **C16 `save with an unknown attachment source fails and writes nothing`** (Review Focus 2): save outbox `[401]` (no attachment) → ok; save outbox `[402 with attachment { source: 'not-registered', name: 'x', size: 1, mime: 'text/plain' }]` → `{ ok: false }`; reopen → outbox ids `['401']`.
- [ ] **Step 2:** Run; fix the adapter until both backends pass.
- [ ] **Step 3: Commit** `test(chat): conformance cases for refused writes and unknown attachment sources`.

---

### Task 9: Outbox attachments

**Files:** Modify `cases.ts`, `indexeddb-store.ts`.

- [ ] **Step 1: Add case C14 `outbox attachment round-trip`**: `const att = backend.attachment()`; save outbox `[501 { state: 'uploading', attachment: { ...att, sha256: 'a'.repeat(64) } }]`; reopen; loaded `501.attachment` has `name, size, mime, sha256` equal to the saved ones; `await backend.sameAttachment(att.source, loaded.attachment.source)` → `true`.
- [ ] **Step 2:** Run → IndexedDB fails if the blob path is incomplete.
- [ ] **Step 3:** Complete the adapter: `save` stores `{ blob, name, size, mime, sha256?, mediaId? }`; open/reopen registers each stored blob and puts the new `source` in the loaded entry.
- [ ] **Step 4:** → all PASS.
- [ ] **Step 5: Commit** `feat(chat): IndexedDB outbox attachments as blobs`.

---

### Task 10: Coordinator end to end

**Files:** Modify `cases.ts`.

- [ ] **Step 1: Add case C15 `coordinator end to end`**:
  ```ts
  const store = await backend.open(); const state = await store.load();
  const coordinator = createPersistenceCoordinator({ persistence: store, initial: state, capture: () => state,
    recover(id, cursor) { const c = state.convs.get(id); if (c) { c.cursor = cursor; c.above.clear(); } } });
  for (let seq = 1; seq <= 450; seq++) { state.convs.set(1, { cursor: seq, lastSeq: seq, readSeq: 0, above: new Set() }); coordinator.appendMessage(msg(1, seq)); }
  ```
  then `await coordinator.saveState()` → `true`; `await coordinator.flush()` → `true`; reopen → conv 1 cursor 450; `readHistory(1, { limit: 200 })` → 200 messages, last seq 450, `hasMore true`.
- [ ] **Step 2:** Run → both PASS (fix the adapter if not; the coordinator sends three pages: 200, 200, 50).
- [ ] **Step 3: Commit** `test(chat): run the persistence coordinator over both backends`.

---

### Task 11: Real Chromium run

**Files:**
- Create: `tests/browser/idb-conformance/index.html`, `tests/browser/idb-conformance/main.ts`
- Create: `vite.idb-conformance.config.ts`
- Create: `tests/e2e/idb-conformance.spec.ts`
- Modify: `package.json` (script `test:idb-browser`)

**Interfaces:**
- Consumes: `CASES`, `createIndexedDbBackend` (task 4).
- Produces: `window.__idbConformance: { done: boolean; results: { name: string; ok: boolean; error?: string }[] }`.

- [ ] **Step 1: Page.** `main.ts` runs every case sequentially with `createIndexedDbBackend({ idb: indexedDB, keyRange: IDBKeyRange })` (fresh backend per case), a `Check` whose `equal` throws `Error(label + ': ' + JSON.stringify({ actual, expected }))` when `JSON.stringify` of the two differ and `ok` throws when falsy; records each result; sets `done: true` at the end. `index.html` loads `./main.ts` as a module.
- [ ] **Step 2: Build config.** `vite.idb-conformance.config.ts`: `resolve.alias: sourceAliases`, `root: 'tests/browser/idb-conformance'`, `build.outDir: '../../../.run/idb-conformance'`, `emptyOutDir: true`.
- [ ] **Step 3: Spec.** `idb-conformance.spec.ts`: start a `node:http` static server over `.run/idb-conformance` (`listen()` from `tests/helpers/listen.ts`, port 0, `index.html` for `/`, `text/javascript` for `.js`), `chromium.launch({ headless: true })`, `goto`, `expect.poll(() => page.evaluate(() => window.__idbConformance?.done), { timeout: 60_000 }).toBe(true)`, then assert `results.filter(r => !r.ok)` equals `[]` and `results.length` equals the number of cases (16). Fail on any `pageerror`.
- [ ] **Step 4: Script.** `"test:idb-browser": "vite build --config vite.idb-conformance.config.ts && playwright test tests/e2e/idb-conformance.spec.ts"`.
- [ ] **Step 5:** `pnpm test:idb-browser` → 1 passed. If a case fails only in Chromium, fix the adapter (real IDB is the reference for transaction timing), then rerun the Vitest suite too.
- [ ] **Step 6:** `pnpm typecheck`, `pnpm lint` → clean.
- [ ] **Step 7: Commit** `test(chat): run the IndexedDB conformance cases in Chromium`.

---

### Task 12: Final verification

- [ ] **Step 1:** `pnpm typecheck` → exit 0. `pnpm lint` → exit 0.
- [ ] **Step 2:** `pnpm test` → the only failures are those recorded in task 0. `pnpm vitest run tests/unit/extraction/architecture-boundaries.test.ts` → PASS.
- [ ] **Step 3:** `pnpm vitest run tests/contract` → all green: 16 cases × 2 backends + schema + session + IndexedDB-only tests.
- [ ] **Step 4:** `pnpm test:idb-browser` → 1 passed.
- [ ] **Step 5:** `git diff --stat 22ea4cc..HEAD -- src` lists only the new files in the file map.
- [ ] **Step 6:** Whole-branch review (Opus) against the spec and this plan.

---

### Task K: KR1 hookup (separate; on the harness branch)

Precondition: `test/reaction-kr1-03-browser` is rebased onto a `main` that contains this branch. Do this in that branch, not here.

**Files:** Create `tests/stress/reaction/dal-conformance.stress.ts` (or under whatever include `test:reaction` uses on that branch — check `package.json`).

- [ ] **Step 1:** In one Vitest file, run `CASES` on `createSqliteBackend()` and `createIndexedDbBackend({ idb: new IDBFactory(), keyRange: IDBKeyRange })`, count passes, then call `recordCheck({ row: 'dal', name: 'conformance', tier: 'vitest', measured: `${passed}/${total} cases on sqlite+indexeddb`, threshold: 'all cases pass on both backends', status: passed === total ? 'pass' : 'fail' })` from `tests/helpers/reaction/report.ts`, and `expect(passed).toBe(total)`.
- [ ] **Step 2:** `pnpm test:reaction` → the file passes; `.run/kr1/dal--conformance.json` exists with `status: "pass"`.
- [ ] **Step 3:** `pnpm kr1` → the `dal` row no longer lists `conformance` as missing (it still lists `no-longtask-during-writes` until piece 3).
- [ ] **Step 4: Commit** `test(reaction): record dal conformance from the shared suite`.
