# Chat Learning

Standalone Electron and browser chat app for learning HTTP, TCP framing,
ACK/DELIVER, and local persistence. Keep code easy to navigate and trace.
Read `README.md` for commands and `docs/message-flow.md` for the message flow.

## Working preferences

- Act on clear requests and finish implementation and verification before reporting back.
- Use relevant available skills without asking the user to select or enable them.
- The user authorizes routine project skill configuration, formatting conventions,
  and agent-rule updates as needed; make changes reviewable and summarize them afterward.
- Keep configuration changes relevant to the task and preserve existing settings.
  This preference does not bypass tool permissions or authorize unrelated external actions.
- Keep updates and final answers short. Report what changed and the checks that passed.

## Code exploration

- Read `docs/codegraph.md` and use the project CodeGraph wrapper for symbol lookup,
  callers, callees and impact analysis, especially before removing legacy code or refactoring.
- Run `bash scripts/codegraph.sh status` first; if changes are pending, run
  `bash scripts/codegraph.sh sync` before relying on the graph. If it is not installed,
  use the documented `setup` command, requesting tool escalation when required.
- Use CodeGraph to trace dependencies and `rg` for text/file searches; do not rely
  on text matches alone to decide that code is unused or safe to remove.
- Inspect source and tests for dynamic IPC, dependency injection and runtime wiring
  that static analysis may miss. CodeGraph does not replace verification.
- Refresh the graph with `bash scripts/codegraph.sh sync` after code changes.

## Code organization and style

- Follow existing TypeScript, React, CSS and ESLint conventions. Avoid unrelated reformatting.
- Keep renderer chat components in their screen area under `src/renderer/features/chat/presentation/`
  (`shell/`, `conversations/`, `thread/`, `composer/`, `attachments/`, `reactions/components/`), each with its stylesheet,
  hooks and pure helpers next to the area that uses them; helpers several areas use go in `presentation/shared/`. The reaction
  animation library is `src/renderer/lib/reaction-anim/` and never imports the chat feature. See `src/renderer/README.md` for the reading order.
- Use descriptive filenames; distinguish UI copy, message models and display helpers.
- Import modules directly. Use source aliases (`@chat/`, `@db/`, `@main/`, `@platform/`,
  `@preload/`, `@renderer/`, `@shared/`) instead of imports traversing two or more parent
  folders; keep nearby imports and resource URLs relative. Avoid barrels just to shorten paths.
- Define aliases in `tsconfig.base.json`; Vite and Vitest share them through `vite.paths.config.ts`.
  Keep ESLint architecture boundaries effective for both relative and aliased imports.
- When moving files, update imports, test mocks, worker URLs and documentation together.
- Keep behavior unchanged during organization-only refactors.

## Runtime boundaries

- `src/main/` owns Electron lifecycle, privileged APIs and worker composition.
- `src/preload/` exposes validated desktop APIs to the sandboxed renderer.
- `src/chat/` owns transport, framing, reconnect and the chat engine. `session-wiring.ts` is the portable wiring (no Node imports); `runtime.ts` composes it for the desktop worker and `browser-runtime.ts` for the browser Worker.
- `src/db/` owns the desktop SQLite store. Renderer IndexedDB is a cache. The browser Worker's durable store is its own IndexedDB database.
- `scripts/web/` owns the loopback static server and the WebSocket-to-TCP relay for the browser Worker.
- The external backend backend is a separate repository.

## Verification

- Use pnpm with the versions documented in `README.md`.
- Run `pnpm lint`, `pnpm typecheck`, and relevant existing tests for code changes.
- For renderer restructuring, run `pnpm test`, `pnpm web:build`, and
  `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`.
- HTTP server tests need loopback ports. If the sandbox blocks them with `EPERM`,
  request the required tool escalation and rerun; do not describe blocked tests as passing.
- Run packaged Electron or real-backend checks when the change affects those flows.
  Fixture tests alone do not verify the external backend.
- Do not add tests that only mirror file moves. Use the existing checks to catch broken paths.

## Naming

Use neutral `chat` naming for code, tests, database names and accounts, environment variables,
HTTP headers, binaries, deployment resources, and local artifacts. Keep frontend and backend names aligned.
