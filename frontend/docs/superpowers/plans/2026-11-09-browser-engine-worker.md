# Browser Chat Engine in a Worker (piece 3a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the real chat engine in a dedicated Worker in the browser, persisting through `openIndexedDbStore`, so a reload keeps history and the queued outbox, with one writer per identity across tabs.

**Architecture:** The engine reaches the TCP chat server through a `ByteSocket` port (Node: `net.Socket`; browser: `WebSocket` to a loopback relay in `scripts/web`). The portable half of `runtime.ts` moves to `session-wiring.ts`, which both `runtime.ts` (desktop) and `browser-runtime.ts` (Worker) call. The Worker holds a Web Lock per identity, fences IndexedDB writes with a writer epoch, and pushes one snapshot then deltas to the UI over a typed `postMessage` protocol.

**Tech Stack:** TypeScript, Vitest, `fake-indexeddb` 6.2.5, `ws` 8.22.0 (already a devDependency), Vite (module Worker), Playwright 1.63 (Chromium), React.

**Spec:** `frontend/docs/superpowers/specs/2026-11-08-browser-engine-worker-design.md` (revised 2026-11-09, commit `365224b`). Read it before task 1; section and decision numbers below refer to it.

All paths are relative to `frontend/`. Run every command from `frontend/`.

## Global Constraints

