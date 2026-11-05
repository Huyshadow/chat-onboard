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
| Ordering, history, acceptance, retry, reads | `src/chat/application/engine.ts`, `chat-engine.ts`; `src/shared/domain/chat-domain.ts` | `chat/adapters/server/engine.ts` (wire translation), `protocol.ts`, `client.ts`, `frame.ts` |
| Persistence outcomes, cursor recovery | `src/chat/application/persistence.ts` | `chat/adapters/storage/dal-store.ts`, `src/db/`, `chat/runtime.ts` |
| Request identity and submission | `src/chat/application/message-submission.ts`, `client-id.ts` | `chat/runtime.ts`, `scripts/web/session.ts` |
| Attachment queue, retries, cancellation | `src/chat/application/attachments.ts`, `attachment-ports.ts` | `chat/adapters/media/upload-manager.ts`, `chat/adapters/media/`, native file adapters |
| Worker session operations and replacement | `src/chat/application/session.ts`, `session-ports.ts` | `chat/runtime.ts`, `chat/adapters/port/port-server.ts`, `port-protocol.ts`, `port-ops.ts` |
| Desktop sign-in/out, resume, blocked states, reset | `src/main/application/chat-session.ts`, `chat-session-ports.ts`; `src/shared/domain/chat-session-domain.ts` | `main/adapters/ipc/handlers/chat.ts`, `main/adapters/chat/chat-host.ts`, `main/adapters/db/db-host.ts`, `main/adapters/db/key-store.ts`, `main/compose/chat.ts` |
| Attachment admission, dialog exclusion, export decisions | `src/main/application/attachment-actions.ts`, `attachment-action-ports.ts` | native dialogs, source/destination token maps, `main/adapters/media/media-cache.ts`, `main/adapters/chat/chat-media.ts` |
| Settings patch, revision, read-only, failed-save rules | `src/main/application/settings.ts`, `settings-ports.ts`; `src/shared/domain/settings-domain.ts` | `main/adapters/settings/settings-service.ts`, `migrations.ts`, `main/compose/settings.ts` |
| Browser capacity, idempotency, temporary session | `src/chat/application/web-session.ts`, `web-session-ports.ts`; `src/shared/domain/chat-view.ts` | `scripts/web/session.ts` (transport and engine wiring), `server.ts` (cookies, HTTP, loopback), `actions.ts` (validation) |
| Browser polling, action ordering, request keys, selection | `src/renderer/features/chat/application/browser-chat.ts` | `renderer/web/WebChat.tsx`, `renderer/features/chat/adapters/web/api.ts`, `chat-access.ts`; composed in `renderer/web/main.tsx` |
| Renderer history, cache and draft policy | `renderer/features/chat/application/conversation.ts`, `drafts.ts`, `history-model.ts`, `chat-access.ts` | hooks `useConversationMessages`, `useDraft`, `useChatCache` (`presentation/hooks/`); `renderer/features/chat/adapters/desktop/desktop-chat-access.ts`; composed in `renderer/main.tsx` |

Source paths are under `src/` unless they start with `scripts/`. Each application folder is process-local: it imports its own modules and the plain shared values it names, so the chat worker, the main process and the renderer never share application code.

Read `chat-domain.ts` → `application/chat-engine.ts` → `application/engine.ts` to understand the rules without Electron, TCP, SQLite or Zod. Then read `chat/adapters/server/engine.ts` for the wire translation. `createEngine` is the actual protocol adapter, not a compatibility barrel. Consumers that need domain or application types import them directly.

The application receives semantic events such as `accepted`, `message`, `history`, and `inbox`. It emits commands such as `send`, `sync`, and `read` through its output port. Frame numbers, snake_case payloads, nullable wire lists and wire attachment names are translated by the protocol adapter. The adapter supplies the protocol history page size, so application pagination has no protocol import.

Persistence callbacks retain their existing guarantees: a new queued send waits for its state save; message appends and cursor transactions remain the DAL's responsibility. The application persistence coordinator captures detached state and applies append/save outcomes; adapters do not mutate engine maps. Upload success/failure ports return durability confirmation, so the attachment coordinator can retry storage separately from HTTP while retaining the hash and completed media outcome. Storage retries are bounded at eight after the initial write; persistent failure holds the queue and reports `persistence_unavailable`, and a later kick/reconnect can retry. Automatic database recovery restores renderer access only for the configuration that actually requested the keyed database open. Session generations guard notifications after asynchronous flushes, and shutdown distinguishes draining writes from proving durability. SQLite remains the durable desktop store; renderer IndexedDB is a cache, and browser sessions use temporary memory.

ESLint enforces the boundaries for every application folder (`src/chat/application`, `src/main/application`, `src/renderer/features/chat/application`) and every plain shared module (`chat-domain`, `chat-view`, `chat-session-domain`, `settings-domain`). An application module may import a sibling or the plain shared values its folder names; frameworks, Node modules, adapters, IPC or HTTP schemas, and another process's application are rejected as imports, whether by import, type-only import, re-export, dynamic import, `import()` type or a path that escapes and re-enters the folder. Plain shared values import only each other, so schemas (`web-chat.ts`, `ipc/`) depend on them and never the reverse; `chat-domain.ts` imports nothing. `tests/unit/extraction/architecture-boundaries.test.ts` runs fixtures through the real configuration. The rules cover imports in `.ts` files only; they do not restrict ambient globals (`process`, `document`) or `.tsx` files, so keep both out of application folders by review.

