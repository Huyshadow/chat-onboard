# Browser Parity, Search, Tab Screens and Presence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The browser app gets the desktop's conversation list, "New chat", message search and peer presence, and shows a themed screen when the chat is open in another tab.

**Architecture:** The Node bridge (`scripts/web/`) proxies the account service's directory through fixed same-origin routes, because the page's CSP allows only its own origin. The renderer depends on a narrow `DirectoryPort` (desktop: IPC, browser: bridge `fetch`) and one shared `ConversationRail`. Search runs in the page over the messages the page already holds. Presence adds one Go route and one method on the same port.

**Tech Stack:** TypeScript, React, Vitest + Testing Library, Playwright, zod, Node `http`; Go (`net/http`, pgx, go-redis).

**Specs:** `docs/superpowers/specs/2026-11-10-browser-parity-design.md` and `docs/superpowers/specs/2026-11-10-chat-presence-design.md`. Read both before starting.

## Global Constraints

- The page's CSP does not change: `connect-src 'self' ws://host`. The page and the Worker only ever call their own origin.
- The bridge forwards only fixed upstream paths chosen by the bridge: `GET /conversations`, `GET /users/search`, `POST /conversations`, and (Task 8) `GET /presence`. The path is never taken from the request.
- A bridge `POST` is refused unless `req.headers.origin === url` (same check as the auth routes). `limit` is clamped to `SEARCH_HITS` (5). `users` is at most 100.
- Error codes stay `session_ended`, `bad_request`, `unknown_member`, `unavailable`. Only `session_ended` signs the user out. Directory timeout is 10 s (`DIRECTORY_TIMEOUT_MS`).
- Desktop IPC codes seen by the dialog are unchanged: `E_CHAT_NOT_CONFIGURED`, `E_CHAT_UNAVAILABLE`, `E_NOT_FOUND`, `E_VALIDATION`.
- Search: a query needs at least `MIN_QUERY` (2) characters in the people dialog; message hits are capped at `MAX_SEARCH_HITS` (50), newest first; the matcher is `bodyMatcher` (folded words, all must match).
- Presence: direct chats only; poll every 20 s; at most 100 users per call and per chunk; a failed poll keeps the last answer; TTL is 30 s (the "off" lag).
- No unread badges, attachments, drafts or history paging in the browser.
- Follow `frontend/AGENTS.md`: neutral `chat` naming, source aliases (`@chat/`, `@renderer/`, `@shared/`, ...) instead of `../..`, no new barrels, components in `presentation/components/`, hooks in `presentation/hooks/`, pure helpers in `presentation/utils/`.
- Never write a literal connection string or credential into a file, commit or message. Backend tests read `$CHAT_PG` (see `frontend/scripts/test-live.sh` for how the live runner sets it); refer to it by name only.
- Verification for every frontend task: `pnpm lint`, `pnpm typecheck`, `pnpm test`. Renderer-touching tasks also run `pnpm web:build`.
- Every commit message ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`; PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Review Focus

1. A search text with `&`, `#`, `%`, spaces or accents, and one under 2 characters, sent through `/api/directory/users` (Task 1).
2. The session ending while the dialog or list is open: a 401 must sign the page out, never show "unavailable" (Tasks 1, 4).
3. A brand-new chat with no messages: it stays selected across polls, can be sent into, and disappears cleanly if the directory stops listing it (Task 4).
4. Search with upper case, accents, a whitespace-only query, a pending message, and 10,000 loaded messages (Task 5).
5. A tab whose status goes `online → elsewhere → online → off → elsewhere` shows the right variant each time (Task 6). Presence for a stranger, a left member, a disabled user, 101 names, duplicates and the caller (Task 7).

## Delivery

One stacked draft PR per task, each branch based on the previous one, the first on `feat/browser-parity-search-tabs` (which carries the specs and this plan, PR base `main`). Use the `stacked-prs` skill. Before creating any PR run `gh pr list --head <branch>` for every branch and report what exists. Branches: `feat/bp-1-bridge-directory`, `feat/bp-2-directory-port`, `feat/bp-3-conversation-rail`, `feat/bp-4-browser-list-create`, `feat/bp-5-browser-search`, `feat/bp-6-tab-notice`, `feat/bp-7-presence-backend`, `feat/bp-8-presence-ui`.

---

### Task 1: Bridge directory routes