- Branch `feat/browser-engine-worker`, base `365224b` (spec commits on top of `main` `1204d58`). One commit per task. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Desktop behaviour must not change. Task 1 and task 2 are pure refactors: no existing test may be edited except to change an import path or a `Buffer` literal to `Uint8Array`.
- `src/chat/application/*` stays Node-free (ESLint and `tests/unit/extraction/architecture-boundaries.test.ts`). New files under `src/chat/` must not import `src/renderer`, `src/main`, `src/preload` or `src/indexer`. `session-wiring.ts` has no `node:` import.
- **DOM/WebWorker types:** `tsconfig.json` has no DOM lib. Every new file that uses `WebSocket`, `navigator.locks`, IndexedDB or `IDBFactory`/`LockManager` types is added to `tsconfig.browser-store.json` `include` and to `tsconfig.json` `exclude` (same pattern as piece 2a). The one file that uses the Worker global (`src/chat/web/chat.worker.ts`) goes in a new `tsconfig.worker.json` (lib `ES2023` + `WebWorker`, no `DOM`), because `DOM` and `WebWorker` cannot share a project. See task 6.
- Text only (D5): the browser wiring passes no `attachments`; `attach` commands answer `E_MEDIA_UNAVAILABLE`.
- Web Lock name (exact): `` `chat:${user}@${server}` ``. Meta row (exact): `{ k: 'writerEpoch', v: number }`. `CHAT_DB_VERSION` stays `1` (meta is key-value, no schema change).
- Log event names (exact): `chat.writer_fenced` `{ epoch }`, `chat.relay_rejected` `{ reason }`, `chat.store_closed` `{}`.
- Relay limits (exact): max inbound WebSocket message `MAX_FRAME + 4` bytes; high-water mark `4 * MAX_FRAME` bytes.
- `?bridge=node` keeps the current HTTP-polling path byte for byte (D4).
- **Where to run:** `pnpm` commands need the macOS terminal (the repo's `node_modules` were installed on macOS).
- **Do not push or open PRs** unless the user asks. If asked, follow the root `CLAUDE.md`: stacked draft PRs, and run `gh pr list --head <branch>` first. Suggested stack: (1) tasks 1–2, (2) tasks 3–4, (3) task 5, (4) task 6, (5) tasks 7–9.

## Spec gaps resolved by this plan (confirmed by the user 2026-11-09)

Tasks 4–7 depend on these. All eight are confirmed, with `chatServer` kept required (gap 1).

1. **The bridge has no chat server today.** `scripts/web/server.ts` takes the server from the page's `configure` action. §4.6 needs a server-side target, so `startWebServer` gains a required `chatServer` option and `scripts/web/main.ts` reads it from `DESKFLOW_CHAT_SERVER` (fails fast if unset). This also applies to `pnpm web` users who only use `?bridge=node` (documented in task 9). In the Worker path the page's Server field must equal it; otherwise the Worker reports `error` "This bridge relays to <server>." The `?bridge=node` path still uses the page's value.
2. **`WebChatApi.action` needs a reply.** §4.5 lists Worker → UI `snapshot`, `delta`, `status`. This plan adds `reply { id, ok, error? }` so `action()` can resolve or reject.
3. **"WebChat.tsx unchanged" vs. new states.** `ChatViewState` has no `elsewhere`/`error`. A new `WorkerGate.tsx` wraps `WebChat` and renders those two states; `WebChat.tsx` stays unchanged.
4. **Protocol location.** `src/shared` may not import `src/chat` and `src/chat` may not import `src/renderer`, so the shared union goes in `src/shared/web-worker-protocol.ts`, not `web/worker-protocol.ts`.
5. **Relay test server.** `tests/helpers/chat-model-server.ts` is an in-memory model, not a TCP server. Relay tests use `fakeServer` from `tests/helpers/fake-cs.ts` (as `tests/e2e/web-chat.spec.ts` does).
6. **Fence covers `append` too.** §4.4 fences `savePage`. A stale `append` can also `convs.put` an older cursor, so the same epoch check runs in `append`'s transaction.
7. **`forget` vs. reopen after `versionchange`.** `forget` (another tab signing out with `clearLocal`) deletes the session record, then calls `deleteDatabase`, which fires `versionchange` in the writing tab. Rule: on `onClosed`, the runtime reopens only if `chat-session` still has a record for the identity (`peek`, added in task 3). If the record is gone, it stops the session without flushing, releases the lock and posts `status off`. It never recreates a database that is being deleted.
8. **Relay target config reaches the Worker through `GET /api/config`.** The Worker entry fetches `/api/config` → `{ chatServer }` once at startup, before handling `attach`. Task 5 adds the endpoint, before task 6 needs it. Vitest cases inject `relayServer` directly.

## Pending: reactions (not in scope yet)

`ChatViewMessage` (`src/shared/domain/chat-view.ts`) has no reactions today; they land in a separate piece. Do not implement them here. When they land, the task 6 delta rule ("messages with `seq` above the last posted seq") misses them: a reaction changes an older message without a new `seq`. At that point:
- the engine must report changed message keys (or a per-conv reaction version), and `browser-runtime` re-posts those messages as `upsert`;
- add a task 6 case "reaction on an old message produces an upsert" and a task 7 case "snapshot + deltas with reactions equals a fresh snapshot".

Leave a `// TODO(reactions): see plan "Pending: reactions"` comment at the delta builder in `browser-runtime.ts` so the gap is visible in code.

## Review Focus

1. **"Use here" while the old tab is mid-save** → the old tab's `savePage` aborts on the epoch check; the new tab's outbox is intact. Tests: task 4 "stale epoch save aborts"; task 8 Playwright mid-save takeover.
2. **A follower tab never opens the chat DB** → `indexedDB.open` is not called for `chat-*` in the follower. Test: task 6 "follower does not open the store".
3. **Relay target is fixed and origin-checked** → a client-supplied host/port is ignored; an upgrade with a foreign `Origin` gets 403. Tests: task 5.
4. **Frames split or merged across WebSocket messages** decode identically. Test: task 1 (decoder) and task 5 (through the relay).
5. **Snapshot plus deltas equals a fresh snapshot** after sends, acks, failures, and bursts larger than one history page. Tests: task 6 "burst larger than a page", task 7.
6. **Sign-out from another tab is not undone** → after `forget`, the writing tab does not recreate the chat DB. Test: task 6 "forget is not undone by reopen".
7. **Desktop unchanged** → `chat-runtime.test.ts`, session suites, `pnpm e2e` green.

---

## File map

| File | Responsibility | Task |
|---|---|---|
| `src/chat/adapters/server/socket.ts` | `ByteSocket` port + Node adapter over `net.Socket` | 1 |
| `src/chat/adapters/server/frame.ts` | `Uint8Array`/`DataView` encoder and decoder | 1 |
| `src/chat/adapters/server/client.ts` | depends on `ByteSocket` | 1 |
| `src/chat/session-wiring.ts` | `createSessionResources` (portable `openSession`) | 2 |
| `src/chat/runtime.ts` | desktop composition, calls `session-wiring` | 2 |
| `src/chat/adapters/storage/indexeddb-store.ts` | `onClosed` (3), writer epoch fence (4) | 3, 4 |
| `src/chat/adapters/storage/chat-session-store.ts` | bounded `forget`, `peek` | 3 |
| `src/chat/adapters/server/ws-socket.ts` | browser `ByteSocket` over `WebSocket` | 4 |
| `scripts/web/relay.ts`, `scripts/web/server.ts`, `scripts/web/main.ts`, `scripts/web/session.ts` | WS→TCP relay, upgrade checks, CSP, `chatServer`, `/api/config` | 5 |
| `src/shared/web-worker-protocol.ts` | typed UI ↔ Worker union (zod/mini) | 6 |
| `src/chat/browser-runtime.ts` | lock, epoch, store, session, view deltas | 6 |
| `src/chat/web/chat.worker.ts`, `tsconfig.worker.json` | Worker entry: `self.onmessage` → `browser-runtime` | 6 |
| `src/renderer/features/chat/adapters/web/worker-api.ts` | `WebChatApi` over the Worker | 7 |
| `src/renderer/web/WorkerGate.tsx`, `src/renderer/web/main.tsx` | elsewhere/error UI, bridge pick | 7 |
| `tests/e2e/web-worker-chat.spec.ts` | reload, two tabs, takeover, long tasks | 8 |
| `docs/architecture.md`, `docs/message-flow.md`, `AGENTS.md` | docs | 9 |

---

### Task 0: Baseline

- [x] **Step 1:** `git log --oneline -1` → `365224b` or a later plan commit on `feat/browser-engine-worker`.
- [x] **Step 2:** Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:transport`. Record every failing test file by name; later tasks compare against this list.

---

### Task 1: Frame and `ByteSocket` port (no behaviour change)

**Files:**
- Create: `src/chat/adapters/server/socket.ts`
- Modify: `src/chat/adapters/server/frame.ts`, `src/chat/adapters/server/client.ts`
- Test: `tests/unit/chat/chat-frame.test.ts` (add golden and split/merge cases), existing `chat-client*.test.ts`

**Interfaces:**
```ts
// socket.ts
export interface ByteSocket {
  write(bytes: Uint8Array): void;
  destroy(): void;
  readonly destroyed: boolean;
  on(event: 'connect' | 'close', cb: () => void): void;
  on(event: 'data', cb: (bytes: Uint8Array) => void): void;
  on(event: 'error', cb: (err: unknown) => void): void;
}
export type Connect = (port: number, host: string) => ByteSocket;
export function nodeConnect(port: number, host: string): ByteSocket;   // net.connect + setNoDelay(true)
// frame.ts
export function encodeFrame(type: FrameType, payload: unknown): Uint8Array;
export class FrameDecoder { push(chunk: Uint8Array): Frame[] }
```

- [x] **Step 1: Golden tests first** (against the current `Buffer` code, so they pin today's bytes): `encodeFrame(FrameType.Ping, {})` → `[0,0,0,3,3,123,125]`; `encodeFrame(FrameType.Send, { body: 'Xin chào 👋' })` → hex string recorded from the current implementation; decoder fed (a) two frames in one chunk, (b) one frame byte by byte, (c) a frame split 3/rest → same `Frame[]`. Run `pnpm vitest run tests/unit/chat/chat-frame.test.ts` → PASS.
- [x] **Step 2:** Rewrite `frame.ts` with `TextEncoder`/`TextDecoder`, `Uint8Array.set` and `DataView.getUint32/setUint32`. Keep the growable buffer, `MAX_FRAME` check from the header, and the 64 KiB shrink rule.
- [x] **Step 3:** Add `socket.ts`. `nodeConnect` wraps `net.connect({ port, host })`, calls `setNoDelay(true)`, and forwards `data` as `Uint8Array` (a `Buffer` already is one). `client.ts`: `connect?: Connect`, default `nodeConnect`; drop the `setNoDelay` call and the `node:net` import. Sockets injected through `connect` (tests) no longer get `setNoDelay`; that is intended.
- [x] **Step 4:** `chat-client.test.ts` and `chat-client-recovery.test.ts` inject a real `new net.Socket()`, which should satisfy `ByteSocket` structurally. Change only types/`Buffer` literals if the compiler asks.
- [x] **Step 5:** `pnpm vitest run tests/unit/chat`, `pnpm test:transport`, `pnpm typecheck`, `pnpm lint` → no new failures vs. task 0.
- [x] **Step 6: Commit** `refactor(chat): move the frame codec to Uint8Array and the client to a ByteSocket port`.

---

### Task 2: Extract `session-wiring.ts`

**Files:**
- Create: `src/chat/session-wiring.ts`
- Modify: `src/chat/runtime.ts`
- Test: existing `chat-runtime.test.ts`, `chat-session-application.test.ts`, `desktop-session-application.test.ts`, architecture boundaries

**Interfaces:**
```ts
export interface SessionWiringDeps {
  openStore(sources: SourceRegistry): Promise<ChatPersistence>;       // runtime.ts curries `dal` in
  connect: Connect;                                                   // task 1
  attachments?: AttachmentWiring;                                     // absent → text only
  log: Logger; post(message: FromChat): void;
  schedule(fn: () => void, ms: number): () => void; now(): number;
}
export interface AttachmentWiring {                                   // everything runtime.ts needs for uploads today
  sources(): AttachmentSourceRegistry; inspect: SessionResources['inspectAttachment'];
  createMediaClient; upload; hash; statFile;                          // same types as ChatRuntimeDeps
}
export function createSessionResources(deps: SessionWiringDeps):
  (identity: SessionIdentity, isCurrent: () => boolean) => Promise<SessionResources>;
```
`SourceRegistry` is the minimal `{ clear(): void }` both `AttachmentSourceRegistry` and `BlobSourceRegistry` satisfy.

- [x] **Step 1:** Move `openSession`, `Connection`, `Session`, `pending`, `postStatus`, `postOffline`, `postUnavailable` from `runtime.ts` into `session-wiring.ts` verbatim. Lines that touch `sources`, `selectedSources`, `uploads`, `statFile` move behind `deps.attachments`; with it absent, `inspectAttachment` → `null`, `mediaAvailable` → `false`, `kickAttachments`/`resetAttachment` no-ops, and the upload manager is not created.
- [x] **Step 2:** `runtime.ts` keeps `ChatRuntimeDeps` unchanged, builds `attachments` from its existing deps, and passes `openStore: (sources) => openStore(dal!, sources)` and `connect` (default `nodeConnect`; when a test passes `deps.createClient`, keep using it as today). The `statFile` default (`fsp.stat`) and the `node:fs/promises` import stay in `runtime.ts`, which is the desktop composition root; `session-wiring.ts` only receives `statFile` through `attachments`.
- [x] **Step 3:** `pnpm vitest run tests/unit/chat tests/unit/extraction`, `pnpm typecheck`, `pnpm lint` → no new failures. `grep -n "node:" src/chat/session-wiring.ts` → empty.
- [x] **Step 4: Commit** `refactor(chat): extract portable session wiring from the desktop runtime`.

---

### Task 3: Store close signal, bounded `forget`, `peek`

**Files:**
- Modify: `src/chat/adapters/storage/indexeddb-store.ts`, `src/chat/adapters/storage/chat-session-store.ts`
- Test: `tests/contract/chat-persistence/indexeddb-only.test.ts`, `tests/contract/chat-session-store.test.ts`, `tests/browser/idb-conformance/*` (one Chromium case)

**Interfaces:**
```ts
export type IndexedDbStore = ChatPersistence & ChatHistory & { close(): void; onClosed(cb: () => void): () => void };
// chat-session-store.ts
forget(user: string, server: string, opts?: { blockedMs?: number }): Promise<void>; // default 5_000; rejects Error('chat store delete blocked by another tab')
peek(user: string, server: string): Promise<ChatSessionRecord | null>;              // read-only; never creates a record (unlike resolve)
```

- [x] **Step 1: Failing tests** (fake-indexeddb):
  - "versionchange fires onClosed": open a store, register `onClosed(spy)`, raw `idb.open(dbName, 2)` → `spy` called once; later `append` → `ok: false`.
  - "close() does not fire onClosed" (only external closes are reported).
  - "forget reports a blocked delete": hold a raw connection to the identity DB with no `onversionchange` handler, `forget(..., { blockedMs: 50 })` → rejects with the exact message; the session record is still removed.
  - "peek does not create": `peek` on an unknown identity → `null`, and a following `resolve` still creates a new device id; after `resolve`, `peek` returns the same record; after `forget`, `null`.
- [x] **Step 2:** `pnpm vitest run tests/contract` → the four FAIL.
- [x] **Step 3:** Implement. Replace the existing `db.onversionchange = () => db.close()` (`indexeddb-store.ts:36`) with: `db.close()`, mark closed, log `chat.store_closed`, call listeners. `forget`: delete the record first, then `deleteDatabase` with `onblocked` starting a `blockedMs` timer that rejects; `onsuccess` clears it. `peek`: one `readonly` get.
- [x] **Step 4: Chromium case** in the idb-conformance page: open store, open the same DB at version 2 from the page, expect the `onClosed` flag set. `pnpm test:idb-browser` → PASS.
- [x] **Step 5:** `pnpm vitest run tests/contract`, `pnpm typecheck`, `pnpm lint` → PASS.
- [x] **Step 6: Commit** `feat(chat): report external store closes and bound forget`.

---

### Task 4: Writer-epoch fence and `ws-socket`

**Files:**
- Modify: `src/chat/adapters/storage/indexeddb-store.ts`, `src/chat/adapters/storage/indexeddb-schema.ts` (`MetaRow` adds `{ k: 'writerEpoch'; v: number }`)
- Create: `src/chat/adapters/server/ws-socket.ts`
- Modify: `tsconfig.json` (exclude `ws-socket.ts`), `tsconfig.browser-store.json` (include it and its test)
- Test: `tests/contract/chat-persistence/indexeddb-only.test.ts` (fence), `tests/unit/chat/ws-socket.test.ts`

**Interfaces:**
```ts
// indexeddb-store.ts
export interface IndexedDbStoreDeps { /* existing */ fenced?: boolean }   // true: bump meta.writerEpoch on open, check it in append and savePage
// ws-socket.ts
export function wsConnect(relayUrl: string): Connect;   // ignores host/port: the relay owns the target
```

- [ ] **Step 1: Fence tests (failing)** in `indexeddb-only.test.ts`:
  - "stale epoch save aborts": open store A `fenced`, queue an outbox entry and `save`; open store B `fenced` on the same DB (epoch 2) with a different outbox and `save`; then A `save` with an empty outbox → `{ ok: false }`, `chat.writer_fenced` logged; B `load()` still has its outbox entry.
  - "stale epoch append aborts": same shape with `append` lowering the cursor → `ok: false`; cursor unchanged.
  - Unfenced stores (2a conformance suite) are unaffected: `pnpm vitest run tests/contract/chat-persistence` stays green.
- [ ] **Step 2:** Implement the fence: on open with `fenced`, one `readwrite` tx over `meta` reads `writerEpoch` (default 0), puts `+1`, keeps it. `append` and `savePage` add `meta` to their tx scope, `get('writerEpoch')` first, and `tx.abort()` in its `onsuccess` if it differs (abort rolls back every put in the tx, including ones queued after the get). Map that abort to `ok: false` + `chat.writer_fenced { epoch }`, not the generic `E_IDB` failure log.
- [ ] **Step 3: `ws-socket.ts`.** `binaryType = 'arraybuffer'`; `open` → `connect`; `message` → `data` with `new Uint8Array(ev.data)`; `close`/`error` mapped; `destroyed` true after `destroy()` or the `close` event. Unit test with a fake `WebSocket` class (open, message, close, error, write after destroy is a no-op).
- [ ] **Step 4:** `pnpm vitest run tests/contract tests/unit/chat`, `pnpm typecheck`, `pnpm lint` → PASS.
- [ ] **Step 5: Commit** `feat(chat): fence IndexedDB writes by writer epoch and add a WebSocket ByteSocket`.

---

### Task 5: WS-to-TCP relay, CSP, `/api/config`

**Files:**
- Create: `scripts/web/relay.ts`
- Modify: `scripts/web/server.ts`, `scripts/web/main.ts`, `scripts/web/session.ts` (use the extracted address helper)
- Test: `tests/unit/web/relay.test.ts` (create `tests/unit/web/`; it is already matched by the Vitest `node` project's `tests/unit/**/*.test.ts`)

**Interfaces:**
```ts
// relay.ts
export function chatServerAddress(server: string): { host: string; port: number };   // extracted from the inline lastIndexOf(':') parse in session.ts:18
export function attachRelay(server: http.Server, opts: { url: () => string; chatServer: string; log?: (event: string, f: object) => void; connect?: typeof net.connect }): () => void;
// server.ts
startWebServer(options: { ...; chatServer: string })   // ChatServer.parse at start; GET /api/config → { chatServer }
```

- [ ] **Step 1: Failing tests** against `fakeServer` from `tests/helpers/fake-cs.ts` and `new WebSocket(...)` from `ws`:
  - round-trip: send a HELLO frame over `/relay`, receive HELLO_OK bytes.
  - fixed target: `/relay?host=127.0.0.1&port=<other>` still reaches `chatServer`; a second listener on `<other>` sees no connection.
  - cross-origin: upgrade with `Origin: http://evil.test` → 403, `chat.relay_rejected { reason: 'origin' }`; wrong `Host` → 403.
  - oversize: a WebSocket message of `MAX_FRAME + 5` bytes closes the socket (code 1009).
  - split/merged: two frames in one WS message, then one frame across three messages → `fakeServer` receives both intact; server → browser frames concatenated arrive decodable by `FrameDecoder`.
  - backpressure, asserted through observable behaviour only (no private `ws` fields such as `_socket`): (a) inject a `connect` returning a stub TCP socket whose `write` returns `false` → after the first message the stub sees no further `write` until it emits `drain`, then the queued bytes arrive in order; (b) a stub TCP socket emitting more than `4 * MAX_FRAME` bytes to a WebSocket client that is not reading → the stub's `pause()` is called, and `resume()` after the client reads.
  - `/api/config` returns `{ chatServer }`.
