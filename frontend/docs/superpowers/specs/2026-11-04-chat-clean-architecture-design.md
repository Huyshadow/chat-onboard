# Frontend Clean Architecture Design

## Intent and status

Updated 2026-11-04 after review of PR #1, baseline `343aca53d5d8cbbd450abc0541b9128dafe63e39` on `refactor/frontend-clean-architecture`.

The user explicitly requests Clean Architecture across the frontend for easier long-term maintenance. The completed messaging-core extraction is baseline work; it does not complete this broader request. This revision supersedes the incremental-only scope and updates documentation; the remaining implementation is pending. The companion plan is `docs/superpowers/plans/2026-11-04-chat-clean-architecture.md`; its Tasks 1–10 remain unchecked. The reviewed spec and companion plan incorporate the contract clarifications below; no implementation verification is claimed.

Frontend means the complete Electron/browser client: chat worker, main process, preload, SQLite worker, renderer and browser HTTP bridge. The external backend is excluded.

## Goals and completion criteria

- Framework-free domain/application modules own business policies and their interfaces.
- Electron, React, Zod, TCP, HTTP, MessagePort, filesystem, SQLite and IndexedDB are outer adapters. Changing their representations does not require changing business rules.
- Application state has one owner. Adapters cannot mutate its maps, entries or cursors.
- Every active client capability has a documented policy owner, adapter and composition root.
- Existing behavior, process isolation, public APIs, persisted data and browser/desktop capability differences remain compatible.
- Behavioral tests and enforced import boundaries demonstrate the architecture. Moving folders alone is insufficient.

## Global constraints

- Use Node 24 and pnpm 10.33.0. Add no dependencies.
- Preserve runtime ownership and renderer organization in AGENTS.md.
- Preserve wire payloads, frame numbers, IPC channels, HTTP routes, validation limits, SQLite schema, encryption and settings formats.
- SQLite remains durable desktop storage; IndexedDB remains a renderer cache; browser bridge sessions remain temporary memory.
- Preserve request deduplication, ordering, catch-up, attachment metadata, cursor transactions, identity isolation and crash recovery.
- Preserve settings failure/read-only behavior, legacy migration, key-loss recovery, non-destructive reset/archive and shutdown flushes.
- Work on the existing frontend refactor branch; preserve unrelated edits and the external backend.

No UI redesign, new feature, protocol/storage migration, dependency injection container, generic repository framework or barrel-only layer is included.

## Approach

The previous approach separated only messaging rules. The user now authorizes broader scope. The proposed engineering approach applies Clean Architecture throughout the client in independently verifiable stages while retaining process-owned folders. A global folder rewrite would add avoidable runtime and import churn. Sequencing and concrete interfaces below are engineering proposals, not separately selected user preferences.

```mermaid
flowchart LR
  Roots[Process composition roots] --> Adapters[TCP / IPC / HTTP / DB / files / UI]
  Roots --> Application[Application use cases and owned ports]
  Adapters --> Application
  Application --> Domain[Plain shared values and pure policies]
```

Arrows represent source dependencies. Runtime calls use injected ports. Type-only imports obey the same direction.

## Ownership and target files