**Files:**
- Create: `frontend/scripts/web/directory-bridge.ts`
- Modify: `frontend/scripts/web/server.ts` (route `/api/directory/*`, new `directoryFetch` option)
- Test: `frontend/tests/unit/scripts/directory-bridge.test.ts`, `frontend/tests/unit/scripts/web-server.test.ts`

**Interfaces:**
- Consumes: `AuthBridge.token(req): Promise<BridgeReply>` from `scripts/web/auth-bridge.ts` (200 body `{ accessToken: string }`, 401 means session ended); `createDirectoryClient`, `DirectoryError`, `DirectoryErrorCode` from `@chat/adapters/directory/directory-client`; `SEARCH_HITS` from `@shared/ipc/channels/chat`.
- Produces:
  ```ts
  export interface DirectoryBridge {
    conversations(req: BridgeRequest): Promise<BridgeReply>;
    users(req: BridgeRequest, query: { q: string | null; limit: string | null }): Promise<BridgeReply>;
    create(req: BridgeRequest): Promise<BridgeReply>; // req.body is the parsed JSON
  }
  export function createDirectoryBridge(deps: { bridge: Pick<AuthBridge, 'token'>; baseUrl: string; fetch?: typeof fetch }): DirectoryBridge;
  ```
  Reply bodies (all `cookies: []`): `users` → `{ users: { id, displayName }[], total }`; `conversations` → `{ conversations: { convId, kind, title, peer, memberCount }[] }`; `create` → `{ convId, kind, title, created }`; any failure → `{ error: DirectoryErrorCode }` with status 401 `session_ended`, 400 `bad_request`, 404 `unknown_member`, 503 `unavailable`. HTTP routes: `GET /api/directory/users?q=&limit=`, `GET|POST /api/directory/conversations`.

- [ ] **Step 1: Write failing tests in `directory-bridge.test.ts`** with a fake `fetch` that records upstream URL, method and `authorization`. Cases (names are the `it` titles): `users calls GET /users/search with the access token and encodes q` (q `a&b #%é` arrives as one encoded `q`), `users rejects q under 2 or over 64 characters with bad_request before calling upstream`, `users clamps limit to 5 and ignores a non-numeric limit`, `conversations maps the upstream list to camelCase`, `create forwards kind, title and members and returns convId`, `create rejects an unknown key, a bad kind, 0 or 101 members, a title over 200 with bad_request`, `a 401 from token becomes session_ended`, `a 401 from upstream becomes session_ended`, `a 5xx, a timeout or a bad upstream body becomes unavailable`, `an upstream unknown_member becomes 404 unknown_member`, `no request path or header is forwarded beyond the fixed upstream path`.
- [ ] **Step 2: Run** `pnpm exec vitest run tests/unit/scripts/directory-bridge.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `createDirectoryBridge`** in `directory-bridge.ts`. Per call: `bridge.token(req)` (non-200 → 401 `session_ended` if status 401, else `unavailable`; a 200 without a string `accessToken` is `unavailable`), then `createDirectoryClient({ baseUrl, getToken: async () => token, fetch })` and its `search` / `list` / `create`. Validate `q`, `limit` and the create body with zod (`.strict()`, same bounds as `chatCreateConversation.request` in `src/shared/ipc/channels/chat.ts`). Map `DirectoryError.code` to the statuses above.
- [ ] **Step 4: Write failing tests in `web-server.test.ts`** (inside the existing server `describe`, using the `createAuth` seam plus a new `directoryFetch` option): `GET /api/directory/users` with the session cookies reaches the fake upstream with `Bearer access-N`; `POST /api/directory/conversations` without a same-origin `Origin` is 403; wrong method is 405; `/api/directory/anything-else` is 404; no cookie is 401 `session_ended`; responses carry the existing `Cache-Control: no-store` and CSP headers.
- [ ] **Step 5: Run** the two test files. Expected: the new `web-server` cases FAIL.
- [ ] **Step 6: Wire `server.ts`**: build `createDirectoryBridge({ bridge, baseUrl: options.authUrl, fetch: options.directoryFetch })`; add `directoryRoute(req, res, name)` beside `authRoute` (same cookie jar, `HttpError`s, origin rule for non-GET, `readJson` for POST); dispatch on `target.pathname.startsWith('/api/directory/')` before the GET-only gate. Add `directoryFetch?: typeof fetch` to the options (test seam, like `createAuth`).
- [ ] **Step 7: Run** `pnpm exec vitest run tests/unit/scripts && pnpm lint && pnpm typecheck`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(web): bridge routes for the account directory`.

