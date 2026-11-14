# Repo integration: where animations and a benchmark harness fit in chat-onboard

Scope: read-only survey of `/Users/lap15231/Desktop/Onboarding_Project/chat-onboard` (branch `test/multi-tab-lock`, 2026-11-12). "Sources" below are repo file paths with line numbers, relative to the repo root unless stated. `frontend/` holds both clients; `backend/` is Go. Ignore `.worktrees/*` (stale copies of `frontend/`).

## 1. Where the clients live, and the stack (framework, build, React, desktop shell, Chromium, styling, existing animation)

### Takeaway
One pnpm package (`frontend/`) builds both clients from one React 19.3 renderer source tree, using Vite 7.3.6 (no Next, no CRA). The desktop shell is Electron 43.8.1, which bundles Chromium 150.0.7871.250, packaged with Electron Forge 8. Styling is three plain global CSS files with design tokens (no CSS modules, Tailwind or CSS-in-JS). No animation library is installed. The only motion is a few 120 ms CSS transitions, two `@keyframes` (a spinner and a skeleton shimmer) and one `prefers-reduced-motion` block.

### Cited Findings
- Single package `deskflow-chat-learning`; deps are only `react` 19.3.0, `react-dom` 19.3.0 and `zod` 4.6.5. Dev deps: `vite` 7.3.6, `@vitejs/plugin-react` 5.2.0, `electron` 43.8.1, `@electron-forge/*` 8.0.1 (incl. `plugin-vite`, `plugin-fuses`, `maker-dmg`, `maker-zip`), `@playwright/test` 1.63.0, `vitest` 5.0.2, `@testing-library/react` 16.3.3, `happy-dom` 20.14.6, `typescript` 5.9.3. Node >= 22.12 and pnpm 10.33.0 — [frontend/package.json:1-79](frontend/package.json)
- No `framer-motion`, `motion`, `react-spring`, virtualization library or other UI/animation library appears in package.json or pnpm-lock.yaml (grep returned no matches) — [frontend/package.json:45-79](frontend/package.json)
- Running the installed Electron binary reports `electron 43.8.1, chrome 150.0.7871.250, node 24.22.0, v8 15.0.245.31-electron.0` (taken from `ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron -p process.versions`) — [frontend/node_modules/electron](frontend/node_modules/electron)
- Playwright 1.63.0 is installed. The local browser cache has `chromium-1243` and `chromium_headless_shell-1243`, so the web e2e tests run on Playwright's bundled Chromium, not on the Electron Chromium — [frontend/package.json:59](frontend/package.json); `~/Library/Caches/ms-playwright`
- Electron Forge: the Vite plugin builds main (`src/main/main.ts`), preload, two Node workers (`src/chat/chat-worker.ts`, `src/db/db-worker.ts`) and one renderer `main_window` (`vite.renderer.config.ts`). Makers are ZIP and DMG for darwin only — [frontend/forge.config.ts:12-36](frontend/forge.config.ts)
- The desktop renderer's Vite config uses plugin-react plus shared aliases. Its entry is `frontend/index.html`, which loads `/src/renderer/main.tsx` — [frontend/vite.renderer.config.ts:1-9](frontend/vite.renderer.config.ts); [frontend/index.html:1-11](frontend/index.html)
- The web client's Vite config has root `web/` and writes to `.run/web-chat/client`. `web/index.html` loads `../src/renderer/web/main.tsx` and sets the stored theme from inline JS before the bundle loads — [frontend/vite.browser.config.ts:1-9](frontend/vite.browser.config.ts); [frontend/web/index.html:1-20](frontend/web/index.html)
- The web client is served by a Node loopback server plus a WebSocket-to-TCP relay (`scripts/web/`), built by `vite.web-server.config.ts` — [frontend/package.json:16-17](frontend/package.json); [frontend/AGENTS.md](frontend/AGENTS.md) "Runtime boundaries"
- Desktop window: `BrowserWindow` 1100x720, `show:false` then shown on `ready-to-show`, with `backgroundColor` from the theme. webPreferences: `sandbox:true`, `contextIsolation:true`, `nodeIntegration:false`, devTools only when unpackaged. No `backgroundThrottling` or Chromium command-line switches are set — [frontend/src/main/adapters/windows/main-window.ts:14-35](frontend/src/main/adapters/windows/main-window.ts); [frontend/src/main/adapters/security/web-prefs.ts:4-20](frontend/src/main/adapters/security/web-prefs.ts)
- Electron CSP in production is `script-src 'self'; style-src 'self'` with `require-trusted-types-for 'script'`. Dev adds `'unsafe-inline'` for Vite HMR — [frontend/src/main/adapters/security/csp.ts:5-41](frontend/src/main/adapters/security/csp.ts)
- The web server CSP is also `script-src 'self'; style-src 'self'` — [frontend/scripts/web/server.ts:92](frontend/scripts/web/server.ts)
- Styling: `src/renderer/styles.css` (2 lines) imports `app/theme.css` (604 lines, tokens and base controls) and then `features/chat/presentation/chat.css` (1572 lines). Both entry points import `styles.css`. Visual changes are meant to go in these source stylesheets so browser and desktop stay aligned — [frontend/src/renderer/README.md](frontend/src/renderer/README.md)
- Motion tokens: `--ease: cubic-bezier(0.2, 0, 0, 1)` and `--fast: 120ms` — [frontend/src/renderer/app/theme.css:97-98](frontend/src/renderer/app/theme.css)
- Existing transitions: button background/border-color — [theme.css:311-313](frontend/src/renderer/app/theme.css); input border-color — [theme.css:359](frontend/src/renderer/app/theme.css); `.chat-back` background/color and its svg `transform` — [chat.css:507-512](frontend/src/renderer/features/chat/presentation/chat.css); an opacity transition (save button revealed on hover, see the `li:hover .chat-save` rule at 726) — [chat.css:724](frontend/src/renderer/features/chat/presentation/chat.css); a border-color transition — [chat.css:785](frontend/src/renderer/features/chat/presentation/chat.css)
- Keyframes: `.chat-spinner` uses `chat-spin 0.8s linear infinite`; skeleton rows use `chat-shimmer 1.4s` (a `background-position` animation) — [chat.css:1392,1408,1430-1435](frontend/src/renderer/features/chat/presentation/chat.css)
- Reduced motion: `@media (prefers-reduced-motion: reduce)` slows the spinner to 2.4s, turns off the shimmer and turns off the back-arrow transition — [chat.css:1436-1442](frontend/src/renderer/features/chat/presentation/chat.css)
- No `requestAnimationFrame` in UI code (its only use is in perf.ts, see Q3). Also absent: `startViewTransition`, `will-change`, `content-visibility` and `element.animate(` — grep over `frontend/src`

