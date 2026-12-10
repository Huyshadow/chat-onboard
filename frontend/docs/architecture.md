# Chat architecture

The shared messaging path follows clean architecture through plain values, application-owned ports, and concrete adapters. The folders still reflect process ownership so a message remains easy to trace.

```mermaid
flowchart TD
  Composition[Desktop runtime / browser session] --> Protocol[Protocol adapter: chat/adapters/server/engine.ts]
  Composition --> TCP[TCP client and framing]
  Composition --> Persistence[SQLite DAL / temporary browser store]
  Protocol --> Application[Application engine and semantic ports]
  Application --> Domain[Shared chat domain values]
  Persistence --> Domain
  Validation[IPC validation schemas] --> Domain
```

Arrows show source dependencies. At runtime the application calls injected callbacks; it does not import concrete transport or storage implementations.

| Capability | Policy and ports | Adapters and composition |
| --- | --- | --- |
| Ordering, history, acceptance, retry, reads | `src/chat/application/engine/engine.ts`, `chat-engine.ts`; `src/shared/domain/chat-domain.ts` | `chat/adapters/server/engine.ts` (wire translation), `protocol.ts`, `client.ts`, `frame.ts` |
| Persistence outcomes, cursor recovery | `src/chat/application/engine/persistence.ts` | `chat/adapters/storage/dal-store.ts`, `src/db/`, `chat/runtime.ts` |
| Request identity and submission | `src/renderer/features/chat/application/send/message-submission.ts`, `client-id.ts` | `chat/runtime.ts` |
| Attachment queue, retries, cancellation | `src/chat/application/attachments/attachments.ts`, `attachment-ports.ts` | `chat/adapters/media/upload-manager.ts`, `chat/adapters/media/`, native file adapters |
| Worker session operations and replacement | `src/chat/application/session/session.ts`, `session-ports.ts` | `chat/runtime.ts`, `chat/adapters/port/port-server.ts`, `port-protocol.ts`, `port-ops.ts` |
| Desktop sign-in/out, resume, blocked states, reset | `src/main/application/chat-session.ts`, `chat-session-ports.ts`; `src/shared/domain/chat-session-domain.ts` | `main/adapters/ipc/handlers/chat.ts`, `main/adapters/chat/chat-host.ts`, `main/adapters/db/db-host.ts`, `main/adapters/db/key-store.ts`, `main/compose/chat.ts` |
| Attachment admission, dialog exclusion, export decisions | `src/main/application/attachment-actions.ts`, `attachment-action-ports.ts` | native dialogs, source/destination token maps, `main/adapters/media/media-cache.ts`, `main/adapters/chat/chat-media.ts` |
| Settings patch, revision, read-only, failed-save rules | `src/main/application/settings.ts`, `settings-ports.ts`; `src/shared/domain/settings-domain.ts` | `main/adapters/settings/settings-service.ts`, `migrations.ts`, `main/compose/settings.ts` |
| Browser capacity, idempotency, temporary session | `src/chat/application/session/web-session.ts`, `web-session-ports.ts`; `src/shared/domain/chat-view.ts` | `chat/browser-runtime.ts` (reads `WEB_SESSION_LIMITS`), `scripts/web/server.ts` (static assets, loopback) |
| Browser polling, action ordering, request keys, selection | `src/renderer/features/chat/application/access/browser-chat.ts` | `renderer/web/WebChat.tsx`, `renderer/features/chat/adapters/web/worker-api.ts`, `chat-access.ts`; composed in `renderer/web/main.tsx` |
| Renderer history, cache and draft policy | `renderer/features/chat/application/history/conversation.ts`, `drafts.ts`, `history-model.ts`, `chat-access.ts` | hooks `thread/messages/useConversationMessages`, `composer/useDraft` (`presentation/`); `renderer/features/chat/adapters/desktop/desktop-chat-access.ts`; composed in `renderer/main.tsx` |

Source paths are under `src/` unless they start with `scripts/`. Each application folder is process-local: it imports its own modules and the plain shared values it names, so the chat worker, the main process and the renderer never share application code.

Read `chat-domain.ts` → `application/engine/chat-engine.ts` → `application/engine/engine.ts` to understand the rules without Electron, TCP, SQLite or Zod. Then read `chat/adapters/server/engine.ts` for the wire translation. `createEngine` is the actual protocol adapter, not a compatibility barrel. Consumers that need domain or application types import them directly.

The application receives semantic events such as `accepted`, `message`, `history`, and `inbox`. It emits commands such as `send`, `sync`, and `read` through its output port. Frame numbers, snake_case payloads, nullable wire lists and wire attachment names are translated by the protocol adapter. The adapter supplies the protocol history page size, so application pagination has no protocol import.