### Task 2: `DirectoryPort` and the desktop adapter

**Files:**
- Create: `frontend/src/renderer/features/chat/application/directory-port.ts`, `frontend/src/renderer/features/chat/adapters/desktop/desktop-directory.ts`, `frontend/src/renderer/features/chat/presentation/hooks/useDesktopOnline.ts`
- Modify: `adapters/desktop/desktop-chat-access.ts` (add `directory`), `presentation/components/NewConversationDialog.tsx`, `presentation/hooks/useConversationTitles.ts`, `presentation/components/ChatBody.tsx`
- Test: `frontend/tests/component/new-conversation.test.tsx` (add one case); the existing component tests are the regression check.

**Interfaces:**
- Produces:
  ```ts
  export interface Person { id: string; displayName: string }
  export interface NewConversationRequest { kind: 'direct' | 'group'; title?: string; members: string[] }
  export interface DirectoryPort {
    conversations(): Promise<AccessResult<{ items: ConversationTitle[] }>>;
    searchUsers(req: { query: string }): Promise<AccessResult<{ users: Person[]; total: number }>>;
    createConversation(req: NewConversationRequest): Promise<AccessResult<{ convId: number; kind: 'direct' | 'group'; title: string | null; created: boolean }>>;
  }
  export function createDesktopDirectory(chat: Pick<DesktopApi['chat'], 'conversationTitles' | 'searchUsers' | 'createConversation'>): DirectoryPort;
  export function useDesktopOnline(access: Pick<DesktopRendererAccess, 'chat'>): boolean;
  // changed signatures
  export function useConversationTitles(directory: DirectoryPort, identity: string, online: boolean): [ConversationTitle[], () => void];
  // NewConversationDialog props: { directory: DirectoryPort; directChats; onOpen; onClose }  (was `access`)
  ```
  `AccessResult` and `ConversationTitle` come from `chat-access.ts` and `@shared/ipc/channels/chat`.

- [ ] **Step 1: Write the failing test** in `new-conversation.test.tsx`: `renders and creates through a stub DirectoryPort with no desktop access` renders `<NewConversationDialog directory={stub} directChats={new Map()} onOpen={onOpen} onClose={onClose} />`, types `bo`, expects the stub's `searchUsers` called with `{ query: 'bo' }`, picks Bob and expects `createConversation` called with `{ kind: 'direct', members: ['bob'] }` and `onOpen(7)`.
- [ ] **Step 2: Run** `pnpm exec vitest run tests/component/new-conversation.test.tsx`. Expected: FAIL (the dialog still wants `access`).
- [ ] **Step 3: Implement** the port file and `createDesktopDirectory` (a rename of `conversationTitles` to `conversations`, the other two pass through). Add `directory: createDesktopDirectory(api.chat)` to `createDesktopChatAccess` and `directory: DirectoryPort` to `DesktopRendererAccess`.
- [ ] **Step 4: Refactor the dialog and hook** to take the port. `useConversationTitles` reloads when `online` goes false→true (replacing its own `onStatus` subscription); `useDesktopOnline` holds that subscription (`access.chat.onStatus`, `state === 'online'`). `ChatBody` passes `access.directory` and `useDesktopOnline(access)`.
- [ ] **Step 5: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build`. Expected: PASS, with no test other than the new one edited.
- [ ] **Step 6: Commit** `refactor(chat): the dialog and titles depend on a DirectoryPort`.

### Task 3: `ConversationRail` and row merging

**Files:**
- Create: `presentation/components/ConversationRail.tsx`, `presentation/utils/rail-rows.ts` (all under `frontend/src/renderer/features/chat/`)
- Modify: `presentation/components/ChatBody.tsx`
- Test: `frontend/tests/component/conversation-rail.test.tsx`, `frontend/tests/unit/chat/rail-rows.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // rail-rows.ts
  export interface KnownConversation { convId: number; preview: string | null; lastTs: number | null; unread: number }
  export interface RailRow { convId: number; title: string | null; kind: 'direct' | 'group'; preview: string | null; lastTs: number | null; unread: number }
  /** Directory-only conversations first (as ChatBody's `fresh` today), then `known` in its order; null while neither has loaded. */
  export function mergeRows(known: KnownConversation[] | null, titles: ConversationTitle[]): RailRow[] | null;
  // ConversationRail.tsx
  export interface RailHit { convId: number; seq: number; sender: string; body: string; ts: number }
  export interface RailSearch { query: string; onQuery(query: string): void; hits: RailHit[] | null; emptyText: string }
  export interface ConversationRailProps {
    rows: RailRow[] | null; selected: number | null; onSelect(convId: number): void;
    onNew(): void; creating: boolean; search: RailSearch | null; // null hides the search box
  }
  export function ConversationRail(props: ConversationRailProps): JSX.Element;
  ```
  The markup, class names, ARIA names ("Conversations" nav, "New chat", "Search messages") and `data-*` attributes are exactly what `ChatBody` renders today, so no test selector changes.

- [ ] **Step 1: Write failing tests.** `rail-rows.test.ts`: `a directory-only conversation comes first`, `a known conversation takes its title and kind`, `returns null while neither source has loaded`, `keeps the known order`. `conversation-rail.test.tsx`: `renders titled rows with preview, time and unread`, `shows the loading state for null rows and "No conversations yet." for an empty list`, `hides the search box when search is null`, `shows hits instead of rows when hits is set, and emptyText when it is empty`, `selecting a hit or row calls onSelect`, `New chat has aria-expanded from creating`.
- [ ] **Step 2: Run** both files. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** `mergeRows` (lift the `rows` memo, `titleOf` and `directChats` logic out of `ChatBody`) and `ConversationRail` (lift the `<nav>` out of `ChatBody`). `ChatBody` renders the rail with `search={{ query, onQuery: setQuery, hits, emptyText: 'No cached message matches.' }}`.
- [ ] **Step 4: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build`. Expected: PASS; the existing `chat-panel`, `chat-redesign`, `chat-history` and `new-conversation` tests pass unedited.
- [ ] **Step 5: Commit** `refactor(chat): extract ConversationRail and mergeRows from ChatBody`.