### Inferences
- New animations should be added as CSS in `chat.css`/`theme.css` and reuse the `--ease`/`--fast` tokens, with any new duration tokens added next to them. Both clients would then pick them up at once.
- Production CSP is `style-src 'self'` with no `'unsafe-inline'`. Libraries that inject `<style>` elements at runtime (styled-components, emotion) would probably be blocked in packaged Electron and on the web server. Approaches that set `element.style` through the CSSOM or call WAAPI `element.animate()` (CSS transitions, Motion/framer-motion, react-spring) are not covered by `style-src` and should work. Verify against a packaged build, because dev mode relaxes the CSP.
- Chromium 150 (Electron) and Playwright's Chromium build 1243 are recent enough for the View Transitions API, `@starting-style`, scroll-driven animations and `transition-behavior: allow-discrete`. The report writer should confirm each feature's minimum version from external sources.

### Gaps
- The Chromium version behind Playwright's `chromium-1243` folder was not read, so it is not stated here.
- No Tauri or other shell was found. Electron is the only desktop shell.

## 2. Message list rendering and candidate animation targets (new messages, typing indicator, modals, sidebars)

### Takeaway
The message list is not virtualized. It is a plain `<ol>` that maps every loaded message to a memoized `<li>`, loads older pages through an IntersectionObserver sentinel, and keeps scroll position in a `useLayoutEffect` before paint. The desktop and web clients render threads with different components: desktop uses `ConversationView`/`MessageRow`, web uses `BrowserThread`, which has inline row markup. Both share the same CSS classes. There is no typing indicator anywhere. The modal is a custom `div role="dialog"` with a scrim, not `<dialog>`. Narrow layouts switch between rail and thread with a `data-pane` attribute.