Existing process rules still apply elsewhere.

New work puts business rules behind application-owned ports and keeps I/O and validation at those boundaries, without adding wrapper layers for naming alone. In the renderer, React components, hooks and pure display helpers (`presentation/utils/model.ts`, `scroll.ts`, `ui-copy.ts`) live in `presentation/` and are not application code.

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

## Desktop session, attachment and settings policies

`src/main/application/` holds the main-process policies as plain modules: `chat-session.ts` (configure, resume, reset, blocked-state precedence, database-port publication), `attachment-actions.ts` (attach and save, one dialog at a time) and `settings.ts` (merge, revision, failed-save semantics). Each takes owned ports (`*-ports.ts`) and imports only plain values from `src/shared/domain/`. `adapters/ipc/handlers/chat.ts` and `adapters/settings/settings-service.ts` stay the adapters: they hold the hosts, key store, paths, dialogs, Zod parsing and the mapping of plain failures to channel errors.

## Browser bridge and renderer policies

`scripts/web/` is a Node host of chat application modules, not a dependency available to main or renderer application code. `createWebChatSession` validates input, owns the TCP client and wires the existing engine into `createWebSessionApplication`, which holds the temporary session's rules: one id per request key, a changed payload under a used key is refused, 200 outbox entries (failed ones count), 1000 request keys, 2000 retained messages, and snapshots of at most 200 conversations and 300 messages. Cookies, loopback mapping, device ids and sockets stay in the adapter. Browser sessions are temporary memory and die with the bridge; they do not use desktop durable submission.

In the renderer, access is injected at the entry points. `renderer/main.tsx` builds `createDesktopChatAccess(desktop)` (history, read marking, cache, search and the preload chat API); `renderer/web/main.tsx` builds `createBrowserChatAccess(...)` (a snapshot and the configure, signOut, send and retry actions only). `ChatAccess` is a union discriminated by `kind`, and the browser never receives a desktop-only capability. Coordinators own the asynchronous policy and hooks keep only React state, visibility and scroll refs: the conversation coordinator (cache-first paint, 50 ms coalescing, newest-load-wins, visible-only reads, load-older races), the draft coordinator (300 ms debounce, typing before load, unmount flush) and the browser coordinator (poll versus action epochs, stable request keys across uncertain sends, selection fallback).

## Infrastructure inventory

These capabilities are adapters. They have no business-policy module of their own; the table names where each is composed and which application ports it implements or invokes.

| Capability | Implementation | Composition root | Application ports implemented or invoked |
| --- | --- | --- | --- |
| DB runtime and storage | `src/db/adapters/` (`sqlite/` SQL, transactions, search, drafts; `crypto/` encryption; `control/` main-to-worker messages), `main/adapters/db/db-host.ts`, `spawn-db.ts` | `main/compose/chat.ts` | Implements the persistence callbacks and database-open outcomes used by `chat/application/persistence.ts` and `main/application/chat-session-ports.ts` |
| Key storage | `main/adapters/db/key-store.ts` | `main/compose/chat.ts` | Implements the key port of `chat-session-ports.ts` |
| Preload and MessagePort clients | `src/preload/preload.ts`, `chat/adapters/port/port-server.ts`, `port-protocol.ts`, `port-ops.ts`, `main/adapters/ports/port-broker.ts` | `main/compose/chat.ts`, `chat/runtime.ts` | Dispatch commands into the session that `chat/runtime.ts` builds from `chat/application/session.ts`; the broker checks identity and device before attaching |
| Media cache and protocol | `main/adapters/media/`, `main/adapters/chat/chat-media.ts`, `chat/adapters/media/` | `main/compose/chat.ts`, `chat/runtime.ts` | Implement the source, destination and export ports of `attachment-action-ports.ts` and the attachment ports of `chat/application/attachment-ports.ts` |
| Migration I/O | `main/adapters/settings/migrations.ts` and the DB schema upgrades in `src/db/` | `main/compose/settings.ts`, `main/compose/chat.ts` | Settings migration feeds `main/application/settings-ports.ts`; the old history and draft import was removed and an interrupted one reports a database failure |
| Security and windows | `main/adapters/security/`, `main/adapters/windows/`, `main/adapters/lifecycle/` | `main/compose/security.ts`, `windows.ts`, `main/startup.ts` | None: navigation, permissions, CSP, quit flush and window recovery are platform policy outside the chat use cases |
| Worker supervision | `main/adapters/workers/spawn-utility.ts`, `main/adapters/chat/spawn-chat.ts`, `chat-host.ts` | `main/compose/chat.ts` | Implements the host lifecycle ports of `chat-session-ports.ts` |
| IPC validation | `src/shared/ipc/`, `main/adapters/ipc/` | `main/compose/ipc.ts` | Parses with Zod and maps plain failures to channel errors in front of every application module |

The sections above describe the structure; `docs/verification-clean-architecture.md` records which checks were actually run and which were not.