### Task 4: Browser list, New chat, selection

**Files:**
- Create: `adapters/web/directory-api.ts` (under `frontend/src/renderer/features/chat/`), `frontend/tests/web/directory-api.test.ts`, `frontend/tests/e2e/web-parity-live.spec.ts`
- Modify: `adapters/web/api.ts`, `adapters/web/worker-api.ts`, `adapters/web/chat-access.ts`, `application/chat-access.ts` (`BrowserChatAccess`), `application/browser-chat.ts`, `frontend/src/renderer/web/WebChat.tsx`, `frontend/src/renderer/web/main.tsx`, `presentation/utils/rail-rows.ts` (add `knownFromLoaded`), `frontend/docs/message-flow.md` (one line)
- Test: `frontend/tests/web/browser-chat-application.test.ts`, `frontend/tests/web/worker-api.test.ts`, `frontend/tests/component/web-chat.test.tsx`, `frontend/tests/unit/chat/rail-rows.test.ts`; update `frontend/tests/e2e/web-auth-live.spec.ts` and any spec that clicks `Conversation 1` or relies on it being preselected (`rg "Conversation 1" tests`).

**Interfaces:**
- Consumes: Task 1 routes; Tasks 2 and 3 port, hook and rail.
- Produces:
  ```ts
  export function createWebDirectory(opts?: { fetch?: typeof fetch; onSessionEnded?: () => void }): DirectoryPort;
  // WebChatApi / WorkerChatApi / BrowserChatAccess gain:
  loaded(): readonly ChatViewMessage[]; // every message the page holds, all conversations, unsliced
  // BrowserChatDeps gains:  directoryIds(): ReadonlySet<number>;
  // BrowserChatView gains:  loaded: readonly ChatViewMessage[];  (selected may now be undefined at start)
  // rail-rows.ts gains:
  export function knownFromLoaded(conversations: number[], loaded: readonly ChatViewMessage[]): KnownConversation[]; // preview = newest sent/pending body, lastTs = its ts, unread 0, newest lastTs first, no-message ones last
  // WebChat props gain:  directory: DirectoryPort
  ```
  `createWebDirectory` calls `/api/directory/*` with `credentials: 'same-origin'`, a 10 s `AbortSignal.timeout`, and maps bridge errors to the desktop IPC codes: `session_ended` → `E_CHAT_NOT_CONFIGURED` (and calls `onSessionEnded`), `unknown_member` → `E_NOT_FOUND`, `bad_request` → `E_VALIDATION`, anything else → `E_CHAT_UNAVAILABLE`. If ESLint forbids the renderer importing `DIRECTORY_TIMEOUT_MS` from `@chat/adapters/directory/directory-client`, move the constant to `@shared/limits` and import it from both.