### Cited Findings
- Desktop thread: `ConversationView` renders `<ol className="chat-messages" ref={list}>` with `messages.map(m => <MessageRow key={rowKey(m)} …/>)`. There is no windowing — [frontend/src/renderer/features/chat/presentation/components/ConversationView.tsx:98-112](frontend/src/renderer/features/chat/presentation/components/ConversationView.tsx)
- Scroll correction runs in `useLayoutEffect(() => scroll.settle(), [messages, scroll])`, after the DOM write and before paint. It pins to the bottom when the reader is at the bottom, and keeps the reader's place when older messages are prepended — [ConversationView.tsx:41-42](frontend/src/renderer/features/chat/presentation/components/ConversationView.tsx); [hooks/useScrollAnchor.ts:14-59](frontend/src/renderer/features/chat/presentation/hooks/useScrollAnchor.ts); [utils/scroll.ts:1-16](frontend/src/renderer/features/chat/presentation/utils/scroll.ts) (48 px bottom threshold)
- A `ResizeObserver` on the list keeps a reader who is at the bottom pinned there when the list's height changes (composer growth, window resize) — [useScrollAnchor.ts:20-28](frontend/src/renderer/features/chat/presentation/hooks/useScrollAnchor.ts)
- Older history: the `LoadOlder` sentinel `<li>` uses an IntersectionObserver with `rootMargin: '200px 0 0 0'`, plus a "Load older messages" button — [ConversationView.tsx:121-148](frontend/src/renderer/features/chat/presentation/components/ConversationView.tsx)
- Messages come from `useConversationMessages`, which calls `setMessages(state.messages)` from a coordinator (cache-first paint, 50 ms coalescing) — [hooks/useConversationMessages.ts:33,60](frontend/src/renderer/features/chat/presentation/hooks/useConversationMessages.ts); [frontend/docs/architecture.md:119](frontend/docs/architecture.md)
- `MessageRow` is `memo`-wrapped and renders `<li className="chat-message" data-testid="chat-message" data-mine data-state data-continued data-hue>`. States include `pending`, `uploading`, `failed` and `sent`, and failed rows show Retry/Discard — [components/MessageRow.tsx:24-58](frontend/src/renderer/features/chat/presentation/components/MessageRow.tsx)
- CSS hooks for row states: `.chat-messages li[data-state='pending'|'uploading'] .chat-bubble`, `[data-state='failed']`, `[data-mine='true']`, `[data-continued='true']` — [chat.css:529-614](frontend/src/renderer/features/chat/presentation/chat.css)
- Web thread: `BrowserThread` renders `<ol className="chat-messages" role="log" aria-live="polite">` and maps `snapshot.messages.filter(convId)` to inline `<li className="chat-message" data-testid="web-message" data-state data-mine>`. It is not memoized and has no scroll anchor hook — [frontend/src/renderer/web/BrowserThread.tsx:27,45-65](frontend/src/renderer/web/BrowserThread.tsx)
- Web layout: `ChatLayout` (`.chat-layout data-pane={'list'|'thread'}`) holds `ConversationRail`, `BrowserThread` and `NewConversationDialog` — [frontend/src/renderer/web/ChatLayout.tsx:32-72](frontend/src/renderer/web/ChatLayout.tsx). The desktop equivalent is `ChatBody` — [components/ChatBody.tsx:100-139](frontend/src/renderer/features/chat/presentation/components/ChatBody.tsx)
- Sidebar/rail: `ConversationRail` is shared by both clients. It renders `<nav>` with the header, New chat button, search box, `ul.chat-convs` rows (`data-unread`, `aria-current`, unread badge `.chat-unread`, presence dot `.chat-presence-dot[data-online]`) and `ul.chat-hits` search results. Its loading state uses `LoadingState` skeletons — [components/ConversationRail.tsx:29-86](frontend/src/renderer/features/chat/presentation/components/ConversationRail.tsx)
- Narrow-window pane switching is CSS-only, through `.chat:has(.chat-layout[data-pane='thread'])` inside media queries (`max-width` 1023/900/760 px) — [chat.css:998-1091](frontend/src/renderer/features/chat/presentation/chat.css)
- Modal: `NewConversationDialog` is mounted conditionally (`{creating && …}`). It renders `div.chat-dialog-scrim` (click outside closes it) wrapping `div role="dialog" aria-modal="true" className="chat-dialog"`. Escape is handled in `onKeyDown` — [components/NewConversationDialog.tsx:79-91](frontend/src/renderer/features/chat/presentation/components/NewConversationDialog.tsx); [ChatBody.tsx:126-137](frontend/src/renderer/features/chat/presentation/components/ChatBody.tsx)
- Popover: `ThemeMenu` is mounted conditionally as `div role="dialog" className="theme-popover"` — [components/ThemeMenu.tsx:68-69](frontend/src/renderer/features/chat/presentation/components/ThemeMenu.tsx)
- Typing indicator: none. The only matches for the word "typing" are draft-debounce comments — [application/drafts.ts:3,62](frontend/src/renderer/features/chat/application/drafts.ts)
- Other candidate targets: `Composer.tsx` (108 lines), `AttachmentView.tsx` (upload progress, `aria-valuetext`), `PresenceLabel.tsx`, `TabNotice.tsx` (the multi-tab "Use here" notice) and `LoadingState.tsx` — [frontend/src/renderer/features/chat/presentation/components/](frontend/src/renderer/features/chat/presentation/components/); [frontend/src/renderer/web/TabNotice.tsx](frontend/src/renderer/web/TabNotice.tsx)