- [ ] **Step 2:** Implement with `new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME + 4 })` on `server.on('upgrade')`. Check `req.url` path `/relay`, `Origin === url`, `Host === new URL(url).host`, `sec-fetch-site !== 'cross-site'` before `handleUpgrade`; reject with `HTTP/1.1 403 Forbidden\r\n\r\n` + `socket.destroy()`. One TCP connection per WebSocket; either side closing closes the other. The Origin check is exact, so a page opened as `localhost` instead of the `url` host is rejected; that is intended (document it in task 9).
- [ ] **Step 3:** `server.ts`: require `chatServer`, add `/api/config`, call `attachRelay`, CSP `connect-src 'self' ws://127.0.0.1:<port>` (built from `url`), and add `worker-src 'self'`. `main.ts`: read `DESKFLOW_CHAT_SERVER`, throw `DESKFLOW_CHAT_SERVER must be set (e.g. localhost:<port>).` if missing, and print the relay target in the startup line. `session.ts` uses `chatServerAddress`. Update every `startWebServer` caller to pass `chatServer`: `tests/e2e/web-chat.spec.ts` (`chatServer: server`), `tests/e2e/chat-layout.spec.ts`, `tests/e2e/reaction/target.ts` and `tests/unit/scripts/web-server.test.ts`. `grep -rn startWebServer tests scripts` must show none without it.
- [ ] **Step 4:** `pnpm vitest run tests/unit/web`, `pnpm typecheck`, `pnpm lint`, `pnpm web:build` → PASS.
- [ ] **Step 5: Commit** `feat(web): relay WebSocket bytes to the configured chat server`.