- [ ] **Step 1: Write failing tests.**
  - `directory-api.test.ts`: `searchUsers GETs /api/directory/users with an encoded q`, `createConversation POSTs JSON and returns convId`, `conversations returns items`, `a session_ended reply calls onSessionEnded and returns E_CHAT_NOT_CONFIGURED`, `a network failure or timeout returns E_CHAT_UNAVAILABLE`, `a malformed body returns E_CHAT_UNAVAILABLE`.
  - `worker-api.test.ts`: `loaded() returns messages of every conversation, unsliced, including pending`.
  - `browser-chat-application.test.ts`: `nothing is selected at start`, `a selected conversation the worker does not list stays selected while directoryIds has it`, `a selection that is in neither source is cleared`, `view carries loaded`. Update existing cases that assume `selected === 1`.
  - `rail-rows.test.ts`: `knownFromLoaded` orders by newest message and puts empty conversations last.
  - `web-chat.test.tsx`: `lists directory titles and last-message previews`, `a directory-only chat appears and is selectable`, `New chat opens the dialog, creates a chat and selects it`, `the first screen shows "Start a conversation" with nothing selected`, `session_ended from the directory signs the page out`.
- [ ] **Step 2: Run** `pnpm exec vitest run tests/web tests/component/web-chat.test.tsx tests/unit/chat/rail-rows.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `createWebDirectory`, `loaded()` on the three API layers (the page's message map in `worker-api.ts`), and the coordinator changes in `browser-chat.ts`: drop the `?? 1` default and the "fall back to 1 or the first" rule; `apply()` keeps `selected` when `next.conversations` includes it or `deps.directoryIds().has(selected)`, else sets `undefined`.
- [ ] **Step 4: Rebuild `WebBody`** on `ConversationRail`, `mergeRows(knownFromLoaded(...), titles)`, `useConversationTitles(directory, user, snapshot.state === 'online')` and `NewConversationDialog`. Thread header shows the directory title and `Direct message` or `N members`, like `ConversationView`. `search` is `null` for now. After creating, call `coordinator.selectConversation(convId)` and reload titles. `WebChat` keeps a ref of directory ids for `directoryIds`, builds the coordinator with it, and on `onSessionEnded` runs the same path as a revoked session (`setAccount(null)`, `void auth.logout()`, notice `SESSION_ENDED`). `main.tsx` passes `directory={createWebDirectory({ onSessionEnded })}` through a small state bridge, or builds it inside `WebChat` from an injected factory; pick the one that keeps `WebChat` testable with a stub port.
- [ ] **Step 5: Write the live e2e** `web-parity-live.spec.ts` (skips without `DESKFLOW_WEB_E2E_SERVER` and `DESKFLOW_WEB_E2E_PASSWORD`, like `web-auth-live.spec.ts`): alice finds bob in New chat, creates a direct chat, sends `hello bob` into it while it has no messages, and bob's browser shows it. This proves the Worker accepts a send into a conversation it has not listed (spec risk). If it fails, stop and report: the fix belongs in `src/chat/browser-runtime.ts` and changes this plan's size.
- [ ] **Step 6: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build`, then `bash scripts/test-live.sh ui`. Expected: PASS. If the live runner cannot run here, say so; do not call the e2e passing.
- [ ] **Step 7: Commit** `feat(web): conversation list, New chat and selection through the directory`.

### Task 5: Browser message search

**Files:**
- Create: `frontend/src/shared/text/body-matcher.ts`, `frontend/src/renderer/features/chat/application/loaded-search.ts`
- Modify: `adapters/search/search-core.ts` (import and re-export nothing; use the shared matcher), `frontend/src/renderer/web/WebChat.tsx`, `frontend/tests/web/chat-cache.test.ts` (import path)
- Test: `frontend/tests/unit/chat/body-matcher.test.ts`, `frontend/tests/unit/chat/loaded-search.test.ts`, `frontend/tests/component/web-chat.test.tsx`; extend `web-parity-live.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  // @shared/text/body-matcher
  export function bodyMatcher(query: string): ((folded: string) => boolean) | null; // moved verbatim from search-core.ts
  // loaded-search.ts
  export function searchLoaded(messages: readonly ChatViewMessage[], query: string, limit?: number): RailHit[]; // limit defaults to MAX_SEARCH_HITS
  ```
  `searchLoaded` skips messages with `seq === null` (pending or failed), folds each body with `foldTerm`, returns newest first by `ts`.

