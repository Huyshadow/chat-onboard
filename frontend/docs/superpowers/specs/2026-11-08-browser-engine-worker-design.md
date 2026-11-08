# Browser chat engine in a Worker, backed by IndexedDB (piece 3a)

Date: 2026-11-08. Status: draft from brainstorm, awaiting review.
Base: `main` `7f84ed0`. Suggested branch: `feat/browser-engine-worker`.
Builds on piece 2a (`2026-11-06-browser-indexeddb-store-design.md`, merged in PR #34).

## 1. Goal and success criteria

Run the real chat engine in the browser and persist through `openIndexedDbStore`, the way desktop persists through the SQLite DAL, so a reload keeps history and the queued outbox.

Done when:

1. The engine runs in a dedicated Worker; the UI talks to it through the existing `WebChatApi` seam, so `WebChat.tsx` is unchanged.
2. History and the outbox survive a page reload, and a queued message is delivered after reconnect (Playwright).
3. Two tabs on one identity: only the lock holder writes; the other tab shows "chat is open in another tab" and nothing is clobbered (Playwright, two contexts).
4. A `versionchange` on the store is reported to the engine and the store is reopened (Vitest, fake-indexeddb).
5. Desktop behaviour is unchanged: existing runtime and session suites, `pnpm e2e`, `pnpm typecheck`, `pnpm lint` and the architecture-boundaries test stay green.
6. Docs no longer say browser sessions use temporary memory (unless `?bridge=node`).

## 2. Decisions

| # | Decision |
|---|---|
| D1 | Engine runs in a dedicated Worker per tab. A Web Lock `chat:${user}@${server}` gives one writer per identity. |
| D2 | A tab without the lock is passive and shows "elsewhere" with a "use here" action (no cross-tab read protocol in 3a). |
| D3 | The browser reaches the server through a loopback WebSocket-to-TCP byte relay in `scripts/web`. No Go backend change. The engine gets a `ByteSocket` port. |
| D4 | The Node engine and `/api/chat` polling stay behind `?bridge=node` for one release. Removal is piece 4, with `cache-db.ts`. |
| D5 | Text only. Attachments (Blob upload, media relay, streaming SHA-256) are a later piece. |
| D6 | Portable wiring is extracted from `runtime.ts` into `src/chat/session-wiring.ts` (no Node imports). Desktop `runtime.ts` and a new `browser-runtime.ts` both call it. |
| D7 | `window.__reactionHarness` is NOT in 3a. The product has no reaction or frame protocol; it needs the 2b event cursor, frame fields and outbox `kind`. Order: 3a, then 2b, then 3b (harness and KR1 browser checks). |

## 3. Repo facts this rests on (checked on `7f84ed0`)

- Store picker: `src/chat/runtime.ts:75` (`deps.openStore ?? openChatPersistence(dal, log, sources)`), signature `runtime.ts:35` takes `(dal: PortClient, sources: AttachmentSourceRegistry)`.
- Node ties: `runtime.ts:1` imports `node:fs/promises`; `adapters/server/client.ts` uses `node:net`; `adapters/server/frame.ts` uses `Buffer`; `adapters/media/read-chunks.ts` (fs, crypto). `application/*` is Node-free and ESLint-enforced.
- Backend serves chat over raw TCP only (`backend/cmd/chat/cs.go`, `net.Listen("tcp")`); no WebSocket, no CORS. Media is loopback-only with an `X-Chat-User` header.
- Web bridge today: `scripts/web/session.ts` runs the engine in Node with `persistState: () => {}` and Map memory; UI is `renderer/web/main.tsx` over HTTP polling (`adapters/web/api.ts`, `WebChatApi { snapshot, action }`).
- Store behaviour: on `versionchange` the store closes with no signal; `save` calls `outbox.clear()`; `readHistory` does not wait for queued writes; `forget()` can hang when blocked. A hook for the missing signal exists: `application.storeChanged(false)` (`session.ts`, used by `runtime.ts`), retried with backoff.

## 4. Units

### 4.1 `adapters/server/socket.ts` and `frame.ts`
`ByteSocket = { write(u8), destroy(), on('connect'|'data'|'close'|'error', cb) }`. `frame.ts` moves from `Buffer` to `Uint8Array`/`DataView`. `client.ts` depends on `ByteSocket`. Node adapter wraps `net.Socket`; browser adapter `ws-socket.ts` wraps `WebSocket` (`binaryType = 'arraybuffer'`). Golden tests pin the encoded bytes.

### 4.2 `session-wiring.ts`
`createSessionResources(deps)` with `openStore()`, `connect(host, port): ByteSocket`, optional `attachments` (absent means text only), `log`, `post`, `schedule`, `now`. `runtime.ts` keeps its public `ChatRuntimeDeps` and adapts it; the SQLite-shaped `openStore(dal, sources)` is curried inside `runtime.ts`.

### 4.3 Store signals
`IndexedDbStore.onClosed(cb)` fires from `onversionchange`; the worker maps it to `storeChanged(false)` and reopens. `forget()` gets an `onblocked` handler and a bounded wait that reports an error.

### 4.4 `browser-runtime.ts` and `web/chat.worker.ts`
1. Acquire the Web Lock; followers post `{ type: 'status', state: 'elsewhere' }`.
2. `openChatSessionStore().resolve(user, server)` gives `{ deviceId, dbName }`.
3. `openIndexedDbStore({ dbName, sources: createBlobSourceRegistry() })`.
4. Reuse `createChatSession` for retries, stop and flush.
5. `changed` is posted only after `store.flush()` (same rule as `runtime.ts`), so the UI never expects to read its own queued writes.

### 4.5 UI wiring
`createWorkerChatApi()` implements `WebChatApi` over `postMessage`. `renderer/web/main.tsx` picks it, or the Node bridge when `?bridge=node`. Snapshot = `readHistory` plus outbox entries, read inside the worker.

### 4.6 Relay in `scripts/web/server.ts`
`/relay?host=&port=` upgrades to WebSocket and passes raw bytes to TCP. Keep loopback-only targets (`ChatServer.parse`), Origin/Host checks and size limits. Add the bridge origin to CSP `connect-src` (`ws:`).

### 4.7 Sign-out
Flush, close the store, release the lock. Call `forget` only when the user asks to clear local data.

## 5. Tasks

1. Frame and `ByteSocket` port (no behaviour change). Tests: existing chat-client/frame suites, `pnpm test:transport`, golden bytes.
2. Extract `session-wiring.ts`. Tests: existing runtime and session suites, boundaries test.
3. Store close signal and bounded `forget`. Tests: IndexedDB-only Vitest cases, one Chromium case.
4. Browser composition root and Worker (lock, session store, store, `createChatSession`, WS socket). Tests: Vitest with fake-indexeddb, fake `ByteSocket`, stubbed `navigator.locks`.
5. WS-to-TCP relay and CSP. Tests: relay round-trip against `tests/helpers/chat-model-server`; reject non-loopback targets and cross-origin requests.
6. Worker-backed `WebChatApi` and `?bridge=node` fallback. Tests: `WebChat` component tests, `pnpm web:build`.
7. Playwright: send, reload, outbox survives, then delivery; second tab shows "elsewhere"; long-task observer during 1,000 received messages recorded as a product-protocol `no-longtask-during-writes`.
8. Docs: `architecture.md`, `message-flow.md`, `AGENTS.md` runtime-boundary line.

## 6. Risks

| Risk | Test |
|---|---|
| Two tabs clobber each other | Playwright two-context test (task 7) |
| Store closes silently after a version change | Vitest: fire `versionchange`, expect `storeChanged(false)` and reopen (task 3) |
| UI reads stale history | Worker unit test: `changed` only after flush (task 4) |
| Frame refactor changes wire bytes | Golden tests on `encodeFrame` (task 1) |
| Relay becomes an open local proxy | Relay unit tests (task 5) |
| Desktop regression | Existing runtime suites plus `pnpm e2e` |

## 7. Out of scope

- 2b: event cursor, frame fields, outbox `kind`, 200-per-conversation bound, SQLite migration.
- 3b: `window.__reactionHarness`, coalescing, KR1 browser checks (needs 2b and a reaction protocol).
- Attachments and the media relay.
- Removing `cache-db.ts` and the Node engine path (piece 4).
- Multi-tab read-only followers and SharedWorker.