### Inferences
- New-message enter animations can target `.chat-message` in CSS, for example `@starting-style` or a keyframe on insert. Keys are stable (`rowKey`), so existing rows will not re-animate. Because history is prepended, the animation should be limited to rows appended at the bottom (for example with a `data-new` attribute or a class set from the hook). Otherwise a "load older" page would animate 50+ rows at once.
- Height-changing enter animations interact with `useScrollAnchor`, which sets `scrollTop = scrollHeight` before paint. Transform/opacity-only animations avoid layout shifts and keep the anchor math correct.
- Mount-only rendering (`{creating && …}`, `{open && …}`) means exit animations for the dialog and popover need either delayed unmount or the native `<dialog>`/`popover` with `transition-behavior: allow-discrete`. Rail/thread switching on narrow screens is a natural fit for the View Transitions API, keyed off the `data-pane` change.
- A typing indicator would be a new feature. No protocol support for it was seen in the renderer, and the backend was not checked.
- The web `BrowserThread` lacks `memo` and the scroll anchor that desktop has. Any shared animation work should either move rows to the shared `MessageRow` or apply the same CSS to both.

### Gaps
- Typical history page size and conversation lengths were not measured. The perf test uses 102 rows (see Q3).
- Backend support for typing events was not checked.

## 3. Test, e2e, CI and existing perf tooling

### Takeaway
Vitest (happy-dom, Testing Library) runs unit and component tests. Playwright 1.63 runs e2e with `testDir: tests/e2e` and one worker, launching both real Electron (`_electron.launch`) and headless Chromium against the web server. There is no CI config in the repo. Perf tooling already exists: a startup ready reporter with `performance.mark` (`deskflow:first-render`, `deskflow:interactive`) logged as `perf.startup`/`perf.window` by main, a `perf.memory` sampler, and a component render-count test (`chat-perf.test.tsx`). There are no frame-rate or animation benchmarks.