- [ ] **Step 1: Write failing tests.** `body-matcher.test.ts`: `tieng viet finds tiếng Việt`, `every word must match`, `blank query returns null`. `loaded-search.test.ts`: `finds accent-folded words across conversations`, `is newest first and capped at the limit`, `a pending or failed message is not a hit`, `a whitespace-only query returns []`, `searches 10,000 messages in under 200 ms` (assert the result, and the time loosely). `web-chat.test.tsx`: `typing in Search messages shows hits and choosing one opens its conversation`, `a miss shows "No loaded message matches."`, `clearing the box restores the list`.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Move `bodyMatcher`** to `@shared/text/body-matcher` and point `search-core.ts` and `tests/web/chat-cache.test.ts` at it. Implement `searchLoaded`. In `WebBody`, add `query` state and `hits = useMemo(() => query.trim() ? searchLoaded(loaded, query) : null, ...)`; pass `search={{ query, onQuery, hits, emptyText: 'No loaded message matches.' }}` to the rail.
- [ ] **Step 4: Extend the live e2e:** after the Task 4 send, bob searches `hello` and the hit opens the chat.
- [ ] **Step 5: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build` (and the live runner if available). Expected: PASS, including the desktop search tests against the shared matcher.
- [ ] **Step 6: Commit** `feat(web): search the messages the browser holds`.

### Task 6: Other-tab screens

**Files:**
- Create: `frontend/src/renderer/web/TabNotice.tsx`
- Modify: `frontend/src/renderer/web/WorkerGate.tsx`, `frontend/src/renderer/features/chat/presentation/chat.css`, `frontend/docs/message-flow.md` (the "another tab" paragraph)
- Test: `frontend/tests/component/tab-notice.test.tsx`, `frontend/tests/component/worker-gate.test.tsx`; update the existing second-tab e2e (`rg "open in another tab" tests`)

**Interfaces:**
- Produces:
  ```ts
  export type TabNoticeVariant = 'elsewhere' | 'displaced' | 'error';
  export function TabNotice(props: { variant: TabNoticeVariant; message?: string; onUseHere(): void; onReload(): void }): JSX.Element;
  ```
  Copy: `elsewhere` → heading "Chat is open in another tab", text "Only one tab can run the chat at a time.", button "Use here". `displaced` → heading "Chat moved to another tab", text "Using it here moves the chat back and puts the other tab on hold.", button "Use here". `error` → `role="alert"` with `message` and a "Reload" button. The card sits in the same frame as the shell: platform tag and theme menu (reuse `PlatformTag` and `ThemeMenu` as `ChatShell` does, theme from `themeStore`/`applyTheme`), redesign tokens only.

- [ ] **Step 1: Write failing tests.** `tab-notice.test.tsx`: copy and heading level per variant, `the Use here button takes focus on appear`, `Use here calls onUseHere`, `error variant has role alert and Reload calls onReload`, `the theme menu is present`. `worker-gate.test.tsx` (drive a fake `WorkerChatApi.onStatus`): `off then elsewhere shows the elsewhere variant`, `online then elsewhere shows displaced`, `syncing then elsewhere shows displaced`, `online then off then elsewhere shows elsewhere`, `elsewhere then online shows the children again`, `error shows the error variant`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** `TabNotice` and the `.tab-notice` rules in `chat.css`. In `WorkerGate` keep a `ranHere` ref: set on `connecting | syncing | online`, cleared on `off | signedOut`; on `elsewhere` choose `displaced` if set, else `elsewhere`. No change to the Worker protocol.
- [ ] **Step 4: Update the second-tab e2e** to the new headings, and assert that the displaced tab shows "Chat moved to another tab" after "Use here" in the other tab.
- [ ] **Step 5: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build`, then the updated e2e (`pnpm exec playwright test <file>`). Expected: PASS.
- [ ] **Step 6: Commit** `feat(web): themed other-tab screens with a displaced variant`.

### Task 7: Presence backend

**Files:**
- Create: `backend/internal/core/adapters/http/directory/presence.go`
- Modify: `backend/internal/core/adapters/postgres/directory.go` (add `SharedActivePeers`), `backend/internal/core/adapters/http/directory/handler.go` (`Config.Presence`, route), `backend/cmd/chat/authsvc.go` (wire it, mux `/presence`)
- Test: `backend/internal/core/adapters/http/directory/handler_test.go`, `backend/internal/core/adapters/postgres/directory_test.go` (if absent, create it beside `directory.go`), `backend/cmd/chat/authsvc_test.go`

