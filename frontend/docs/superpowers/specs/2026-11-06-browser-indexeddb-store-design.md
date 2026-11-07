# Browser IndexedDB store for the chat engine (piece 2a)

Date: 2026-11-06. Status: design approved in chat, spec under review.
Base: `origin/main` `22ea4cc` (last fetched). Branch: `feat/browser-indexeddb-store`.
Parent design: `2026-11-05-reaction-kr1-harness-design.md` section 6 (on `test/reaction-kr1-03-browser`). This spec narrows that section's piece 2 into **2a** (this spec) and **2b** (later spec).

## 1. Goal and success criteria

Give the chat engine a second storage backend for the browser, proven equal to SQLite by one shared conformance suite, so piece 3 (engine in the browser) can plug it in without new storage work.

Done when:

1. One conformance case list runs green against the real SQLite DAL (`node:sqlite`, encrypted temp file) and against the IndexedDB adapter (`fake-indexeddb`) under `pnpm test`.
2. The same IndexedDB cases run green in real Chromium through one Playwright spec.
3. `chat-session` store tests are green.
4. Nothing under `src/` that exists today changes behaviour; `pnpm typecheck`, `pnpm lint`, the architecture-boundary test and the existing unit suite stay green (except the known pre-existing `upload-manager.test.ts` failure, if it still reproduces on base).
5. The KR1 `dal/conformance` check can be recorded from the suite (wired in task K, on the rebased harness branch).

## 2. Decisions (from the 2026-11-06 brainstorm)

| # | Decision |
|---|---|
| D1 | Build adapter + suite now, tested in isolation. Piece 3 wires it into the browser engine. |
| D2 | `ChatPersistence` stays unchanged. A separate small port `ChatHistory` adds one read-back, mirroring SQLite `listMessages`. |
| D3 | Bodies stored in plain text in IndexedDB. Documented deviation from SQLite (`body_enc`). Behaviour is tested, not bytes. |
| D4 | One IndexedDB database per identity, named `chat-<user>-<deviceId>`. A fixed tiny database `chat-session` maps `user@server` to `deviceId`. No credentials or tokens in it. |
| D5 | Split: **2a** = this spec. **2b** (own spec later) = event cursor, frame fields on `StoredMessage`, outbox ops with `kind`, SQLite schema vN migration, 200-per-conversation message bound in IndexedDB. Each 2b addition lands as new conformance cases. |
| D6 | Sequence keys are plain `Number`s (same deviation as the KR1 spec). |
| D7 | Implementation is handed to Sonnet 5.5 subagents; the plan must give exact paths, signatures and full test code. |

## 3. Repo facts this rests on (checked on `22ea4cc`)

- Port: `frontend/src/chat/application/persistence.ts` — `ChatPersistence { load, append, save, flush }`, `PersistenceSnapshot { convs: Map<number, ConvState>, outbox: Map<string, OutboxEntry>, ids: { last, recent: Map<string,string> } }`, `AppendBatch`, `AppendResult`, `createPersistenceCoordinator` (splits batches into 200-message pages; only the final page carries the candidate cursor).
- SQLite adapter: `frontend/src/chat/adapters/storage/dal-store.ts` (`openChatPersistence(dal, log, sources)`), one serialized write queue, caps `MAX_DAL_CONVS` (10 000) and `RECENT_REQUESTS` (64) on save, logs `chat.append_failed`, `chat.state_save_failed`, `chat.convs_capped`, `chat.source_missing`.
- SQLite storage semantics (`frontend/src/db/adapters/sqlite/database.ts`): messages `INSERT OR IGNORE` (first write of a `[convId, seq]` wins); `conv_state` upsert (never deleted by a save); outbox `DELETE` then re-insert with `position` (order kept); `ids` upsert.
- SQLite read: `ChatDatabase.messages(user, { convId, beforeSeq?, limit })` → rows with `seq <= min(cursor, beforeSeq - 1)`, newest `limit` (cap `CHAT_PAGE` = 200), ascending, `hasMore`; when `beforeSeq` is absent it also appends outbox rows with `seq: null`.
- Test helper `frontend/tests/helpers/dal-link.ts`: `openDalLink(dir?, key?)` runs the real DB runtime over an encrypted temp-file database (user `bob`) and exposes `client: PortClient`, `databases: ChatDatabase[]`, `shutdown()`, `close()`. Reopen = `shutdown()` then `openDalLink(sameDir, sameKey)`.
- `fake-indexeddb` 6.2.5 is already a dev dependency. Vitest `node` project includes `tests/unit/**`, `tests/contract/**`, `tests/web/**`. Playwright `testDir` is `tests/e2e`.
- Boundaries (`tests/unit/extraction/architecture-boundaries.test.ts`): `src/chat/adapters` may not import the renderer, main or db worker. So the new adapter must not import `cache-db.ts`; it copies the small `done()` / `committed()` helpers and conventions (one migration step per version, `onversionchange` → close, `onblocked` → error).
- `tsconfig.json` typechecks `src/chat` with lib `ES2023` only (no DOM). IDB-using files and their tests get their own `tsconfig.browser-store.json` (lib DOM) and are excluded from `tsconfig.json`.
- `OutboxEntry.attachment.source` is an opaque, session-scoped id (`AttachmentSourceRegistry` maps it to a file path on desktop).