| Capability | Policy and ports | Adapters/composition |
| --- | --- | --- |
| Ordering, history, acceptance, retry, reads | Existing `src/chat/application/engine.ts`, `chat-engine.ts`; `src/shared/chat-domain.ts` | `chat/engine.ts`, `protocol.ts`, `client.ts`, `frame.ts` |
| Persistence outcomes, cursor recovery | New `chat/application/persistence.ts` | `chat/dal-store.ts`, `src/db/`, `chat/runtime.ts` |
| Request identity and submission | New `chat/application/message-submission.ts`; move `chat/client-id.ts` into application | Runtime and browser composition |
| Attachment queue, retries, cancellation | New `chat/application/attachments.ts`, `attachment-ports.ts` | `upload-manager.ts`, `media/`, native file adapters |
| Worker session operations and replacement | New `chat/application/session.ts`, `session-ports.ts` | `runtime.ts`, port server/protocol/operations |
| Desktop sign-in/out, resume, blocked states, reset, migration coordination and legacy-draft eligibility | New `main/application/chat-session.ts`, `chat-session-ports.ts`; `shared/chat-session-domain.ts` | Main handlers, hosts, key store, migration, `main/compose/chat.ts` |
| Attachment admission, dialog exclusion and export decisions | New `main/application/attachment-actions.ts`, `attachment-action-ports.ts` | Native dialogs, source/destination token maps, media cache and export adapter |
| Settings patch, revision, read-only and suppression policies | New `main/application/settings.ts`, `settings-ports.ts`; `shared/settings-domain.ts` | Existing settings service, versioned file, schema/migrations, theme composition |
| Browser capacity, idempotency, temporary session | New `chat/application/web-session.ts`, `web-session-ports.ts`; `shared/chat-view.ts` | `scripts/web/session.ts`, actions/server, HTTP schemas |
| Browser renderer polling, actions and selection | New `renderer/features/chat/application/browser-chat.ts`; `shared/chat-view.ts` | `renderer/web/WebChat.tsx`, `api.ts`, `chat-access.ts`; `renderer/web/main.tsx` |
| Renderer history, cache and drafts | New `renderer/features/chat/application/chat-access.ts`, `conversation.ts`, `drafts.ts` | Existing hooks/cache/search; new `renderer/lib/desktop-chat-access.ts`, `renderer/web/chat-access.ts` |

Paths in the table are under `src/` unless prefixed with `scripts/`. Create modules only with an implemented policy; use direct imports and focused files. Keep renderer components, hooks, cache and search in their required folders.

SQL, transactions, encryption, DB search/drafts, preload validation, native media serving, security/navigation, OS integration and worker supervision remain adapters. Audit them for policy leakage and document existing compliant implementations; do not invent application wrappers for infrastructure mechanics. Existing pure display/merge helpers remain presentation code.

The final architecture document must also inventory infrastructure capabilities without adding use cases for them: DB runtime/storage, preload and MessagePort clients, media cache/protocol, migration I/O, security/windows and worker supervision. Name their concrete composition roots and the application ports they implement or invoke; an infrastructure-only capability may have no separate business-policy module. The browser bridge is a Node host of chat application modules, not a new process dependency available to main or renderer application code.

## Contract changes

### Protocol errors

Replace generic application errors containing raw `code`/`ref` with `sendRejected` and `catchUpRejected` events carrying application identities and `retryable: boolean`. The protocol adapter maps raw codes, references and failed-operation inference; raw diagnostics stay in adapter logs. Preserve terminal-conversation handling, catch-up restart and null/absent payload behavior. Normalize only wire facts in the adapter: application still decides whether catch-up is active, which conversation is syncing and whether a delayed rejection is relevant. Do not duplicate that state in the protocol adapter.

### Persistence and ownership

The engine owns conversations/outbox; submission owns recent request keys and ID high-water state. Define `PersistenceSnapshot`, `AppendBatch`, `AppendResult`, `SaveResult` and `ChatPersistence` in `application/persistence.ts`. Ports accept detached snapshots and report explicit results, never mutable engine maps. The application persistence coordinator captures the engine and submission owners at one serialized submission boundary, so the outbox entry, request mapping and ID high-water mark belong to the same snapshot. Concurrent frame handling may continue; each completion applies to its captured version, never to mutable state reread after an await. Task 2 must preserve the existing runtime submission path until Task 3 transfers that ownership.

Append batches/results carry batch ID, session generation, observed conversation revision and proposed/committed metadata. Track a separate durable commit watermark: newer in-memory arrivals do not make an earlier failed append obsolete. Only a newer successful commit proving the relevant messages/cursor durable may supersede that failure. The application handles failures, restores safe contiguous cursors, preserves proven holes and schedules recovery. Stale completions cannot rewind newer committed state. The DAL cannot reset engine cursors directly. Retain transactional message+cursor commits and bounded batching.

