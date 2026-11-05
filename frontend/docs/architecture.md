# Chat architecture

The shared messaging path follows clean architecture through plain values, application-owned ports, and concrete adapters. The folders still reflect process ownership so a message remains easy to trace.

```mermaid
flowchart TD
  Composition[Desktop runtime / browser session] --> Protocol[Protocol adapter: chat/engine.ts]
  Composition --> TCP[TCP client and framing]
  Composition --> Persistence[SQLite DAL / temporary browser store]
  Protocol --> Application[Application engine and semantic ports]
  Application --> Domain[Shared chat domain values]
  Persistence --> Domain
  Validation[IPC validation schemas] --> Domain
```

Arrows show source dependencies. At runtime the application calls injected callbacks; it does not import concrete transport or storage implementations.

| Responsibility | Source | Dependencies |
| --- | --- | --- |
| Conversation, message, attachment and outbox values | `src/shared/chat-domain.ts` | None |
| Catch-up, queue ordering, ACK acceptance, deduplication, read and retry rules | `src/chat/application/engine.ts` | Domain, application ports and pure backoff |
| Input events, output commands, persistence and notification callbacks | `src/chat/application/chat-engine.ts` | Domain |
| Validated frames to events; commands to protocol payloads | `src/chat/engine.ts` | Application and wire protocol |
| Socket lifecycle, heartbeat and framing | `src/chat/client.ts`, `frame.ts`, `protocol.ts` | Node TCP and boundary validation |
| Durable outbox and transactional message appends | `src/chat/dal-store.ts`, `src/db/` | MessagePort DAL and SQLite |
| Worker command dispatch, availability, store retries and replacement | `src/chat/application/session.ts`, `session-ports.ts` | Submission, attachment and lifecycle ports |
| Session composition | `src/chat/runtime.ts`, `scripts/web/session.ts` | Concrete adapters and injected application dependencies |
| UI, renderer cache, desktop access | `src/renderer/`, `src/preload/` | Validated public APIs |

Read `chat-domain.ts` → `application/chat-engine.ts` → `application/engine.ts` to understand the rules without Electron, TCP, SQLite or Zod. Then read `chat/engine.ts` for the wire translation. `createEngine` is the actual protocol adapter, not a compatibility barrel. Consumers that need domain or application types import them directly.

The application receives semantic events such as `accepted`, `message`, `history`, and `inbox`. It emits commands such as `send`, `sync`, and `read` through its output port. Frame numbers, snake_case payloads, nullable wire lists and wire attachment names are translated by the protocol adapter. The adapter supplies the protocol history page size, so application pagination has no protocol import.

Persistence callbacks retain their existing guarantees: a new queued send waits for its state save; message appends and cursor transactions remain the DAL's responsibility. The application persistence coordinator captures detached state and applies append/save outcomes; adapters do not mutate engine maps. Session generations guard notifications after asynchronous flushes, and shutdown distinguishes draining writes from proving durability. SQLite remains the durable desktop store; renderer IndexedDB is a cache, and browser sessions use temporary memory.

ESLint prevents imports into the domain and restricts application imports to its own modules and the domain. Existing process boundary rules still apply elsewhere. Unit tests can construct the application directly with plain events; protocol, runtime, transport, stress and Electron tests exercise the concrete composition.

This is an incremental architecture refactor of the messaging core. Worker session, submission, persistence recovery and attachment policies now use application-owned ports. Main-process desktop lifecycle, browser session limits and presentation still await their planned extractions; IPC validation and concrete I/O remain adapters. New work should put business rules behind application-owned ports and keep I/O and validation at those boundaries, without moving renderer components or adding wrapper layers for naming alone.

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

`src/main/application/` holds the main-process policies as plain modules: `chat-session.ts` (configure, resume, reset, blocked-state precedence, database-port publication), `attachment-actions.ts` (attach and save, one dialog at a time) and `settings.ts` (merge, revision, failed-save semantics). Each takes owned ports (`*-ports.ts`) and imports only plain values from `src/shared/chat-session-domain.ts` and `settings-domain.ts`. `ipc/handlers/chat.ts` and `settings/settings-service.ts` stay the adapters: they hold the hosts, key store, paths, dialogs, Zod parsing and the mapping of plain failures to channel errors.