## 4. Units

All new production files live under `frontend/src/chat/`.

### 4.1 `application/history.ts` (new port)

```ts
import type { StoredMessage } from '@shared/domain/chat-domain';
export interface HistoryPage { messages: StoredMessage[]; hasMore: boolean }
export interface ChatHistory {
  /** Sent messages with seq <= the conversation's cursor and seq < beforeSeq, newest `limit` (max CHAT_PAGE), ascending. */
  readHistory(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage>;
}
```

Unknown conversation → `{ messages: [], hasMore: false }`. Outbox rows are never returned (unlike the SQLite window read).

### 4.2 `adapters/storage/indexeddb-schema.ts`

- `export const CHAT_DB_VERSION = 1`.
- `export function chatDbName(user: string, deviceId: string): string` → `` `chat-${user}-${deviceId}` ``.
- `export function upgradeChatDb(db: IDBDatabase, oldVersion: number): void`, version 1 creates:
  - `messages` keyPath `['convId', 'seq']`, value = `StoredMessage` (plain fields, `body` plain text).
  - `convs` keyPath `convId`, value = `{ convId, cursor, lastSeq, readSeq }`.
  - `outbox` keyPath `clientMsgId`, value = `{ clientMsgId, convId, body, ts, state, position, attachment? }` where `attachment = { blob: Blob, name, size, mime, sha256?, mediaId? }`.
  - `meta` keyPath `k`, rows `{ k: 'lastClientId', v: number }` and `{ k: 'recentRequests', v: [string, string][] }`.
- `done(request)` and `committed(tx)` promise helpers (same shape as `cache-db.ts`).

### 4.3 `adapters/storage/blob-source-registry.ts`

```ts
export interface BlobSourceRegistry { register(blob: Blob): string; resolve(source: string): Blob | null; clear(): void }
export function createBlobSourceRegistry(): BlobSourceRegistry   // source = crypto.randomUUID()
```

### 4.4 `adapters/storage/indexeddb-store.ts`

```ts
export interface IndexedDbStoreDeps {
  idb: IDBFactory; keyRange: typeof IDBKeyRange; dbName: string;
  sources: BlobSourceRegistry; log: Logger;
}
export type IndexedDbStore = ChatPersistence & ChatHistory & { close(): void };
export async function openIndexedDbStore(deps: IndexedDbStoreDeps): Promise<IndexedDbStore>
```

Behaviour (each rule is a conformance case, see §5):