`save(snapshot): Promise<SaveResult>` reports failure explicitly. Outbox entry, request mapping and high-water ID must persist together before send success/transmission. A failed save must remain ineligible through another pump or reconnect; retry preserves the identity. ACK acceptance, message append and outbox removal must not lose a message if append/save fails between them: retain a recoverable request/message identity and recover accepted history through SYNC without minting a replacement send. Test crash/restart at each write boundary. A failed or timed-out write is an uncertain outcome, not proof that nothing committed: retries use the same clientMsgId and remain safe when the original write later succeeds. A duplicate request whose first save failed must retry/confirm persistence before returning success; merely finding its request-key mapping is insufficient. Same-ID protocol resend after reconnect remains allowed under existing server deduplication. Browser memory returns immediate success. Desktop changed notifications must satisfy the intended read-after-durable-write contract; the baseline flush swallows failures and does not establish that guarantee on failed writes. Explicit failed-save handling tightens the current failure contract; normal successful behavior remains compatible.

Capture state/version when enqueueing writes. Apply explicit completions through the application coordinator without blocking all inbound traffic on a slow DB. Clone nested values and collections; readonly TypeScript alone does not enforce ownership. Session generations invalidate callbacks after replacement. Completion identities and revision/watermark bookkeeping are process-local adapter/application metadata; they add no fields to existing DAL channels or SQLite data. The current append reply confirms the submitted transaction and contains no server-provided cursor; derive committed metadata from that exact successful request.

`flush()` drains writes accepted before its barrier and applies their outcomes before settling. Drain completion alone does not prove successful persistence. Keep the existing bounded shutdown/error reporting and stopped-message shape; failed writes must not cause an indefinite stop or a successful-durability claim. Desktop changed notifications may publish only the durable version they confirm and must recheck session generation after awaiting the barrier. Test stop with failed writes and a late flush completion after replacement.

### Submissions, attachments and worker sessions

Application commands use plain values, not `ChatOp`, Zod, `ReplyError` or `IpcError`. Preserve distinct desktop/browser deduplication semantics. The pure ID clock moves into application and uses injected time.

Attachment policy depends on file-inspection, hashing, upload, scheduler and progress ports. Use an opaque source token in application state; the DAL maps it to the unchanged persisted `path` field. File paths/bytes and media URLs remain adapter concerns. Tokens are scoped to an identity/session and must work across the existing main-to-worker boundary: main encodes the selected file using the unchanged path-bearing IPC contract; the worker adapter registers its own token before invoking application. On DAL load, register persisted paths before restoring application entries; on save, resolve tokens back to those paths. Release registrations only after no pending upload/persistence operation needs them, and invalidate them on session replacement. Restart must restore uploads without reopening the picker. Split schema-owned persisted/IPC attachment DTOs from application attachment values: their current domain aliases cannot remain identical once application uses `source` instead of `path`. Record hashes through an engine operation instead of mutating outbox entries. Preserve 8 retries after the initial attempt, modified/missing-file rejection, no-media rejection, queue blocking, metadata and cancellation. Persist the first hash before treating it as a durable restart comparison; test restart with the same-size file changed, missing source files and late completion after token invalidation.

Runtime validates messages, binds ports and composes adapters. A session application owns command dispatch, availability and replacement policies. Preserve serialized start/stop/request operations, immediate stopping after DAL loss and flush-before-stopped acknowledgement.

### Desktop session and settings

Extract plain use cases from IPC handlers, with owned ports for settings, keys, DB/worker lifecycle, migration and file selection/export. Concrete host types, paths, Buffer filename measurement, schemas, native dialogs and IPC error translation stay outside. Preserve blocked-state precedence, startup resume, sign-out cleanup and reset/archive behavior.

Desktop session also owns legacy-draft eligibility. A focused attachment-actions application owns configured-state admission, single-dialog exclusion, picker cancellation, readable/nonempty/size checks and save cancellation/success decisions. File adapters return normalized file descriptors with opaque source/destination tokens. Export ports distinguish not-found, download and copy failures; the concrete export adapter retains the cache lease across the copy. Preserve existing error codes, retryability and dialog copy through boundary mapping.