### Cited Findings
- Scripts: `test` (vitest run), `stress` (`vitest.stress.config.ts`), `e2e` (web build, Forge package, IDB conformance build, then `playwright test`), `e2e:quick` (`playwright test` only), `e2e:reaction`, `test:idb-browser`, `test:live` (`scripts/test-live.sh`), `demo:auth`, `lint`, `typecheck` — [frontend/package.json:14-34](frontend/package.json)
- `playwright.config.ts`: `testDir: 'tests/e2e'`, timeout 30 s, `workers: 1`, `retries: 0`, reporter `list`. There are no `projects` or `use` blocks — [frontend/playwright.config.ts:1-9](frontend/playwright.config.ts)
- `playwright.demo.config.ts`: `testDir: 'tests/demo'`, 10 min timeout, `slowMo` from `DEMO_SLOWMO_MS` (default 600) — [frontend/playwright.demo.config.ts](frontend/playwright.demo.config.ts)
- Separate Vitest configs exist: `vitest.config.ts`, `vitest.stress.config.ts` and `vitest.lab.config.ts` (`tests/lab/**/*.lab.ts`, node env, 120 s timeout) — [frontend/vitest.lab.config.ts](frontend/vitest.lab.config.ts)
- E2E specs: `chat-layout`, `chat-patterns`, `chat`, `db`, `idb-conformance`, `multi-tab-lock`, `reaction-goals`, `web-auth-live`, `web-chat`, `web-parity-live`, `web-worker-chat`, plus `reaction/` and `helpers.ts` — [frontend/tests/e2e/](frontend/tests/e2e/)
- Electron launch helper: `launchApp()` uses `_electron.launch` with args `['.', --user-data-dir=<tmp>, --use-mock-keychain]` and `colorScheme: null`, and points `CHAT_AUTH_URL` at an in-process fake auth and `CHAT_SERVER` at a fake or closed loopback port. `DESKFLOW_E2E_PACKAGED=1` uses the packaged `out/Chat Learning-darwin-<arch>/…` binary — [frontend/tests/e2e/helpers.ts:15-43](frontend/tests/e2e/helpers.ts)
- Web harness pattern: a fake chat server (`fakeServer(..., {fanout:true})`), `startWebServer(...)`, `chromium.launch({headless:true})` with a 1280x900 viewport — [frontend/tests/e2e/web-worker-chat.spec.ts:15-23](frontend/tests/e2e/web-worker-chat.spec.ts)
- Playwright tracing (`context.tracing.start({screenshots, snapshots})`) is already used in `web-chat.spec.ts`, and a CDP session (`context.newCDPSession`) is used in `multi-tab-lock.spec.ts` — [frontend/tests/e2e/web-chat.spec.ts:22,93](frontend/tests/e2e/web-chat.spec.ts); [frontend/tests/e2e/multi-tab-lock.spec.ts:100](frontend/tests/e2e/multi-tab-lock.spec.ts)
- Renderer perf: `readyReporter` uses `performance.now()`, waits for the next paint (`requestAnimationFrame` then `setTimeout(0)`, with a 100 ms fallback for hidden windows), calls `performance.mark('deskflow:first-render' | 'deskflow:interactive')` and sends the marks to main via `desktop.perf.rendererReady` — [frontend/src/renderer/lib/perf.ts:1-16](frontend/src/renderer/lib/perf.ts); [frontend/src/renderer/lib/ready-reporter.ts:18-37](frontend/src/renderer/lib/ready-reporter.ts); called from [frontend/src/renderer/app/App.tsx:4-9](frontend/src/renderer/app/App.tsx)
- Main perf: `createStartupClock` logs `perf.window` (shownMs, interactiveMs) and `perf.startup` (appReadyMs, firstWindowMs, firstRenderMs, rendererInteractiveMs). `sampleMemory` logs `perf.memory` from `app.getAppMetrics()` 1 s after a window closes. The IPC channel is `perfRendererReady` — [frontend/src/main/adapters/perf/startup-clock.ts:28-60](frontend/src/main/adapters/perf/startup-clock.ts); [frontend/src/main/compose/windows.ts:28-78](frontend/src/main/compose/windows.ts)
- Component perf test "ChatPanel render cost (P2)" mocks `MessageRow`/`ChatBody` with render counters. With 102 rows it asserts that typing in the composer re-renders no rows, an upload progress event re-renders one row, and an equal status event does not re-render the body — [frontend/tests/component/chat-perf.test.tsx:11-80](frontend/tests/component/chat-perf.test.tsx)
- Stress tests: `tests/stress/chat-dal.stress.ts`, `chat-engine.stress.ts`, `reaction/` — [frontend/tests/stress/](frontend/tests/stress/)
- CI: there is no `.github/workflows` at the repo root or under `frontend/`, and no other CI config was found — `ls` of both paths
- The README asks that e2e runs go in the background with output to a log, and that two packaging jobs not run at once — [frontend/README.md:105-117](frontend/README.md)