Persistence callbacks retain their existing guarantees, with one change from the Reaction Framing proposal (send flow, cases 1-3): a new text message is sent beside its state save, not after it, so a send never waits on the disk. A failed save keeps the row in memory, still sending and marked not saved (`ChatEngine.notSaved`, "not saved on this device" on the web bubble), until a later save writes it or its ACK arrives; a crash before then loses only the local copy, and SYNC returns the message if the server stored it. An attachment still waits for its save, because its upload resumes from the saved file path. The desktop renderer draws a text send the same way: the Composer adds a "Sending…" bubble the moment Send is pressed, beside the save and the SEND, instead of waiting for the save, the `changed` event (40 ms in Main, 50 ms in the renderer) and a page read. The conversation coordinator keeps those bubbles apart from the pages (`LocalSends`); a bubble takes its `clientMsgId` from the send's answer and leaves once a page shows that row, pending or sent; a refused send removes it and gives the text back to the Composer. A text whose save failed keeps its bubble until its ACK writes the row. The browser app does the same in its browser chat coordinator: the bubble shows while the send action runs, and the snapshot the action answers with carries the real row. Message appends and cursor transactions remain the DAL's responsibility. The application persistence coordinator captures detached state and applies append/save outcomes; adapters do not mutate engine maps. Upload success/failure ports return durability confirmation, so the attachment coordinator can retry storage separately from HTTP while retaining the hash and completed media outcome. Storage retries are bounded at eight after the initial write; persistent failure holds the queue and reports `persistence_unavailable`, and a later kick/reconnect can retry. Automatic database recovery restores renderer access only for the configuration that actually requested the keyed database open. Session generations guard notifications after asynchronous flushes, and shutdown distinguishes draining writes from proving durability. SQLite remains the durable desktop store; renderer IndexedDB is a cache, and browser sessions use temporary memory.

ESLint enforces the boundaries for every application folder (`src/chat/application`, `src/main/application`, `src/renderer/features/chat/application`) and every plain shared module (`chat-domain`, `chat-view`, `chat-session-domain`, `settings-domain`). An application module may import a sibling or the plain shared values its folder names; frameworks, Node modules, adapters, IPC or HTTP schemas, and another process's application are rejected as imports, whether by import, type-only import, re-export, dynamic import, `import()` type or a path that escapes and re-enters the folder. Plain shared values import only each other, so schemas (`web-chat.ts`, `ipc/`) depend on them and never the reverse; `chat-domain.ts` imports nothing. `tests/unit/extraction/architecture-boundaries.test.ts` runs fixtures through the real configuration. The rules cover imports in `.ts` files only; they do not restrict ambient globals (`process`, `document`) or `.tsx` files, so keep both out of application folders by review.

Existing process rules still apply elsewhere.

New work puts business rules behind application-owned ports and keeps I/O and validation at those boundaries, without adding wrapper layers for naming alone. In the renderer, React components, hooks and pure display helpers (`presentation/shared/model.ts`, `thread/scroll/scroll.ts`, `shared/ui-copy.ts`) live in `presentation/` and are not application code.

Desktop windows receive a direct SQLite worker port from the trusted port broker.
There is no hidden import renderer or alternate database proxy. The broker checks
the active identity/device before attaching, and rebinds ports after worker restart.
Ordinary quit still drains chat persistence before disposing the database.

Current desktop profiles retain SQLite history, queued sends, IDs and drafts when
upgraded from schema v1/v2 to v3. Settings through v5 upgrade to v6 while retaining
identity, server, device and theme. Renderer IndexedDB cache upgrades remain supported.
Old JSON/JSONL history files and IndexedDB-to-SQLite draft imports are no longer
supported; old source files are left untouched, without importing or archiving them.
A profile with an interrupted old import (`ids.migrating`) cannot open or start chat:
it reports a database failure through the existing Try again / Reset chat data UI.
Retry leaves the profile intact. Reset sets the old profile aside and starts fresh;
partially imported history and queued sends are never silently trusted or resumed.

## Folder layout by layer

Every process uses the same vocabulary, so the tree shows which file is a rule, which is a socket and which is wiring. `application/` holds the rules and the ports they own. `adapters/` holds everything that talks to the outside: the chat server, SQLite, Electron, IndexedDB, HTTP. Entry points and composition roots stay at the top of each process because the build and the process model point at them. The renderer adds a third folder, `presentation/`, for React components, hooks and pure display helpers.

