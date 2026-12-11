# Chat Learning

A standalone source copy of DeskFlow's chat feature for studying browser HTTP,
TCP byte framing, server ACK/DELIVER, and local SQLite persistence. This directory
can be moved elsewhere: it has its own package.json, lockfile, source, tests and
build configuration. It does not import the parent DeskFlow project.

Copied from DeskFlow branch `feat/web-chat-pingpong`, base commit
`7aef51237719f570bc212c3a5afc1d15286b5962`, including the browser-chat work present
in the working tree on 2026-10-26. The source is a snapshot, not a Git submodule.

## Run

Use Node 24 (the desktop database uses built-in `node:sqlite`) and pnpm 10.33. The simplest start is `./run.sh` at the repository
root: it starts the Go backend (`../backend`) and both apps. To run the frontend on its own while the backend runs:

```sh
cd frontend
pnpm install --frozen-lockfile
pnpm web     # browser UI + relay at http://127.0.0.1:4173 (open that exact URL)
pnpm start   # the Electron desktop app (pnpm start:cpu: no GPU, CPU raster, to test weak machines)
```

`CHAT_SERVER` and `CHAT_AUTH_URL` override the local defaults; copy `.env.example` to `.env` (git-ignored) instead of
passing them inline. Sign in as `alice` in the browser and `bob` in the app (the password is `CHAT_DEMO_PASSWORD` in
`backend/.env`), then open Conversation 1.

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
| `tests` | Unit, component, contract, e2e (`tests/e2e/reaction` holds the live OKR specs) and packaged integration tests |

The browser and desktop load `src/renderer/styles.css`, which shares `src/renderer/app/theme.css` and
the per-area stylesheets under `src/renderer/features/chat/presentation/<area>/` (shell, conversations, thread, composer, attachments, reactions, shared) plus `src/renderer/web/tab/tab-notice.css` (imported by `styles.css`): sign-in, conversation sidebar (a compact strip on small screens),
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
pnpm test:reaction       # reaction unit tests + reaction storage contract
pnpm test:idb-browser    # IndexedDB store cases in Chromium
pnpm exec playwright install chromium  # once, if not already installed
pnpm e2e > /tmp/chat-e2e.log 2>&1 &
```

For the packaged binary, run tests after packaging with `DESKFLOW_E2E_PACKAGED=1 pnpm e2e:quick`.
Electron checks run in the background. Do not run two packaging jobs together or
edit source while packaging. The browser/desktop integration test uses a real
TCP fixture by default; it is not proof of the external Go backend. To test an
already-running real backend, use
`DESKFLOW_WEB_E2E_SERVER=localhost:7001 pnpm e2e` (this sends test messages).

## Reaction renderer benchmark

Ten ways of drawing a reaction (`thorvg-main`, `thorvg-worker` (default), `cached-blit-shared`, `lottie-svg`,
`lottie-canvas`, `lottie-worker`, `raw-worker`, `raw-main`, `tlottie`, `js-sprite`) are measured on FPS, CPU, GPU, memory and interaction **in the real chat app**,
web and desktop. Design: `docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md`.

The renderer is picked at startup from `frontend/.env` (or the process env, which wins); a restart picks up a change:

```sh
REACTION_RENDERER=thorvg-worker   # any of the ten, or static
REACTION_WORKERS=2                # 0..16; 0 = the same engine on the main thread
REACTION_INTERACT_STOP=0          # 1 = scroll pauses plays, off-screen and tapped plays stop
```

```sh
pnpm assets:reactions                     # bundles only the 6 bar reacts + bundled.json; the other 20 come from the server
pnpm assets:reactions --manifest <out.json>  # the `chat reacts load` manifest for all 26 (files beside it); see scripts/import-reaction-assets.mjs
pnpm assets:reactions --format sprite     # once: Lottie files + baked sprite sheets, so every kind runs on one build
# Only a REACTION_BENCH=1 build carries the bench renderers and sprite sheets (test-live.sh, OKR and e2e builds set it);
# pnpm package / make ship thorvg-worker alone: 8.1 MB of renderer assets instead of 30 MB (pnpm bench:bytes).
bash scripts/test-live.sh up              # Postgres + Redis
pnpm bench:renderers                      # all ~531 runs, several hours; results in .run/bench/<run>/
pnpm bench:renderers --only kinds --repeats 1             # one sitting's worth
pnpm bench:renderers --resume <run>       # skips the runs already ok
BENCH_KINDS_ONLY=js-sprite,lottie-svg pnpm bench:renderers --only kinds   # a subset
pnpm bench:gate                           # regression gate: thorvg-worker vs thorvg-main, heavy noise ×4, 12 runs; exit 1 = regression
pnpm bench:bytes                          # bytes per renderer (code + clips, raw/gzip/brotli) from the last build → .run/bench/bytes.md
```

One run by hand: `BENCH_KIND=lottie-svg REACTION_RENDERER=lottie-svg BENCH_SCENARIO=load bash scripts/test-live.sh ui
tests/e2e/reaction/renderer-bench.spec.ts` (add `OKR_CLIENT=desktop` for the app). Do not run it next to demos, chaos
suites or other live e2e: they share containers.

## Reaction OKRs

Five key results for reactions (smooth animation under load, bounded spam, fast multi-device agreement, offline catch-up,
non-blocking storage), measured on the live stack through the real web client or desktop app:

```sh
pnpm test:okr            # KR1..KR5 on web; report at .run/okr-report.html
pnpm test:okr:desktop    # the same on the packaged desktop app
pnpm test:okr:3          # one KR
```

How to run and read them: [docs/verification-reaction.md](docs/verification-reaction.md). Live events, Grafana and the OKR
board: [docs/observability.md](../docs/observability.md).

## Reaction storm benchmark

What happens when many other people's reactions land on your messages at once: 12 devices send 180 reactions a second
onto 24 of the viewer's own messages, in the real chat on the live stack. "before" is the old receive behaviour, "after" the
default (a pill finishes, then plays its newest tap; at most 32 small + 1 big received plays; taps older than 10 s never
play). Each run records fps, long tasks and plays started, dropped and at most at once, under `.run/bench/storm/`.

```sh
pnpm bench:storm:quick   # a short run
pnpm bench:storm         # 3 runs a side, sides alternate; bench:storm:rules / :messages / :both are variants
pnpm bench:storm:report  # open the latest report
```