Preserve ordinary settings changes that apply in memory despite failed persistence, versus suppression changes that must persist before applying. Preserve revision/event ordering, concurrent update serialization and read-only behavior. Move plain settings values out of schema-owned definitions; migrations and validation remain adapters.

### Renderer and browser

Renderer application coordinators own asynchronous data policy through narrow owned ports. Hooks retain React state binding, DOM visibility and scroll anchors. Inject desktop access at `renderer/app/App.tsx` and browser access at `renderer/web/main.tsx`. Define a discriminated `ChatAccess` union: `kind: 'desktop'` provides history, read marking, attachments, cache, search and desktop drafts; `kind: 'browser'` provides snapshots and configure/signOut/send/retry actions. No fake browser implementations of desktop-only ports.

Add `renderer/features/chat/application/browser-chat.ts` to own browser poll-versus-action epochs, stable request keys across uncertain send replies, selected-conversation fallback, snapshot reconciliation and disposal. Desktop conversation/draft coordinators are not forced onto browser polling. Browser drafts retain their current behavior; do not introduce persistence implicitly.

Preserve stale-response generations, cache-first display/authoritative replacement, 50 ms reload coalescing, 300 ms draft debounce, unmount flush, typing-before-load protection, load-older anchors, visible-only reads, search-worker disposal, identity isolation and cache-failure fallback.

Browser policy preserves the 200-outbox-entry admission limit (including failed entries), 1000 request keys, 2000 retained messages, and current 200-conversation/300-message snapshot behavior. Cookie/session lookup, HTTP validation, loopback mapping and sockets stay outside. Do not add browser SQLite or desktop-only capabilities.

## Enforcement and verification

ESLint must cover every new application folder and plain shared module, including browser renderer policy and any new settings/session/view values. Schemas depend on those plain values, never the reverse. Allow only same-process application collaborators and explicit plain shared modules. Reject framework, Node, infrastructure and cross-process application dependencies, including type-only imports, dynamic imports and re-exports. Reject path escapes that bypass the allowlist; valid type-only imports from allowed plain modules remain permitted. Preserve existing runtime isolation rules.

Each implementation stage adds meaningful policy/contract tests and reruns existing adapters/runtime checks; file moves use existing tests. Final gates: lint, all TypeScript projects, all unit/component tests, real TCP/HTTP tests, stress tests, browser/renderer builds, macOS packaging, Electron/browser/DB/migration integration, a packaged-app smoke check and a separate external-backend check including refresh/restart.

Record exact commands and fresh results in `docs/verification-clean-architecture.md`. Distinguish fixtures, production Vite launches and packaged application launches. Missing backend/blocked checks remain outstanding. Refresh CodeGraph and obtain independent whole-branch review. Completion requires every ownership-table capability accounted for and all required gates verified; old results do not complete future tasks.

## Review acceptance examples and plan mapping

The following refine the existing tasks; they do not add features or mark tasks complete:

- Tasks 1–3: rejection normalization preserves application-owned catch-up state; a duplicate request following a failed/uncertain save cannot report durable success without confirming the original identity and snapshot.
- Tasks 2 and 5: a delayed write/flush from session A cannot publish into session B; stop drains attempted writes and reports failures without claiming they committed. Batch metadata remains internal to the unchanged DAL protocol.
- Tasks 4 and 6: a selected file crosses main/worker adapters and survives restart through the existing persisted path; application never interprets that path. Separate boundary DTOs are tested against the unchanged schemas.
- Tasks 7–8: failed browser entries still count toward admission capacity; browser renderer policy has an explicit owner and never acquires desktop capabilities.
- Tasks 9–10: document concrete roots for all policy and infrastructure capabilities, enforce schema-to-domain dependency direction and record fresh runtime evidence. Documentation review alone satisfies none of the implementation gates.