```text
src/chat/                      chat worker
  application/                 rules and ports (no I/O)
  adapters/
    server/                    client-core, client, frame, protocol, engine, node-socket, ws-socket (TCP or WebSocket bytes to the chat server)
    port/                      port-ops, port-protocol, port-server  (MessagePort to main)
    storage/                   dal-store (DAL over the port), indexeddb-store, indexeddb-schema, chat-session-store (browser IndexedDB)
    media/                     media client, chunking, upload-manager, attachment-source-registry
  chat-worker.ts               worker entry (forge.config.ts)
  runtime.ts                   composition root (desktop)
  session-wiring.ts            portable wiring shared by both roots (no Node imports)
  browser-runtime.ts           composition root (browser Worker)
  web/chat.worker.ts           browser Worker entry

src/db/                        database worker (no application/: it holds no business rules)
  adapters/
    control/                   control-protocol                      (messages from main)
    sqlite/                    database, schema, queries, drafts, message-search
    crypto/                    aad, crypto
  db-worker.ts                 worker entry (forge.config.ts)
  runtime.ts                   composition root

src/main/                      Electron main process
  application/                 desktop session, attachment and settings policies
  adapters/                    app, chat, db, ipc, lifecycle, logging, media, perf, ports,
                               security, settings, shell, windows, workers
  compose/                     composition modules
  main.ts, startup.ts          entry points

src/renderer/                  window and browser UI
  features/chat/
    application/               access/ history/ directory/ send/ reactions/: policies and ports
    adapters/                  desktop/ and web/ (ChatAccess)
    ports/                     type-only contracts UI and adapters share (desktop access, web auth, Worker chat API)
    presentation/              shell/ conversations/ thread/ composer/ attachments/ reactions/ shared/ (components, their .css, hooks and helpers)
  main.tsx, web/main.tsx       composition roots
  app/, lib/                   app shell and renderer utilities
  lib/reaction-anim/           reaction animation library (core/ engines/ workers/ decorators/ frames/ assets/ bench/), no chat code

src/shared/domain/             plain values every layer may import
```

ESLint enforces the direction of the arrows. `application/` imports only its own modules (a feature folder may import another feature folder of the same application, never out of it) and the plain shared values it names, so it cannot import `adapters/` (the application rules above). An adapter may import its process's application, plain shared values and other adapters, never the runtime or entry that composes it, never another process's code where a rule names it (`src/chat` and `src/db` adapters reject `main`, `renderer`, `preload` and each other; `src/main` adapters reject the renderer, preload, `compose/`, `main.ts` and `startup.ts`), and in the renderer never `presentation/`. Renderer UI code (`presentation/`, `app/`, `web/` except `web/main.tsx`) never imports an adapter: the entries inject them and UI names their types from `features/chat/ports/`, which imports neither side. `lib/reaction-anim/` never imports the chat feature. The renderer adapter rule repeats the Node and Electron ban because a later `no-restricted-imports` entry replaces an earlier one for the same file. Fixtures in `tests/unit/extraction/architecture-boundaries.test.ts` lint real adapter paths, and the repository check lints every adapter folder.

Known cross-process imports that these rules do not forbid, left as they were before the folders moved: `src/main` adapters import chat's `adapters/port/port-protocol` (`chat/chat-host.ts`, `ipc/handlers/chat.ts`), chat's media code (`adapters/media/media-api`, `base-url` and `chunks`, from `chat/chat-media.ts`, `ipc/handlers/chat.ts`, `media/media-cache.ts` and `media/media-protocol.ts`) and the db worker's `adapters/control/control-protocol` (`db/db-host.ts`). The first group is each worker's message contract and shared media code living inside an adapter folder. Moving them to `src/shared/` or a per-process contract folder would remove the cross-process path, and is a separate change because it changes who owns the code.

## Desktop session, attachment and settings policies

`src/main/application/` holds the main-process policies as plain modules: `chat-session.ts` (configure, resume, reset, blocked-state precedence, database-port publication), `attachment-actions.ts` (attach and save, one dialog at a time) and `settings.ts` (merge, revision, failed-save semantics). Each takes owned ports (`*-ports.ts`) and imports only plain values from `src/shared/domain/`. `adapters/ipc/handlers/chat.ts` and `adapters/settings/settings-service.ts` stay the adapters: they hold the hosts, key store, paths, dialogs, Zod parsing and the mapping of plain failures to channel errors.

## Browser bridge and renderer policies

The browser runs the chat engine in a Worker. `src/chat/web/chat.worker.ts` is the only file that touches the Worker global: it parses `ToWorker` messages and builds the dependencies. `src/chat/browser-runtime.ts` is that Worker's composition root: it takes the Web Lock and writer epoch for the identity, opens the fenced IndexedDB store (`openIndexedDbStore`), calls the portable `session-wiring.ts` that desktop `runtime.ts` also calls, and posts `snapshot`, `delta`, `status` and `reply` messages (`src/shared/web-worker-protocol.ts`). Transport is a `ByteSocket` over WebSocket (`adapters/server/ws-socket.ts`) to the bridge's `/relay`, which `scripts/web/relay.ts` copies to the single `DESKFLOW_CHAT_SERVER`. On the page, `createWorkerChatApi` implements `WebChatApi` over that protocol and `WorkerGate` handles the "elsewhere" and Worker-error states, so `WebChat.tsx` is unchanged. The Worker bundle imports no Node module; `tests/unit/chat/browser-bundle.test.ts` builds it and fails if one comes back.