---

### Task 6: Browser composition root and Worker

**Files:**
- Create: `src/shared/web-worker-protocol.ts`, `src/chat/browser-runtime.ts`, `src/chat/web/chat.worker.ts`, `tsconfig.worker.json`
- Modify: `tsconfig.json` (exclude `browser-runtime.ts`, `chat.worker.ts`), `tsconfig.browser-store.json` (include `browser-runtime.ts` and its test), `package.json` `typecheck` (append `&& tsc -p tsconfig.worker.json`), ESLint `parserOptions.project` (add `./tsconfig.worker.json`)
- Test: `tests/unit/chat/browser-runtime.test.ts`

**Interfaces:**
```ts
// web-worker-protocol.ts (zod/mini schemas + inferred types)
export type ToWorker =
  | { type: 'attach'; user: string; server: string }
  | { type: 'action'; id: number; action: ChatViewAction; convId?: number }
  | { type: 'useHere' }
  | { type: 'signOut'; clearLocal: boolean };
export type FromWorker =
  | { type: 'snapshot'; snapshot: ChatViewSnapshot; byConv: Record<number, ChatViewMessage[]> }
  | { type: 'delta'; upsert: ChatViewMessage[]; remove: string[]; conversations?: number[] }   // keyed by ChatViewMessage.key
  | { type: 'status'; state: ChatViewState | 'elsewhere' | 'error'; node?: string | null; message?: string }
  | { type: 'reply'; id: number; ok: boolean; error?: string };
// browser-runtime.ts
export interface BrowserRuntimeDeps {
  post(m: FromWorker): void; locks: LockManager; idb: IDBFactory; keyRange: typeof IDBKeyRange;
  connect: Connect; relayServer: string; log: Logger; schedule; now; newId(): string;
}
export function createBrowserRuntime(deps: BrowserRuntimeDeps): { handle(msg: ToWorker): void };
```