- **open**: `idb.open(dbName, CHAT_DB_VERSION)`, `onupgradeneeded` → `upgradeChatDb`; `onversionchange` → `db.close()`; `onblocked` → reject `Error('chat store upgrade blocked by another tab')`. Then read all four stores once into the in-memory `current` snapshot (outbox sorted by `position`; each attachment blob registered → `source`). Open failure rejects (like `DalError` for SQLite).
- **load()**: detached copy of `current` (same copy shape as `dal-store.ts`).
- **append(batch)**: capture a detached copy, enqueue on the single write queue. One `readwrite` transaction over `['messages', 'convs']` with `{ durability: 'strict' }`: for each message `messages.add(value)`; a `ConstraintError` on that request is the duplicate case (first write wins) and its `onerror` calls `event.preventDefault()` and `event.stopPropagation()` so the transaction does not abort; then `convs.put({ convId, ...proposed })`. Resolve on `complete` → `{ batchId, generation, observedConversationRevision, ok: true, committed: proposed }`. Any throw, `error` or `abort` → log `chat.append_failed { convId, count, code: 'E_IDB' }` and return `ok: false` with the same identity fields. No per-message `await` that yields to the event loop between transactions.
- **save(snapshot)**: capture, enqueue. Cap convs at `MAX_DAL_CONVS` (warn `chat.convs_capped`) and recent at last `RECENT_REQUESTS`. Resolve every attachment `source` → blob first; a missing one logs `chat.source_missing` and returns `{ ok: false }` without writing. One transaction over `['convs', 'outbox', 'meta']`: `convs.put` each, `outbox.clear()` then `put` each with `position` = index, `meta.put` both rows. `complete` → `{ ok: true }`; failure → log `chat.state_save_failed { code: 'E_IDB' }`, `{ ok: false }`.
- **flush()**: await the write queue.
- **readHistory**: one `readonly` transaction: read `convs` row; if absent → empty. `top = min(cursor, (beforeSeq ?? Infinity) - 1)`; if `top < 1` → empty. Open a cursor on `messages` over `keyRange.bound([convId, 1], [convId, top])` direction `'prev'`, let `n = min(limit, CHAT_PAGE)`; collect `n + 1` rows; `hasMore = rows.length > n`; return the first `n` reversed.
- **close()**: `db.close()`.

The write queue is the same pattern as `dal-store.ts` `serialize()`: a failed write does not block later writes.

### 4.5 `adapters/storage/chat-session-store.ts`

```ts
export interface ChatSessionRecord { identity: string; deviceId: string; dbName: string; lastActive: number }
export interface ChatSessionStore {
  resolve(user: string, server: string): Promise<ChatSessionRecord>;   // creates if missing, bumps lastActive
  forget(user: string, server: string): Promise<void>;                 // deletes record, then idb.deleteDatabase(dbName)
  close(): void;
}
export async function openChatSessionStore(deps: { idb: IDBFactory; now(): number; newId(): string }): Promise<ChatSessionStore>
```

Database `chat-session` version 1, store `sessions` keyPath `identity` (`` `${user}@${server}` ``). `deviceId = 'web-' + newId()`; `dbName = chatDbName(user, deviceId)`. `forget` closes nothing it does not own; callers close their `IndexedDbStore` first.

## 5. Conformance suite

### 5.1 Files

- `frontend/tests/contract/chat-persistence/cases.ts` — framework-free case list (runs in Vitest and in a browser page):
  ```ts
  export interface Check { equal(actual: unknown, expected: unknown, label: string): void; ok(value: unknown, label: string): void }
  export interface Backend {
    name: string;
    open(): Promise<Store>;               // fresh, empty
    reopen(): Promise<Store>;             // closes the current store, opens the same data again
    breakNextWrite(): void;               // the next append or save fails inside the backend
    attachment(): { source: string; size: number; name: string; mime: string } ; // registers a fixture file/blob, returns OutboxAttachment fields
    sameAttachment(a: string, b: string): Promise<boolean>; // both sources resolve to the same bytes
    dispose(): Promise<void>;
  }
  export type Store = ChatPersistence & ChatHistory;
  export interface Case { name: string; run(backend: Backend, check: Check): Promise<void> }
  export const CASES: Case[];
  ```
  `equal` is deep equality (Maps/Sets compared by entries).
