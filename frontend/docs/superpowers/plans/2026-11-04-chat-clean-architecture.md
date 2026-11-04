# Chat Clean Architecture Implementation Plan

> **For agentic workers:** Use executing-plans to implement this plan inline, then request one independent review.

**Goal:** Make the shared chat business rules independent of transport and persistence schemas.

**Architecture:** Plain shared domain types feed an application engine through semantic events and commands. The existing engine entry point translates the TCP protocol, preserving runtime composition and behavior.

**Tech Stack:** TypeScript, Zod, ESLint, Vitest, Electron, Node 24, pnpm 10.33.0.

**Spec:** `docs/superpowers/specs/2026-11-04-chat-clean-architecture-design.md`

## Global Constraints

- Use Node 24 and pnpm 10.33.0. Add no dependencies.
- Preserve runtime ownership and renderer organization in AGENTS.md.
- Preserve wire payloads, persistence semantics and visible behavior.

## Review Focus

- Null and absent protocol fields must retain their existing meaning.
- Catch-up pages must use the configured protocol page size and preserve stale-page handling.
- New sends must wait for durable state before transmission.
- ACK and delivery translations must preserve attachment and request identities.
- Disconnect and retry must preserve ordering and cancellation.

## Task 1: Extract the application core

Files: create `src/shared/chat-domain.ts`, `src/chat/application/chat-engine.ts`, `src/chat/application/engine.ts`; move the pure backoff helper into application; modify `src/chat/engine.ts`, DAL schema types and direct type/helper imports.

Interfaces: `ChatEvent` and `ChatCommand` are semantic discriminated unions. `createChatEngine(deps: ChatEngineDeps, initial?: ChatEngineState): ChatEngine` handles plain events; dependencies include `send(command: ChatCommand): void` and `historyPageSize: number`. The protocol adapter keeps `createEngine` and its existing frame interface.

- [x] Write core tests for persistence gating, history pagination/gaps, duplicate deliveries, ACK attachment preservation, and disconnect cancellation.
- [x] Run the tests and confirm the new core API is unavailable before extraction.
- [x] Extract the unchanged rules, introduce semantic event/command translation, and make boundary schemas conform to domain types.
- [x] Run new tests plus existing engine, client, runtime, store and browser session tests.

## Task 2: Enforce, document and verify the boundaries

Files: modify `eslint.config.mjs`, `README.md`, `docs/message-flow.md`; create `docs/architecture.md` and `docs/codegraph.md`.

Interfaces: application imports only its modules and `src/shared/chat-domain.ts`; domain imports nothing. Documentation links to the actual adapter/core reading order.

- [x] Add import rules and verify they reject an injected infrastructure import before removing that temporary probe.
- [x] Update architecture and CodeGraph documentation, including current limitations and direct commands.
- [x] Run lint, typecheck, all tests, TCP/HTTP tests, stress tests, builds and packaged Electron integration; attempt a real-backend check when available.
- [x] Refresh CodeGraph, inspect impact, and get an independent review of the final diff.
- [x] Resolve material findings, verify final status and leave changes on the isolated branch for review.