**Interfaces:**
- Produces:
  ```go
  // postgres: users that share an active (left_at IS NULL) conversation with user, among candidates; excludes user and disabled accounts (users.disabled_at IS NOT NULL).
  func (p *Pool) SharedActivePeers(ctx context.Context, user string, candidates []string) ([]string, error)
  // directory:
  type PresenceReader interface { Lookup(ctx context.Context, user string) ([]presence.Session, error) } // satisfied by core/adapters/redis.Presence
  // Config gains: Presence PresenceReader
  // GET /presence?users=a,b,c  ->  200 {"online": ["a","c"]}, sorted
  ```
  Rules: names are comma-separated, trimmed, empties dropped, duplicates and the caller ignored; more than 100 distinct names or a name over 64 characters is 400 `bad_request`; no names is `{"online": []}`; a `Lookup` error is 500 `internal` (never a false offline); a nil `Presence` answers 503 `unavailable`; a user is online when `Lookup` returns at least one session; unauthenticated is 401 `session_ended` (it goes through `s.authed`).

- [ ] **Step 1: Write failing tests** (real Postgres via `testenv.PGURL`, which skips without `$CHAT_PG`; a stub `PresenceReader` that returns sessions per user). `handler_test.go`: `a peer who shares a conversation and has a session is online`, `a peer with no session is not`, `a stranger with a session is not reported`, `a member who left is not reported`, `a disabled peer with a lingering session is not reported`, `the caller and duplicates are ignored`, `100 distinct names are accepted and 101 are 400`, `a name over 64 characters is 400`, `an empty users list returns an empty online list`, `a Lookup error is 500 and not an empty answer`, `no token is 401 session_ended`, `a nil Presence is 503`. `authsvc_test.go`: add `/presence?users=ab` to the paths served on the auth listener.
- [ ] **Step 2: Run** `cd backend && go test -p 1 ./internal/core/adapters/http/directory/ -run Presence -v` with `$CHAT_PG` exported as `scripts/test-live.sh` does. Expected: FAIL (compile error, then failing cases).
- [ ] **Step 3: Implement** `SharedActivePeers` (one query: join `conv_members` for the caller with `conv_members` for candidates on `conv_id`, both `left_at IS NULL`, candidates via `= ANY($2)`, join `users` for `disabled_at IS NULL`, `DISTINCT`), the handler in `presence.go`, `Config.Presence`, the `GET /presence` registration in `New`, and in `authsvc.go` `Presence: <core redis adapter>.NewPresence(rdb)` and `mux.Handle("/presence", dir)`. Confirm the `users.disabled_at` column name in `backend/migrations/001_init.sql` first.
- [ ] **Step 4: Run** `go vet ./... && go test -p 1 ./internal/core/adapters/http/directory/ ./internal/core/adapters/postgres/ ./cmd/chat/ ./internal/architecture/`. Expected: PASS (the architecture test confirms the handler imports are allowed).
- [ ] **Step 5: Commit** `feat(directory): GET /presence for people who share a conversation`.

### Task 8: Presence in the apps

**Files:**
- Create: `presentation/hooks/usePresence.ts`, `presentation/components/PresenceLabel.tsx` (under `frontend/src/renderer/features/chat/`)
- Modify: `frontend/src/chat/adapters/directory/directory-client.ts` (`presence`), `frontend/src/shared/ipc/channel-names.ts`, `frontend/src/shared/ipc/channels/chat.ts`, `frontend/src/shared/ipc/channels/index.ts`, `frontend/src/shared/desktop-api.ts`, `frontend/src/preload/preload.ts`, `frontend/src/main/adapters/ipc/handlers/chat.ts`, `frontend/src/main/compose/chat.ts`, `frontend/scripts/web/directory-bridge.ts` and `server.ts`, `application/directory-port.ts`, `adapters/desktop/desktop-directory.ts`, `adapters/web/directory-api.ts`, `presentation/utils/rail-rows.ts` (`RailRow.peer`), `ConversationRail.tsx`, `ConversationView.tsx`, `ChatBody.tsx`, `WebChat.tsx`, `presentation/chat.css`
- Test: `frontend/tests/component/use-presence.test.tsx`, `frontend/tests/component/presence-ui.test.tsx`, `frontend/tests/unit/scripts/directory-bridge.test.ts`, `frontend/tests/unit/scripts/web-server.test.ts`, the directory-client and IPC handler tests that exist for `conversationTitles` (`rg "conversationTitles" tests`); extend `web-parity-live.spec.ts`