Known debt (D3): the browser engine still depends on the Node relay for transport. It goes when the Go backend gains a native WebSocket endpoint; `cache-db.ts` goes with piece 4. `pnpm web` requires `DESKFLOW_CHAT_SERVER`, and the page must be opened at the exact URL it prints: the relay's Origin check rejects a `localhost` versus `127.0.0.1` mismatch.

In the renderer, access is injected at the entry points. `renderer/main.tsx` builds `createDesktopChatAccess(desktop)` (history, read marking, cache, search and the preload chat API); `renderer/web/main.tsx` builds `createBrowserChatAccess(...)` (a snapshot and the configure, signOut, send and retry actions only). `ChatAccess` is a union discriminated by `kind`, and the browser never receives a desktop-only capability. Coordinators own the asynchronous policy and hooks keep only React state, visibility and scroll refs: the conversation coordinator (cache-first paint, 50 ms coalescing, newest-load-wins, visible-only reads, load-older races), the draft coordinator (300 ms debounce, typing before load, unmount flush) and the browser coordinator (poll versus action epochs, stable request keys across uncertain sends, selection fallback).

## Infrastructure inventory

These capabilities are adapters. They have no business-policy module of their own; the table names where each is composed and which application ports it implements or invokes.

| Capability | Implementation | Composition root | Application ports implemented or invoked |
| --- | --- | --- | --- |
| DB runtime and storage | `src/db/adapters/` (`sqlite/` SQL, transactions, search, drafts; `crypto/` encryption; `control/` main-to-worker messages), `main/adapters/db/db-host.ts`, `spawn-db.ts` | `main/compose/chat.ts` | Implements the persistence callbacks and database-open outcomes used by `chat/application/engine/persistence.ts` and `main/application/chat-session-ports.ts` |
| Key storage | `main/adapters/db/key-store.ts` | `main/compose/chat.ts` | Implements the key port of `chat-session-ports.ts` |
| Preload and MessagePort clients | `src/preload/preload.ts`, `chat/adapters/port/port-server.ts`, `port-protocol.ts`, `port-ops.ts`, `main/adapters/ports/port-broker.ts` | `main/compose/chat.ts`, `chat/runtime.ts` | Dispatch commands into the session that `chat/runtime.ts` builds from `chat/application/session/session.ts`; the broker checks identity and device before attaching |
| Media cache and protocol | `main/adapters/media/`, `main/adapters/chat/chat-media.ts`, `chat/adapters/media/` | `main/compose/chat.ts`, `chat/runtime.ts` | Implement the source, destination and export ports of `attachment-action-ports.ts` and the attachment ports of `chat/application/attachments/attachment-ports.ts` |
| Migration I/O | `main/adapters/settings/migrations.ts` and the DB schema upgrades in `src/db/` | `main/compose/settings.ts`, `main/compose/chat.ts` | Settings migration feeds `main/application/settings-ports.ts`; the old history and draft import was removed and an interrupted one reports a database failure |
| Security and windows | `main/adapters/security/`, `main/adapters/windows/`, `main/adapters/lifecycle/` | `main/compose/security.ts`, `windows.ts`, `main/startup.ts` | None: navigation, permissions, CSP, quit flush and window recovery are platform policy outside the chat use cases |
| Worker supervision | `main/adapters/workers/spawn-utility.ts`, `main/adapters/chat/spawn-chat.ts`, `chat-host.ts` | `main/compose/chat.ts` | Implements the host lifecycle ports of `chat-session-ports.ts` |
| IPC validation | `src/shared/ipc/`, `main/adapters/ipc/` | `main/compose/ipc.ts` | Parses with Zod and maps plain failures to channel errors in front of every application module |

The sections above describe the structure; `docs/verification-clean-architecture.md` records which checks were actually run and which were not.


## Import paths

Import modules directly, keeping sibling and one-parent paths relative. For deeper
module paths use `@chat/`, `@db/`, `@main/`, `@platform/`, `@preload/`,
`@renderer/` or `@shared/`, each pointing to the matching `src/` folder. For example,
`import type { Logger } from '@platform/logger'` names the source without counting
parent folders. These aliases do not create public barrels or change dependency ownership.

`tsconfig.base.json` defines the mapping. `vite.paths.config.ts` reads that mapping
for all Vite builds and Vitest configurations, including the renderer search worker.
ESLint checks both relative paths and aliases; application modules still import only
siblings and their allowed plain shared values. Resource URLs remain relative so
Vite and Electron can resolve assets and worker entry points correctly.
