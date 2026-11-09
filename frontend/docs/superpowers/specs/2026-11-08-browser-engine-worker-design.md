# Browser chat engine in a Worker, backed by IndexedDB (piece 3a)

Date: 2026-11-08. Status: revised after review (2026-11-09).
Base: `main` `1204d58`. Suggested branch: `feat/browser-engine-worker`.
Builds on piece 2a (`2026-11-06-browser-indexeddb-store-design.md`, merged in PR #34).

## 1. Goal and success criteria

Run the real chat engine in the browser and persist through `openIndexedDbStore`, the way desktop persists through the SQLite DAL, so a reload keeps history and the queued outbox.

Done when:

1. The engine runs in a dedicated Worker; the UI talks to it through the existing `WebChatApi` seam, so `WebChat.tsx` is unchanged.
2. History and the outbox survive a page reload, and a queued message is delivered after reconnect (Playwright).
3. Two tabs on one identity: only the lock holder writes; the other tab shows "chat is open in another tab" and nothing is clobbered, including when "use here" takes over while the old tab is mid-save (Playwright, two contexts).
4. A `versionchange` on the store is reported to the engine and the store is reopened (Vitest, fake-indexeddb, plus one Chromium case).
5. The relay only reaches the configured chat server and rejects cross-origin upgrades (relay unit tests).
6. Desktop behaviour is unchanged: existing runtime and session suites, `pnpm e2e`, `pnpm typecheck`, `pnpm lint` and the architecture-boundaries test stay green.
7. Docs no longer say browser sessions use temporary memory (unless `?bridge=node`).

## 2. Decisions

| # | Decision |
|---|---|
| D1 | Engine runs in a dedicated Worker per tab. A Web Lock `chat:${user}@${server}` gives one writer per identity. |
| D2 | A tab without the lock is passive, never opens the chat DB, and shows "elsewhere" with a "use here" action (no cross-tab read protocol in 3a). "Use here" steals the lock; writes are fenced by a writer epoch (see 4.4). |
| D3 | The browser reaches the server through a loopback WebSocket-to-TCP byte relay in `scripts/web`. No Go backend change. The engine gets a `ByteSocket` port. Known debt: the browser engine still needs the Node bridge for transport; a native WebSocket endpoint in the Go backend is the follow-up that removes it (owner and piece to be named before piece 4). |
| D4 | The Node engine and `/api/chat` polling stay behind `?bridge=node` for one release. Removal is piece 4, with `cache-db.ts`, once the 3a Playwright suite is green and `?bridge=node` has not been needed for a release. |
| D8 | The Worker pushes deltas (new or changed messages, outbox changes) after each flush, not a full snapshot. A full snapshot is sent once on attach, one page of history per conversation. |
| D5 | Text only. Attachments (Blob upload, media relay, streaming SHA-256) are a later piece. |
| D6 | Portable wiring is extracted from `runtime.ts` into `src/chat/session-wiring.ts` (no Node imports). Desktop `runtime.ts` and a new `browser-runtime.ts` both call it. |
| D7 | `window.__reactionHarness` is NOT in 3a. The product has no reaction or frame protocol; it needs the 2b event cursor, frame fields and outbox `kind`. Order: 3a, then 2b, then 3b (harness and KR1 browser checks). |

## 3. Repo facts this rests on (checked on `7f84ed0`, rechecked on `1204d58`)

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
1. Acquire the Web Lock; followers post `{ type: 'status', state: 'elsewhere' }` and do not open the chat DB. "Use here" requests the lock with `steal: true`.
2. `openChatSessionStore().resolve(user, server)` gives `{ deviceId, dbName }`.
3. `openIndexedDbStore({ dbName, sources: createBlobSourceRegistry() })`.
4. On acquiring the lock, increment `meta.writerEpoch` and keep the value. Every `savePage` transaction reads `writerEpoch` first and aborts if it no longer matches, so a late save from a stolen tab cannot clear the new holder's outbox.
5. When the lock is lost (the held-lock promise rejects with `AbortError`), stop the session without flushing, close the DB and post `{ type: 'status', state: 'elsewhere' }`.
6. Reuse `createChatSession` for retries, stop and flush.
7. Deltas are posted only after `store.flush()` (same rule as `runtime.ts`), so the UI never expects to read its own queued writes.

### 4.5 UI wiring
`createWorkerChatApi()` implements `WebChatApi` over `postMessage`. `renderer/web/main.tsx` picks it, or the Node bridge when `?bridge=node`. It keeps a local view built from the attach snapshot (`readHistory` plus outbox, read inside the worker) and the deltas that follow (D8), so `snapshot()` is answered without a round trip.

Messages are a typed union in `web/worker-protocol.ts`, shared by both sides:
- UI → Worker: `attach { user, server }`, `action { ... }` (the existing `WebChatApi` actions), `useHere`, `signOut { clearLocal }`.
- Worker → UI: `snapshot`, `delta`, `status { state: 'connecting' | 'online' | 'offline' | 'elsewhere' | 'error', message? }`.

If the Worker throws or terminates (`error` / `messageerror` event), the UI shows `error` with a reload action; it does not restart the Worker silently, since the lock and epoch must be reacquired.

### 4.6 Relay in `scripts/web/server.ts`
`/relay` upgrades to WebSocket and passes raw bytes to TCP. The target is not taken from the client: the relay connects only to the chat server the bridge was started with (`ChatServer.parse` on the server side), so the page cannot reach other local ports.
- Check `Origin` and `Host` on the `upgrade` request itself. Browsers apply no same-origin policy to WebSockets, and the existing checks in `server.ts` cover HTTP routes only.
- Size limits per message. Backpressure both ways: pause the TCP socket while `ws.bufferedAmount` is above a high-water mark, and stop reading the WebSocket while `socket.write` returns `false`.
- WebSocket messages do not line up with frame boundaries; the streaming frame decoder (`frame.ts` buffer) already handles split and merged frames, and a test pins that.
- Add the bridge origin to CSP `connect-src` (`ws:`).

### 4.7 Sign-out
Flush, close the store, release the lock. Call `forget` only when the user asks to clear local data. Followers never hold a connection to the chat DB (D2), so `deleteDatabase` is only blocked by stray connections; the bounded wait from 4.3 reports that case.

## 5. Tasks

1. Frame and `ByteSocket` port (no behaviour change). Tests: existing chat-client/frame suites, `pnpm test:transport`, golden bytes.
2. Extract `session-wiring.ts`. Tests: existing runtime and session suites, boundaries test.
3. Store close signal and bounded `forget`. Tests: IndexedDB-only Vitest cases, one Chromium case.
4. Browser composition root and Worker (lock, writer epoch, session store, store, `createChatSession`, WS socket, delta posting). Tests: Vitest with fake-indexeddb, fake `ByteSocket`, stubbed `navigator.locks`; a save with a stale epoch aborts and leaves the outbox intact; lock loss stops the session and closes the DB.
5. WS-to-TCP relay and CSP. Tests: relay round-trip against `tests/helpers/chat-model-server`; the target is fixed server-side (a client-supplied port is ignored or rejected); cross-origin upgrades rejected; split and merged frames decode; backpressure pauses the TCP socket.
6. Worker-backed `WebChatApi`, worker protocol types, crash handling and `?bridge=node` fallback. Tests: `WebChat` component tests, snapshot plus deltas equals a fresh snapshot, `pnpm web:build`.
7. Playwright: send, reload, outbox survives, then delivery; second tab shows "elsewhere"; "use here" while the first tab is mid-save loses no queued message; long-task observer during 1,000 received messages recorded as a product-protocol `no-longtask-during-writes`.
8. Docs: `architecture.md`, `message-flow.md`, `AGENTS.md` runtime-boundary line.

## 6. Risks

| Risk | Test |
|---|---|
| Two tabs clobber each other | Playwright two-context test (task 7) |
| "Use here" steal races an in-flight save | Writer epoch check in `savePage` (task 4); Playwright mid-save takeover (task 7) |
| Full snapshots over `postMessage` grow with history and block the main thread | Deltas after attach (D8); long-task observer (task 7) |
| Worker crashes and the UI looks frozen | Component test: `error` status shown with reload action (task 6) |
| Store closes silently after a version change | Vitest: fire `versionchange`, expect `storeChanged(false)` and reopen (task 3) |
| UI reads stale history | Worker unit test: `changed` only after flush (task 4) |
| Frame refactor changes wire bytes | Golden tests on `encodeFrame` (task 1) |
| Relay becomes an open local proxy | Fixed server-side target and upgrade Origin check; relay unit tests (task 5) |
| Desktop regression | Existing runtime suites plus `pnpm e2e` |

## 7. Out of scope

- 2b: event cursor, frame fields, outbox `kind`, 200-per-conversation bound, SQLite migration.
- 3b: `window.__reactionHarness`, coalescing, KR1 browser checks (needs 2b and a reaction protocol).
- Attachments and the media relay.
- Removing `cache-db.ts` and the Node engine path (piece 4).
- Multi-tab read-only followers and SharedWorker.