**TypeScript setup (decided):** `browser-runtime.ts` uses only `DOM`-lib types (`LockManager`, `IDBFactory`), so it lives in `tsconfig.browser-store.json`. `chat.worker.ts` is the only file that touches the Worker global. It goes in `tsconfig.worker.json`: `extends ./tsconfig.base.json`, `lib: ["ES2023", "WebWorker"]`, `types: []`, `include: ["src/chat/web/chat.worker.ts"]`. Keep it tiny (parse, build deps, forward), so the rest of the code never needs `WebWorker` types. If `tsc -p tsconfig.worker.json` pulls in a file that needs `DOM` through imports, add `skipLibCheck` and type the import as `import type`, or move the needed type into `web-worker-protocol.ts`; do not add `DOM` to the worker config.

- [ ] **Step 1: `browser-runtime.ts` tests (failing)** with fake-indexeddb, a fake `ByteSocket` speaking `fake-cs` frames or a stubbed client, and a stub `LockManager` (`request(name, opts, cb)` honouring `ifAvailable` and `steal`, rejecting the stolen holder's promise with `DOMException('', 'AbortError')`):
  - "follower does not open the store": lock held elsewhere → posts `status elsewhere`; spy `idb.open` saw only `chat-session` (or nothing), never `chat-*-web-*`.
  - "useHere steals and opens": follower gets `useHere` → requests with `steal: true` → opens store fenced → posts `snapshot` then `status connecting`.
  - "lock loss stops without flush": holder's lock promise rejects → store closed before `application.stop()`; posts `status elsewhere`; no write lands after (fake DB write counter unchanged).
  - "deltas only after flush": a `deliver` frame → no `delta` until `store.flush()` resolves; then one `delta` with the message.
  - "burst larger than a page": deliver `CHAT_PAGE * 2 + 5` messages to one conv between two flushes → the deltas together contain every message exactly once, in `seq` order; snapshot-then-deltas equals a fresh `attach` snapshot.
  - "server mismatch": `attach` with a server other than `relayServer` → `status error` "This bridge relays to <relayServer>.", no lock requested.
  - "versionchange reopens": fire `onClosed` while the `chat-session` record exists → `application.storeChanged(false)`, then the store is reopened and `storeChanged(true)` follows.
  - "forget is not undone by reopen": a second runtime (follower) handles `signOut { clearLocal: true }` → the holder's `onClosed` fires, `peek` returns `null`, so the holder stops, releases the lock, posts `status off`, and `idb.open` is never called again for that DB name; `indexedDB.databases()` (fake) no longer lists it.
- [ ] **Step 2: Implement `browser-runtime.ts`** following §4.4 steps 1–7.
  - Lock: `locks.request(name, { ifAvailable: true }, cb)`; `cb(null)` → follower. The holder callback returns a promise kept open until sign-out.
  - Wiring: `createSessionResources({ openStore: () => openIndexedDbStore({ ..., fenced: true }), connect, log, post: mapToStatus, schedule, now })` and `createChatSession`.
  - Deltas: engine `changed(convId)` → after `flush()` → read new history by paging backwards: `readHistory(convId, { limit: CHAT_PAGE })`, then `readHistory(convId, { beforeSeq: <oldest seq read>, limit: CHAT_PAGE })` until a page reaches a `seq` ≤ the last posted seq for that conv, or a page comes back short. Post the messages with `seq` above the last posted seq, in ascending order, plus that conv's outbox entries (outbox entries are how `state` changes such as `pending` → `failed` reach the UI). Outbox keys that vanished and did not come back as sent go in `remove`. If one delta would hold more than `WEB_SESSION_LIMITS.snapshotMessages` messages for a conv, post a fresh `snapshot` for it instead.
  - Attach snapshot: one `readHistory` page per conversation plus outbox, mapped exactly as `src/chat/application/web-session.ts` `snapshot()` maps them.
  - `onClosed`: apply spec gap 7 (`peek` first; reopen only if the record exists).
- [ ] **Step 3: `chat.worker.ts`**: at startup `fetch('/api/config')` → `{ chatServer }` (task 5); queue incoming messages until it resolves; on fetch failure post `status error` "Could not read the bridge config." Then parse each message with `ToWorker.safeParse`, drop invalid ones, and call `createBrowserRuntime({ locks: navigator.locks, idb: indexedDB, keyRange: IDBKeyRange, connect: wsConnect(new URL('/relay', location.origin.replace(/^http/, 'ws')).href), relayServer: chatServer, ... })`.
- [ ] **Step 4:** `pnpm vitest run tests/contract tests/unit/chat`, `pnpm typecheck` (now including `tsconfig.worker.json`), `pnpm lint` → PASS.
- [ ] **Step 5: Commit** `feat(chat): run the chat engine in a browser Worker with a fenced IndexedDB store`.

---

### Task 7: Worker-backed `WebChatApi`, gate UI, `?bridge=node`

**Files:**
- Create: `src/renderer/features/chat/adapters/web/worker-api.ts`, `src/renderer/web/WorkerGate.tsx`
- Modify: `src/renderer/web/main.tsx`
- Test: `tests/component/web-chat-worker.test.tsx`, `tests/web/worker-api.test.ts`

**Interfaces:**
```ts
export interface WorkerChatApi extends WebChatApi {
  onStatus(cb: (s: FromWorker & { type: 'status' }) => void): () => void;
  useHere(): void;
}
export function createWorkerChatApi(worker: Pick<Worker, 'postMessage' | 'addEventListener'>): WorkerChatApi;
```

- [ ] **Step 1: Failing tests** with a fake Worker (an `EventTarget` + `postMessage` spy):
  - `snapshot()` before any worker message resolves `SIGNED_OUT`; after `snapshot` + two `delta`s it equals the snapshot a fresh attach would produce (build the expected one with `createWebSessionApplication` over the same messages).
  - a `delta` that changes an existing key's `state` (`pending` → `failed`) updates that message in place, not as a duplicate.
  - `action({ type: 'send', ... })` posts `{ type: 'action', id }`; a `reply { ok: false, error }` rejects with that message; `ok: true` resolves the current local view.
  - `configure` posts `attach`; `signOut` posts `signOut { clearLocal: false }`.
  - Worker `error` or `messageerror` → `onStatus` gets `error`; `WorkerGate` shows the message and a "Reload" button calling `location.reload` (stubbed).
  - `status elsewhere` → `WorkerGate` shows "Chat is open in another tab" and "Use here" posts `useHere`.
  - Every inbound message is parsed with `FromWorker.safeParse`; invalid ones are ignored.
- [ ] **Step 2:** Implement. The local view stores messages by key per conversation; `snapshot(convId)` applies the same `slice(-(WEB_SESSION_LIMITS.snapshotMessages - pending.length))` rule as `web-session.ts`. `status` updates `state`/`node` in the view.
- [ ] **Step 3:** `main.tsx`: `?bridge=node` → existing `createWebChatApi()` and plain `WebChat`; otherwise `new Worker(new URL('../../chat/web/chat.worker.ts', import.meta.url), { type: 'module' })`, `createWorkerChatApi`, and `<WorkerGate api={...}><WebChat access={createBrowserChatAccess(api)} /></WorkerGate>`.
- [ ] **Step 4:** `pnpm vitest run tests/component tests/web`, `pnpm typecheck`, `pnpm lint`, `pnpm web:build` (check the worker chunk is emitted under `assets/`) → PASS.
- [ ] **Step 5: Commit** `feat(web): drive the browser chat UI from the engine Worker`.

---

### Task 8: Playwright

**Files:**
- Create: `tests/e2e/web-worker-chat.spec.ts`

Each test starts `fakeServer(..., { fanout: true })`, `startWebServer({ chatServer, port: 0, assetsDir })`, and Chromium contexts. Bob's side is a second `fakeServer` client or the Electron app only where already used by `web-chat.spec.ts`; prefer the fake to keep it fast.

- [ ] **Step 1: Reload keeps history and outbox.** Alice sends "one" (delivered), stop `fakeServer`, send "two" (pending), reload → both visible ("two" as `sending…`); restart `fakeServer` with `listen(<same port>)` (`tests/helpers/fake-cs.ts` `listen(port = 0)` accepts a port; if the port is still in `TIME_WAIT`, retry for up to 2 s) → "two" becomes `sent`.
- [ ] **Step 2: Second tab.** New page, same context, same identity → "Chat is open in another tab"; first tab still online. This test checks the UI only; "the follower never opens the DB" is covered by the task 6 Vitest case.
- [ ] **Step 3: "Use here" mid-save.** Tab A queues 20 messages offline; in tab B click "Use here" during the send loop. Tab A shows "elsewhere"; tab B shows all 20 as pending; reconnect → all 20 delivered exactly once (`fakeServer` received count).
- [ ] **Step 4: Long tasks.** Register a `PerformanceObserver({ type: 'longtask' })` on the page, have `fakeServer` deliver 1,000 messages to conv 1, wait for the last to render, and assert all 1,000 are in the view model (not just the last). Record entries over 50 ms as the product-protocol metric `no-longtask-during-writes` (attach to `info`, assert zero).
- [ ] **Step 5:** `pnpm web:build && pnpm exec playwright test tests/e2e/web-worker-chat.spec.ts tests/e2e/web-chat.spec.ts` → PASS. Then full `pnpm e2e` → no new failures vs. task 0.
- [ ] **Step 6: Commit** `test(web): Playwright coverage for the browser engine Worker`.

---

### Task 9: Docs

- [ ] **Step 1:** `docs/architecture.md`, `docs/message-flow.md`: browser sessions run the engine in a Worker and persist to IndexedDB; transport goes through the bridge relay to `DESKFLOW_CHAT_SERVER`; `?bridge=node` is the temporary in-memory path. Record D3's known debt (native WebSocket endpoint in the Go backend) with its removal condition. Note that `pnpm web` now requires `DESKFLOW_CHAT_SERVER` even for `?bridge=node`, and that the page must be opened at the exact printed URL (the relay's Origin check rejects `localhost` vs `127.0.0.1` mismatches).
- [ ] **Step 2:** `AGENTS.md`: runtime-boundary line adds `session-wiring.ts` (portable) and `browser-runtime.ts` (Worker).
- [ ] **Step 3:** `grep -rn "temporary memory\|in memory" docs AGENTS.md` → only `?bridge=node` mentions remain.
- [ ] **Step 4: Commit** `docs: describe the browser engine Worker`.

---

## Done check (spec §1)

| Criterion | Where it is proven |
|---|---|
| 1 Worker behind `WebChatApi`, `WebChat.tsx` unchanged | task 7; `git diff 365224b -- src/renderer/web/WebChat.tsx` empty |
| 2 Reload keeps history and outbox, delivery after reconnect | task 8 step 1 |
| 3 One writer per identity, takeover mid-save loses nothing | task 4 fence; task 6 lock tests; task 8 steps 2–3 |
| 4 `versionchange` reported and reopened (but not after `forget`) | task 3 (Vitest + Chromium); task 6 "versionchange reopens", "forget is not undone by reopen" |
| 5 Relay fixed target, cross-origin rejected | task 5 |
| 6 Desktop unchanged | tasks 1–2 suites; `pnpm e2e`, `typecheck`, `lint`, boundaries |
| 7 Docs | task 9 |
