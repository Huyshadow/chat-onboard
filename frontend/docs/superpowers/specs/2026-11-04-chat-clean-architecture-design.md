# Chat clean architecture

The user asked to initialize CodeGraph, create an isolated branch, and refactor the codebase using clean architecture. After being offered a scope choice, they repeated the direction to work now; implementation proceeds using the recommended incremental approach as an agent decision.

## Goal and constraints

Separate chat business rules from the TCP protocol and persistence schemas without changing browser or desktop behavior. Keep the existing runtime ownership and renderer layout in AGENTS.md. Use Node 24 and pnpm 10.33.0. Add no dependencies. Preserve frame numbers, payloads, validation, SQLite transactions, request deduplication, reconnect ordering, and attachment metadata.

## Approaches

Incremental separation introduces a framework-free domain model and application engine, with the existing engine entry point becoming the protocol adapter. This preserves direct imports and runtime composition. A full domain/application/infrastructure/presentation directory rewrite would cause unrelated renderer and worker moves; it is deferred. The incremental approach is the agent's recommendation, not a recorded user selection.

## Design

- `src/shared/chat-domain.ts`: plain conversation, message and outbox types usable by every process. No imports or validation dependencies.
- `src/chat/application/chat-engine.ts`: application-owned input events, output commands, dependency ports and engine interface. Values use camelCase and semantic discriminants rather than TCP frame numbers.
- `src/chat/application/engine.ts`: existing ordering, catch-up, deduplication, ACK, read and retry rules. Imports only the domain and application helpers. History page size is supplied by the adapter.
- `src/chat/application/backoff.ts`: pure retry helper, imported directly by the application and outer adapters.
- `src/chat/engine.ts`: actual protocol adapter, translating validated inbound frames into events and output commands into wire payloads. It retains the current `createEngine` interface for composition and transport tests.
- `src/shared/ipc/dal.ts`: boundary validation schemas, checked against the domain types; no longer owns business type definitions.
- Existing runtime, DAL, TCP client, media and HTTP bridge remain concrete adapters/composition. Renderer, preload and DB ownership stay unchanged.

ESLint enforces inward dependencies: domain has no imports; application may import its own modules and the shared domain only. No compatibility barrels are introduced.

## Verification

Baseline: lint, typecheck and 532 existing tests passed in the new worktree. Exercise the core with plain events and commands for persist-before-send, catch-up pagination, deduplication and accepted attachments. Existing protocol/runtime/store tests protect adapter behavior. Run lint, typecheck, full tests, real TCP/HTTP tests, stress tests, browser build and packaged Electron integration. Run an external-backend check if a backend is available; distinguish unavailable infrastructure from fixture success. Refresh and verify CodeGraph after edits.