### Inferences
- A benchmark harness fits best as a new Playwright config (for example `playwright.bench.config.ts` with `testDir: tests/bench`), following the `playwright.demo.config.ts` pattern. It can reuse `launchApp()` for Electron and the fake-server plus `startWebServer` harness for web. That keeps it out of `pnpm e2e`, which runs everything under `tests/e2e`.
- Frame metrics could come from CDP (`Tracing`/`Performance` domains, `newCDPSession` as already used) or from in-page `PerformanceObserver` (`long-animation-frame`, `event`), with `performance.mark` names in the existing `deskflow:` namespace. The `readyReporter`/`perf.*` log lines give a precedent for reporting numbers.
- Render-count regression tests (the `chat-perf.test.tsx` pattern) are a cheap guard that animation wrappers do not add extra re-renders.
- Without CI, benchmark runs are local and manual. Results would need to be saved as files (for example under `test-results/` or `artifacts/`, which both already exist in `frontend/`).

### Gaps
- `vitest.config.ts` contents (environment, includes) were not read in detail. `happy-dom` is a dev dependency, which suggests the component environment.
- `artifacts/` and `test-results/` were not inspected.

## 4. How to run the web and desktop apps locally

### Takeaway
From the repo root, `./run.sh` starts the Go backend (Docker Postgres and Redis), the web client and the Electron app. Within `frontend/`, `pnpm web` builds and serves the browser client at http://127.0.0.1:4173, and `pnpm start` runs Electron through `electron-forge start` (Vite dev server and HMR). Configuration comes from env vars `CHAT_SERVER`, `CHAT_AUTH_URL`, `NO_DESKTOP`, `CHAT_PG`, `CHAT_REDIS`, `CHAT_REDIS_DB`, `CHAT_AUTH_SECRET` and `CHAT_DEMO_PASSWORD`, kept in the git-ignored `backend/.env`.

