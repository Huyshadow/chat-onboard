# Chat Learning

A standalone source copy of DeskFlow's chat feature for studying browser HTTP,
TCP byte framing, server ACK/DELIVER, and local SQLite persistence. This directory
can be moved elsewhere: it has its own package.json, lockfile, source, tests and
build configuration. It does not import the parent DeskFlow project.

Copied from DeskFlow branch `feat/web-chat-pingpong`, base commit
`7aef51237719f570bc212c3a5afc1d15286b5962`, including the browser-chat work present
in the working tree on 2026-10-26. The source is a snapshot, not a Git submodule.

## Run

Use Node 24 (the copied database uses built-in `node:sqlite`) and pnpm 10.33:

```sh
cd chat-learning
pnpm install --frozen-lockfile
pnpm web   # browser UI + relay at http://127.0.0.1:4173 (open that exact URL); CHAT_SERVER and CHAT_AUTH_URL override the local defaults
```

Instead of passing the variable inline, copy `.env.example` to `.env` (git-ignored); `pnpm web` loads it.

In another terminal, from this same directory:

```sh
pnpm start               # macOS Electron chat application
```

Both need the existing **backend** backend, which is a separate repository and
is not included here. Use the same running local server, normally
`127.0.0.1:7001`. Sign in as `alice` in the browser and `bob` in the app (the password is `CHAT_DEMO_PASSWORD` in `backend/.env`), then
select Conversation 1. That conversation must exist and contain both users.
If your backend is the sibling of the original DeskFlow repository, start it
from that repository with `scripts/demo.sh up` when needed. Moving this copy
changes relative paths; it does not move the backend.

Sign-in uses the backend's account service; the bridge and the allowed chat-server addresses are limited to loopback, and there is no TLS.

## Build

```sh
pnpm web:build           # .run/web-chat/client + .run/web-chat/server
pnpm package             # packaged Electron app under out/
pnpm build:mac           # run on macOS; ZIP + DMG under out/make/
```

`build:mac` makes local unsigned learning builds unless signing is configured.
The copied release configuration governs signing. Its optional signed path
references `build/entitlements.mac.plist`, which was absent in the source working
tree and is not supplied here. Signed distribution/notarization is not verified. The product name and macOS bundle
ID differ from DeskFlow so normal launches use a separate application profile.

## What was kept

| Folder | Purpose |
| --- | --- |
| `src/renderer/web`, `web` | Browser chat page and Worker-backed adapter |
| `scripts/web` | HTTP server and temporary browser sessions |
| `src/renderer/features/chat` | Desktop chat: `application/` policy, `adapters/` (cache, search, access) and `presentation/` (UI, hooks, styles) |
| `src/preload` | Sandboxed bridge and validated MessagePort clients |
| `src/main/compose/chat.ts`, `src/main/adapters/chat`, `src/main/adapters/ports` | Chat lifecycle, worker supervision and port links |
| `src/chat` | Chat worker: `application/` rules; `adapters/` for TCP framing/client, engine, MessagePort, storage and HTTP media |
| `src/db`, `src/main/adapters/db` | SQLite schema, transactions, encryption (`src/db/adapters/{sqlite,crypto,control}`) and key lifecycle |
| `src/shared`, `src/platform` | Contracts and supporting utilities reached by the copied paths |
| `tests` | Related unit, component, stress and packaged integration tests |

The browser and desktop load `src/renderer/styles.css`, which shares `src/renderer/app/theme.css` and
the per-area stylesheets under `src/renderer/features/chat/presentation/components/` plus `src/renderer/web/tab-notice.css` (imported by `styles.css`): sign-in, conversation sidebar (a compact strip on small screens),
message bubbles and composer use the same styling, including dark mode. The desktop composition was narrowed to chat; Forge builds only
chat/DB workers and the necessary preloads. Workspace/notes/indexing, tray/menu
composition and automatic updates are not started. The desktop API exposes chat, app information, settings and performance reporting. There is no workspace screen or indexing worker in this copy.
Chat attachments remain to show the actual HTTP byte-transfer implementation.

**SQLite is the desktop's local chat database. The browser runs the chat engine
in a Worker and keeps its history and queued sends in IndexedDB.** A browser
refresh keeps both; sign in again to resume. Accepted
history can return from the backend through SYNC. The backend's own database
services are outside this client extraction. Desktop IndexedDB is only a renderer
cache, not the durable SQLite store; settings/key files also remain as supporting
local files.

Current desktop profiles retain SQLite history, queued sends, IDs and drafts when
upgraded from schema v1/v2 to v3. Settings through v5 upgrade to v6 while retaining
identity, server, device and theme. Renderer IndexedDB cache upgrades remain supported.
Old JSON/JSONL history files and IndexedDB-to-SQLite draft imports are no longer
supported; old source files are left untouched, without importing or archiving them.
A profile with an interrupted old import (`ids.migrating`) cannot open or start chat:
it reports a database failure through the existing Try again / Reset chat data UI.
Retry leaves the profile intact. Reset sets the old profile aside and starts fresh;
partially imported history and queued sends are never silently trusted or resumed.

See [the renderer folder guide](src/renderer/README.md) for UI organization.
Start with [the architecture guide](docs/architecture.md) and
[the message-flow walkthrough](docs/message-flow.md), then
[the verification record](docs/verification.md).

Policy lives in three process-local `application/` folders (chat worker, desktop main, renderer) that ESLint keeps free of frameworks, Node, adapters and schemas; the architecture guide has the ownership table and the infrastructure inventory.

Use [CodeGraph](docs/codegraph.md) for a local symbol and dependency index.

## Check

```sh
pnpm lint && pnpm typecheck && pnpm test
pnpm test:transport      # real loopback TCP/HTTP; separate from injected unit tests
pnpm stress
pnpm exec playwright install chromium  # once, if not already installed
pnpm e2e > /tmp/chat-learning-e2e.log 2>&1 &
```

For the packaged binary, run tests after packaging with `DESKFLOW_E2E_PACKAGED=1 pnpm e2e:quick`.
Electron checks run in the background. Do not run two packaging jobs together or
edit source while packaging. The browser/desktop integration test uses a real
TCP fixture by default; it is not proof of the external Go backend. To test an
already-running real backend, use
`DESKFLOW_WEB_E2E_SERVER=localhost:7001 pnpm e2e` (this sends test messages).