- `frontend/tests/contract/chat-persistence/sqlite-backend.ts` — `Backend` over `openDalLink` + `openChatPersistence`; `ChatHistory` = `link.databases.at(-1)!.messages('bob', req)` filtered to `seq !== null`, mapped to `StoredMessage` fields compared by the cases (`convId, seq, sender, body, ts, clientMsgId?`); `breakNextWrite` wraps the `PortClient` so the next `dal:appendPage` or `dal:saveState` call answers `{ ok: false, error: { code: 'E_DB_UNAVAILABLE', ... } }`; attachment fixture writes a temp file and registers its path.
- `frontend/tests/contract/chat-persistence/indexeddb-backend.ts` — `Backend` over a fresh `new IDBFactory()` from `fake-indexeddb` per backend and `openIndexedDbStore`; `breakNextWrite` arms a wrapper so the next `db.transaction(...)` call with mode `readwrite` throws; attachment fixture = `new Blob([...])` registered in the backend's `BlobSourceRegistry`.
- `frontend/tests/contract/chat-persistence/sqlite.test.ts` and `indexeddb.test.ts` — `for (const c of CASES) it(c.name, ...)` with a Vitest-backed `Check`.

Cases compare only fields both backends store: `StoredMessage` minus `serverMsgId` and `attachment` for history; the full `PersistenceSnapshot` for load.

### 5.2 Cases