### Cited Findings
- Root README: prerequisites are Node 24, pnpm 10.33.0, Go 1.26.10+, Docker Desktop, curl and openssl. Run `./run.sh`. `NO_DESKTOP=1 ./run.sh` or `./run.sh up --no-desktop` skips Electron. `./run.sh status|down|demo` are also available — [README.md:5-67](README.md)
- `run.sh` creates `backend/.env` (mode 600) with generated `CHAT_AUTH_SECRET`/`CHAT_DEMO_PASSWORD` and default `CHAT_SERVER`, `CHAT_AUTH_URL`, `CHAT_PG`, `CHAT_REDIS` and `CHAT_REDIS_DB` values (not reproduced here). It then runs `pnpm web` and `pnpm start </dev/null` — [run.sh:8-50,125-138](run.sh)
- Electron alone: `cd frontend && pnpm start` while the backend runs — [README.md:57](README.md)
- Frontend README: `pnpm install --frozen-lockfile`. `pnpm web` serves the browser UI and relay at http://127.0.0.1:4173 (`CHAT_SERVER`/`CHAT_AUTH_URL` override the defaults, `.env.example` gets copied to `.env`). `pnpm start` runs the macOS Electron app. `pnpm package` writes the packaged app to `out/`, and `pnpm build:mac` writes a ZIP and DMG — [frontend/README.md:12-45](frontend/README.md)
- `pnpm web` = `pnpm web:build && node --env-file-if-exists=.env .run/web-chat/server/main.mjs`. This is a production build with no Vite dev server for the web client — [frontend/package.json:16-17](frontend/package.json)
- Verification for renderer changes: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm web:build`, `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check` — [frontend/AGENTS.md](frontend/AGENTS.md) "Verification"
- Playwright setup is a one-time `pnpm exec playwright install chromium` — [README.md:86](README.md); [frontend/README.md:108](frontend/README.md)

### Inferences
- `pnpm start` runs the renderer from the Vite dev server with a relaxed CSP and React dev mode. Animation benchmarks should run against `pnpm package` output (`DESKFLOW_E2E_PACKAGED=1`) and the built web client, so the numbers reflect production React and CSP.

### Gaps
- None material.

## 5. Docs on client architecture and "client-first" design

### Takeaway
Client architecture docs exist: `frontend/docs/architecture.md`, `frontend/src/renderer/README.md` and `frontend/docs/message-flow.md`, plus design specs under `docs/superpowers/specs/`. No document in the repo mentions "client-first". The user's memory says the client-first design lives on a Notion page that is the target, with the code as the baseline to migrate from.

### Cited Findings
- Renderer README: folder ownership table. Desktop reading order is `app/App.tsx` → `ChatPanel.tsx` → `ChatBody.tsx` → `ConversationView.tsx` → `MessageRow.tsx`/`Composer.tsx`. Access is injected (`createDesktopChatAccess` vs `createBrowserChatAccess`), and both entry points import `styles.css` — [frontend/src/renderer/README.md](frontend/src/renderer/README.md)
- Architecture: renderer coordinators handle cache-first paint, 50 ms coalescing, newest-load-wins and visible-only reads, and the draft coordinator has a 300 ms debounce. ESLint enforces `application/` → no React/DOM, and `presentation/` holds components, hooks and pure display helpers — [frontend/docs/architecture.md:29-44,105,119](frontend/docs/architecture.md)
- Component placement rule: chat components go in `presentation/components/`, hooks in `presentation/hooks/`, pure helpers in `presentation/utils/`. Use aliases `@renderer/`, `@shared/` and similar, defined in `tsconfig.base.json` — [frontend/AGENTS.md](frontend/AGENTS.md) "Code organization and style"
- Shared chat shell spec: `ChatShell` is one frame shared by `WebChat` (browser) and `ChatPanel` (desktop), with a platform tag (Desktop/Browser) taken from the access `kind` — [docs/superpowers/specs/2026-11-10-shared-chat-shell-design.md:1-30](docs/superpowers/specs/2026-11-10-shared-chat-shell-design.md); used at [frontend/src/renderer/web/WebChat.tsx:55-79](frontend/src/renderer/web/WebChat.tsx)
- Other specs and plans: `2026-11-10-browser-parity-design.md`, `2026-11-10-chat-presence-design.md`, `2026-11-09-auth-login-design.md`, and plans in `docs/superpowers/plans/`. A referenced `2026-11-10-chat-ui-polish-design.md` is not in `docs/superpowers/specs/` — [docs/superpowers/specs/](docs/superpowers/specs/)
- grep for "client-first|client first" over `docs/`, `frontend/docs/`, `README.md` and `frontend/src` found nothing

### Inferences
- An animation design doc would fit as `docs/superpowers/specs/<date>-chat-motion-design.md`, following the existing spec convention. New hooks (for example a reduced-motion hook or a "new row" marker) belong in `presentation/hooks/`, and pure timing helpers in `presentation/utils/`.

### Gaps
- The Notion "client-first" page was not read (out of scope for a local survey), so whether it specifies motion or perf targets is unknown.
- `frontend/docs/message-flow.md` and the browser-parity spec were not read in full.