**Interfaces:**
- Consumes: Task 7's `GET /presence`; Tasks 1–4 bridge, port and rail.
- Produces:
  ```ts
  // DirectoryPort gains:
  presence(req: { users: string[] }): Promise<AccessResult<{ online: string[] }>>;
  // DirectoryClient (directory-client.ts) gains:
  presence(users: string[]): Promise<string[]>;
  // IPC: chatPresence  name 'chat:presence'  request { users: ChatUser[] (max 100) }  response { online: ChatUser[] (max 100) }  errors E_CHAT_NOT_CONFIGURED, E_CHAT_UNAVAILABLE  timeoutMs 12_000  log []
  // DirectoryBridge gains:  presence(req: BridgeRequest, query: { users: string | null }): Promise<BridgeReply>;  GET /api/directory/presence?users=a,b -> { online: string[] }
  export const PRESENCE_POLL_MS = 20_000;
  export const PRESENCE_CHUNK = 100;
  export function usePresence(directory: DirectoryPort, identity: string, users: readonly string[], online: boolean): ReadonlyMap<string, boolean>; // a user is absent until the first answer
  export function PresenceLabel(props: { online: boolean | undefined }): JSX.Element | null; // "● Active now" / "○ Offline" / null when undefined
  // RailRow gains:  peer: string | null;  ConversationRail props gain:  presence?: ReadonlyMap<string, boolean>
  // ConversationView and the browser thread header gain:  presence?: boolean
  ```

- [ ] **Step 1: Write failing tests.**
  - `use-presence.test.tsx` (fake timers): `polls at once on mount and every 20 s`, `splits 250 users into three calls of at most 100`, `polls again when the user set changes`, `pauses while the document is hidden and refreshes when it becomes visible`, `refreshes when online goes false to true`, `a failed poll keeps the last answer and sets no false offline`, `a user is absent until the first answer`.
  - `presence-ui.test.tsx`: `a direct row shows an Online or Offline dot with an accessible name`, `a group row has no dot`, `the direct thread header shows Active now, Offline, or nothing before an answer`, `a group header shows no presence`; the same cases render through the desktop `ChatBody` and the browser `WebBody`.
  - Bridge: `presence calls GET /presence with the token and users clamped to 100`, `101 names is bad_request`, the same auth, origin and 404 cases as the other routes.
  - Directory client: `presence parses {online: []}` and `a bad body is unavailable`. IPC handler: `chat:presence forwards to the directory and maps session_ended like conversationTitles`, and the contract test that enumerates channels includes `chat:presence`.
- [ ] **Step 2: Run** `pnpm exec vitest run tests/component/use-presence.test.tsx tests/component/presence-ui.test.tsx tests/unit/scripts`. Expected: FAIL.
- [ ] **Step 3: Implement the data path:** `directory-client.ts` `presence`; the `chatPresence` channel (name, definition, index, `desktop-api` type, preload, main handler via `viaDirectory`, compose map); the bridge method and `/api/directory/presence` route; `DirectoryPort.presence` in the desktop and web adapters.
- [ ] **Step 4: Implement the UI:** `usePresence`; `PresenceLabel`; `.chat-presence` dot and header styles in `chat.css` using existing tokens; `RailRow.peer` (set in `mergeRows` from `ConversationTitle.peer`); the dot in `ConversationRail`; the status line in `chat-thread-header` of `ConversationView.tsx` and the browser header. `ChatBody` and `WebBody` call `usePresence(directory, identity, peers, online)` where `peers` is the `peer` of every direct row, and pass the map to the rail and the open thread.
- [ ] **Step 5: Extend the live e2e:** alice sees bob `Offline` (his browser closed), then bob signs in and alice sees `Active now` within one poll. Use a short poll interval via an injectable `pollMs` default `PRESENCE_POLL_MS` rather than waiting 20 s.
- [ ] **Step 6: Run** `pnpm test && pnpm lint && pnpm typecheck && pnpm web:build`, the live runner if available, and `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`. Expected: PASS. Report anything not run.
- [ ] **Step 7: Commit** `feat(chat): show whether the other person is online`.