| # | Name | Asserts |
|---|---|---|
| C1 | empty load | fresh store: `convs.size 0`, `outbox.size 0`, `ids.last 0`, `recent.size 0`; `readHistory(1,{limit:50})` → empty, `hasMore false` |
| C2 | append echoes identity | `append` returns the batch's `batchId`, `generation`, `observedConversationRevision`, `ok true`, `committed` equal to `proposed` |
| C3 | pages arrive out of order | append seqs 4–6 then 1–3 (cursor 6 on the last) → history seq `[1..6]` ascending |
| C4 | numeric seq order | seqs 2, 10, 100 (cursor 100) → history order `[2, 10, 100]` |
| C5 | first write wins | append seq 1 body `a`, then seq 1 body `b` → history body `a` |
| C6 | cursor hides the gap | store seqs 1,2,4 with cursor 2 → history `[1,2]`; then append 3 with cursor 4 → `[1,2,3,4]` |
| C7 | history paging | 7 messages, cursor 7: `limit 3` → `[5,6,7]` `hasMore true`; `beforeSeq 5, limit 3` → `[2,3,4]` `hasMore true`; `beforeSeq 2, limit 3` → `[1]` `hasMore false`; `beforeSeq 1` → empty, `hasMore false`; unknown conversation → empty, `hasMore false` |
| C8 | save round-trip | (recent keys are UUIDs, values numeric client ids, as SQLite's schema requires) save 2 convs, 3 outbox entries (states `pending`, `failed`, `uploading`) in a given order, `ids.last 42`, 2 recent → `reopen().load()` equal (outbox order kept) |
| C9 | save replaces outbox, keeps convs | save convs 1 and 2 with outbox `{a,b}`, then save only conv 2 with outbox `{b}` → reopen: outbox `{b}`, convs still has conv 1 and 2 |
| C10 | save caps recent | 70 recent keys → reopen has the last 64, in order |
| C11 | flush makes writes durable | `append` and `save` without awaiting, `await flush()`, reopen → both present |
| C12 | writes are serialized | `append` (messages 1–5, cursor 5) then `save` (that conv cursor 7) issued back to back, both awaited later → reopen: cursor 7 (the later write wins) and messages 1–5 present |
| C13 | refused write reports and recovers | `breakNextWrite()`; `append` → `ok false`; next `append` → `ok true`; `breakNextWrite()`; `save` → `ok false`; next `save` → `ok true` |
| C14 | outbox attachment round-trip | outbox entry with fixture attachment → reopen → same `name,size,mime`, and `sameAttachment(old, new)` true |
| C15 | coordinator end to end | run `createPersistenceCoordinator` over the store: 450 messages for conv 1 (3 pages), `saveState()`, `flush()` → `true`; reopen → cursor 450, history last page ends at 450 |
| C16 | unknown attachment source | save with an attachment whose source is not registered → `{ ok: false }`, earlier outbox unchanged after reopen |

C9 also guards against an "upsert convs" bug turning into "replace convs". C15 is the persistence-harness flow generalised to any `ChatPersistence`.

### 5.3 chat-session tests (`frontend/tests/contract/chat-session-store.test.ts`, fake-indexeddb)

S1 same `user@server` → same `deviceId` and `dbName` across reopen; S2 two identities → different records; S3 `lastActive` bumps on `resolve`; S4 `forget` removes the record and deletes the identity database (a store opened on it before is empty when opened again after close); S5 record contains only `identity, deviceId, dbName, lastActive` (no credential-like field).

### 5.4 Real-browser run

- `frontend/tests/browser/idb-conformance/index.html` + `main.ts`: builds an `indexeddb` `Backend` on `globalThis.indexedDB` (unique db names per case), runs `CASES` with a throwing `Check`, writes `window.__idbConformance = { done: true, results: [{ name, ok, error? }] }`.
- `frontend/vite.idb-conformance.config.ts` builds it to `.run/idb-conformance/`.
- `frontend/tests/e2e/idb-conformance.spec.ts`: serves the build (Node static server from `tests/helpers/listen.ts` pattern), opens it in Playwright Chromium, waits for `done`, asserts every case `ok`.
- Script `"test:idb-browser": "vite build --config vite.idb-conformance.config.ts && playwright test tests/e2e/idb-conformance.spec.ts"`.

## 6. Error handling summary

| Situation | IndexedDB result | Log |
|---|---|---|
| open fails / upgrade blocked | `openIndexedDbStore` rejects | — (caller) |
| append transaction fails | `ok: false`, identity echoed | `chat.append_failed` |
| save transaction fails | `{ ok: false }` | `chat.state_save_failed` |
| attachment source unknown on save | `{ ok: false }`, nothing written | `chat.source_missing` |
| too many convs on save | first `MAX_DAL_CONVS` written | `chat.convs_capped` |
| another tab upgrades | our connection closes (`onversionchange`) | — |

Recovery policy (cursor rewind, replay) stays in `createPersistenceCoordinator`; adapters only store atomically and report.

## 7. Documented deviations (IndexedDB vs SQLite)

1. Plain-text bodies and outbox attachments (SQLite: AES-GCM with AAD).
2. Outbox attachment payload is a `Blob` in the record (SQLite: file path).
3. Number keys, not padded strings (both backends; deviation from the Notion spec).
4. No message eviction in 2a (the 200-per-conversation bound is 2b).
5. The SQLite DAL validates malformed input at its IPC boundary (empty or over-200 append page, more than `MAX_DAL_OUTBOX` outbox entries, non-UUID recent keys); the IndexedDB adapter stores whatever the coordinator sends. The coordinator never sends such input.
6. After a successful `save`, the IndexedDB adapter replaces its in-memory snapshot with the saved one, while `dal-store` keeps `load()` frozen at open time. `load()` is called once per session today.

## 8. KR1 hookup (task K, on the harness branch)

After `test/reaction-kr1-03-browser` is rebased onto the merge of this branch: add a Vitest file under the harness (`tests/stress/reaction/dal-conformance.stress.ts` or the harness's `test:reaction` include) that runs `CASES` on both backends and calls `recordCheck({ row: 'dal', name: 'conformance', tier: 'vitest', measured: '<passed>/<total> cases on sqlite+indexeddb', threshold: 'all cases pass on both', status })`. `kr1-checks.json` already expects `dal: ["conformance", ...]`.

## 9. Out of scope

Wiring into the web app (piece 3), `window.__reactionHarness`, removing `cache-db.ts` (piece 4), encryption, eviction, reaction contract fields and SQLite migration (2b), drafts and search.
