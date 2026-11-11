# Web chat hooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `src/renderer/web/WebChat.tsx` into a thin composition by moving session, polling and directory logic into hooks and one plain `application/` module, and drop the "About browser sessions" note.

**Architecture:** Existing layers stay. Pure rules go in `application/` (no React, enforced by ESLint); React bindings go in `presentation/hooks/`; the page components in `src/renderer/web/` only wire them. Behavior is unchanged except the note's removal.

**Tech Stack:** React 19, TypeScript, Vitest (`node` project for `tests/web/**/*.test.ts`, `component` project / happy-dom for `tests/component/**/*.test.tsx`), `@testing-library/react`, pnpm.

**Spec:** `docs/superpowers/specs/2026-11-11-web-chat-hooks-design.md`

## Global Constraints

- All paths are relative to `frontend/`. Run commands from there.
- Behavior unchanged, except removing the "About browser sessions" note (Task 5, own commit).
- Imports use aliases (`@renderer/`, `@shared/`), not two-or-more `../`; nearby imports stay relative. No barrels.
- `application/` modules import only siblings and `@shared/chat-view` (ESLint `application` rule). Hooks import port types, never concrete adapters' runtime code.
- Existing tests `tests/component/web-chat.test.tsx`, `tests/component/web-chat-worker.test.tsx`, `tests/web/browser-chat-application.test.ts` must pass **unmodified** (Task 5 adds one new test to `web-chat.test.tsx`, nothing else changes there).
- Every task ends green on `pnpm lint && pnpm typecheck && pnpm test`, then `bash scripts/codegraph.sh sync`.
- One stacked branch per task, each based on the previous one. Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Never write literal connection strings or credentials into any file (CLAUDE.md).

## Review Focus

1. A chat the person just made, whose directory list arrives without it: it is dropped, not kept forever (Task 1).
2. `endSession` called twice while the first is still running: one logout, one notice (Task 3).
3. The page unmounts while session restore is retrying: no further `session()` call, no state update (Task 3).
4. The `access` prop changes: the old coordinator is disposed and a stale in-flight poll is dropped (Task 4).
5. The directory hook unmounts: the page stops protecting directory-only selections (`setDirectoryIds` gets an empty set) (Task 2).

## File Structure

| File | Change |
| --- | --- |
| `src/renderer/features/chat/application/known-conversations.ts` | create (Task 1) |
| `src/renderer/features/chat/presentation/hooks/useDirectoryConversations.ts` | create (Task 2) |
| `src/renderer/features/chat/presentation/hooks/useWebSession.ts` | create (Task 3) |
| `src/renderer/features/chat/presentation/hooks/useBrowserChat.ts` | create (Task 4) |
| `src/renderer/web/useThemeChoice.ts` | create (Task 4; beside `themeStore.ts`, which it wraps) |
| `src/renderer/web/ChatLayout.tsx`, `BrowserThread.tsx` | create (Task 5) |
| `src/renderer/web/WebChat.tsx` | shrink in every task |
| `src/renderer/features/chat/presentation/components/ConversationRail.tsx`, `chat.css` | remove footer prop / note CSS (Task 5) |
| `src/renderer/README.md` | browser reading order (Task 5) |

---

### Task 1: `known-conversations` (branch `feat/web-known-conversations`)

**Files:**
- Create: `src/renderer/features/chat/application/known-conversations.ts`
- Test: `tests/web/known-conversations.test.ts`
- Modify: `src/renderer/web/WebChat.tsx` (`WebBody`: replace the `created` / `awaitingList` refs and the two directory-id effects)

**Interfaces:**
- Produces:
  ```ts
  export interface KnownConversations {
    /** A chat made here: real before the directory's list says so. */
    trust(convId: number): void;
    /** A directory list arrived: it settles every chat trusted before it. */
    listed(listIds: readonly number[]): void;
    /** What the page treats as real now: the last list plus chats still trusted. */
    ids(): ReadonlySet<number>;
  }
  export function createKnownConversations(): KnownConversations;
  ```

- [ ] **Step 0: Set up the stack.** `git fetch origin`. Confirm `usePresence` is on `origin/main` (`git merge-base --is-ancestor 68225f0 origin/main`). If yes, `git switch -c feat/web-known-conversations origin/main`; if not, branch from `feat/bp-8-presence-ui` instead and tell the user. Commit the spec and this plan first: `git add docs/superpowers && git commit -m "docs(web): spec and plan for web chat hooks"`.
- [ ] **Step 1: Write failing tests** in `tests/web/known-conversations.test.ts` (`describe('known conversations')`):
  - `starts empty`: `ids()` is an empty set.
  - `lists what the directory says`: after `listed([1, 2])`, `ids()` equals `{1, 2}`.
  - `trusts a new chat at once`: `listed([1])`, `trust(2)` → `{1, 2}`.
  - `keeps a trusted chat the list includes`: then `listed([1, 2])` → `{1, 2}`.
  - `drops a trusted chat a later list lacks` (Review Focus 1): `trust(2)`, `listed([1])` → `{1}`.
  - `a list that arrives with nothing trusted leaves later trust alone`: `listed([1])`, `trust(2)` → `{1, 2}` (the earlier list settled nothing).
- [ ] **Step 2:** Run `pnpm exec vitest run tests/web/known-conversations.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `createKnownConversations()` with three pieces of state: `list: Set<number>`, `created: Set<number>`, `awaiting: boolean`. `trust` adds to `created` and sets `awaiting`. `listed` first clears `created` and `awaiting` if `awaiting` was set, then replaces `list`. `ids()` returns `list ∪ created`. This is exactly the current `created` / `awaitingList` rule in `WebBody`.
- [ ] **Step 4:** Rerun the test. Expected: PASS.
- [ ] **Step 5: Wire it in.** In `WebBody`, hold `const known = useState(createKnownConversations)[0]`; the `titles` effect calls `known.listed(titles.map(t => t.convId)); directoryIds.current = known.ids()`; `onOpen` calls `known.trust(convId); directoryIds.current = known.ids();` before `reloadTitles()`. Delete the `created` and `awaitingList` refs.
- [ ] **Step 6:** `pnpm lint && pnpm typecheck && pnpm test` all pass (web-chat tests unmodified). `bash scripts/codegraph.sh sync`.
- [ ] **Step 7: Commit** `refactor(web): known-conversations rule out of the page effect`.

---

### Task 2: `useDirectoryConversations` (branch `feat/web-directory-hook`, based on Task 1)

**Files:**
- Create: `src/renderer/features/chat/presentation/hooks/useDirectoryConversations.ts`
- Test: `tests/component/use-directory-conversations.test.tsx`
- Modify: `src/renderer/web/WebChat.tsx`

**Interfaces:**
- Consumes: `createKnownConversations` (Task 1); existing `useConversationTitles(directory, user, online): [ConversationTitle[], () => void]`, `usePresence(directory, user, peers, online)`, `knownFromLoaded`, `mergeRows`.
- Produces:
  ```ts
  export interface DirectoryConversationsInput {
    directory: DirectoryPort;
    user: string;
    snapshot: Pick<ChatViewSnapshot, 'state' | 'conversations'>;
    loaded: readonly ChatViewMessage[];
    setDirectoryIds(ids: ReadonlySet<number>): void;
  }
  export interface DirectoryConversations {
    titles: ConversationTitle[];
    rows: RailRow[] | null;
    directChats: ReadonlyMap<string, number>; // peer account -> convId, direct chats only
    presence: ReadonlyMap<string, boolean>;
    noteCreated(convId: number): void; // trust it, publish ids, reload the list
  }
  export function useDirectoryConversations(input: DirectoryConversationsInput): DirectoryConversations;
  ```

- [ ] **Step 1: Write failing tests** with `renderHook`, a stub `DirectoryPort` (see `directory()` in `tests/component/use-presence.test.tsx`; `conversations` resolves `{ ok: true, data: { items } }`), and a `setDirectoryIds` spy. Names and assertions:
  - `publishes the listed ids`: items `[3, 4]` → last `setDirectoryIds` call is `{3, 4}`.
  - `rows merge the directory's titles with what the page knows`: `rows` is `null` until a list loads, then contains the titled rows.
  - `directChats maps each direct chat's peer to its conversation`; groups are excluded.
  - `noteCreated trusts a new chat at once and reloads`: `noteCreated(9)` → `setDirectoryIds` called with a set containing 9 before the reload resolves; `conversations` called twice.
  - `a reload that lacks the new chat settles it` (Review Focus 1): after the reload resolves without 9, the last `setDirectoryIds` set has no 9.
  - `unmount clears the published ids` (Review Focus 5): `unmount()` → last call is an empty set.
- [ ] **Step 2:** `pnpm exec vitest run tests/component/use-directory-conversations.test.tsx`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement the hook** by moving `WebBody`'s directory logic into it: `useConversationTitles`, `known` (lazy `useState(createKnownConversations)`), the `titles` effect and unmount cleanup (both via `setDirectoryIds`), the `knownFromLoaded` / `mergeRows` memos (the `online` flag is `snapshot.state === 'online'`), `directChats`, `peers` → `usePresence`. `noteCreated` = `known.trust(id)`, `setDirectoryIds(known.ids())`, `reload()`.
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5: Wire it in.** `WebBody` calls the hook (passing `setDirectoryIds = (ids) => { directoryIds.current = ids }` for now) and keeps only `creating`, `query`, `hits`, `open` / `title`, `select`. `onOpen` calls `noteCreated(convId)` then `setCreating(false); select(convId)`.
- [ ] **Step 6:** `pnpm lint && pnpm typecheck && pnpm test`; codegraph sync.
- [ ] **Step 7: Commit** `refactor(web): useDirectoryConversations`.

---

### Task 3: `useWebSession` (branch `feat/web-session-hook`, based on Task 2)

**Files:**
- Create: `src/renderer/features/chat/presentation/hooks/useWebSession.ts`
- Test: `tests/component/use-web-session.test.tsx`
- Modify: `src/renderer/web/WebChat.tsx`

**Interfaces:**
- Produces:
  ```ts
  export interface WebSessionInput {
    auth: WebAuthApi;
    coordinator: BrowserChatCoordinator | null;
    /** The page's act: it also clears the draft. Used by signIn / signOut. */
    act(action: BrowserAction): Promise<boolean>;
    snapshot: Pick<ChatViewSnapshot, 'user' | 'notice'>;
  }
  export interface WebSession {
    account: WebAccount | null;
    /** What the page shows while the session is unsettled; null once signed in or settled signed out. */
    loading: string | null;
    loginError: string | null;
    /** The page's own notice; the caller prefers `snapshot.notice` over it. */
    notice: string | null;
    signingIn: boolean;
    signIn(login: string, password: string): Promise<void>;
    signOut(): Promise<void>;
    /** Stable for one `auth`: the directory is built once with it. */
    endSession(): void;
  }
  export function useWebSession(input: WebSessionInput): WebSession;
  ```

- [ ] **Step 1: Write failing tests** (fake timers; stub `auth` and a stub coordinator with `act: vi.fn()`):
  - `restores a signed-in account and configures the coordinator`: `session()` → `{ user: ALICE, notice: null }` ⇒ `account` is ALICE, `coordinator.act` called with `{ type: 'configure', user: ALICE.id }`.
  - `says why a restored session ended`: `session()` → `{ user: null, notice: SESSION_ENDED }` ⇒ `notice` is `SESSION_ENDED`, `loading` null.
  - `retries every 2 s and says Reconnecting… while the bridge is down`: `session()` rejects ⇒ `loading` is `'Reconnecting…'`, `session` call count grows by one per 2000 ms, `account` stays null.
  - `unmounting during a retry stops it` (Review Focus 3): unmount, advance 10 s ⇒ no further `session()` calls.
  - `endSession retries signOut up to 5 times, 200 ms apart`: `coordinator.act` resolves false each time ⇒ exactly 5 calls with `{ type: 'signOut' }`, then `notice` is `SESSION_ENDED` and `auth.logout` called once.
  - `endSession while running is ignored` (Review Focus 2): call twice ⇒ `auth.logout` called once.
  - `a snapshot ended by the service drops the cookie`: `snapshot` `{ user: null, notice: SESSION_ENDED }` ⇒ `auth.logout` called, `account` null.
  - `signIn failure shows the message and signIn success sets the account`.
- [ ] **Step 2:** `pnpm exec vitest run tests/component/use-web-session.test.tsx`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement the hook** by moving, unchanged, from `WebChat`: the five state values (`account`, `restoring`, `restoreNote`, `signingIn`, `loginError`) plus `notice`; the restore effect (uses `coordinator.act` directly, as today); the session-ended effect; `endSession` (`useCallback` on `auth`, `ending` ref, 5 × 200 ms loop via a ref to the latest coordinator that is cleared when that coordinator is disposed); `signIn`, `signOut` (use the `act` input); and the `loading` expression (`!signedIn && (restoring || account) ? (account ? 'Opening chat…' : restoreNote ?? 'Restoring your session…') : null`, where `signedIn = snapshot.user !== null`).
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5: Wire it in.** `WebChat` uses `useWebSession({ auth, coordinator, act, snapshot })` and `createDirectory(session.endSession)` in the lazy `useState`. Shell props read `session.loading`, `session.loginError`, `session.signingIn`, `session.notice`, `session.account?.displayName`, `session.signIn`, `session.signOut`.
- [ ] **Step 6:** `pnpm lint && pnpm typecheck && pnpm test`; codegraph sync.
- [ ] **Step 7: Commit** `refactor(web): useWebSession`.

---

### Task 4: `useBrowserChat` and `useThemeChoice` (branch `feat/web-browser-chat-hook`, based on Task 3)

**Files:**
- Create: `src/renderer/features/chat/presentation/hooks/useBrowserChat.ts`, `src/renderer/web/useThemeChoice.ts`
- Test: `tests/component/use-browser-chat.test.tsx`, `tests/component/use-theme-choice.test.tsx`
- Modify: `src/renderer/web/WebChat.tsx`

**Interfaces:**
- Produces:
  ```ts
  export interface BrowserChat {
    view: BrowserChatView;
    coordinator: BrowserChatCoordinator | null;
    act(action: BrowserAction): Promise<boolean>;      // the coordinator's, no draft handling
    select(convId: number | undefined): void;
    setDirectoryIds(ids: ReadonlySet<number>): void;   // stable identity
  }
  export function useBrowserChat(access: BrowserChatAccess, pollMs: number): BrowserChat;
  export function useThemeChoice(themes: ThemeStore): { theme: ThemeChoice; changeTheme(next: ThemeChoice): void };
  ```

- [ ] **Step 1: Write failing tests.** `use-browser-chat`, with a stub `BrowserChatAccess` (see `access()` in `tests/web/browser-chat-application.test.ts`) and fake timers:
  - `polls at once and every pollMs`.
  - `a new selection is fetched at once`: `select(5)` ⇒ `access.snapshot` called with `5` without waiting for the interval.
  - `a selection the directory knows survives a snapshot without it; otherwise it is cleared`: `setDirectoryIds(new Set([5]))` keeps 5; an empty set clears it.
  - `a new access disposes the old coordinator and drops its in-flight poll` (Review Focus 4): resolve the old access's pending snapshot after rerendering with a new access ⇒ `view` is unchanged by it.
  - `unmounting stops polling`.
  `use-theme-choice`: `starts from the store`, and `changeTheme writes the store, applies the theme and updates the choice`.
- [ ] **Step 2:** Run both files with `pnpm exec vitest run tests/component/use-browser-chat.test.tsx tests/component/use-theme-choice.test.tsx`. Expected: FAIL (modules not found).
- [ ] **Step 3: Implement** `useBrowserChat` by moving `INITIAL_VIEW`, the coordinator effect (with `directoryIds: () => ref.current`, `newRequestKey: () => crypto.randomUUID()`, `signedOut: SIGNED_OUT`), and the poll effect (deps `[coordinator, view.selected, pollMs]`). `act` / `select` delegate to the coordinator and return `false` / do nothing while it is null. Implement `useThemeChoice` by moving the theme state and `changeTheme` (`themes.write`, `applyTheme`, `setTheme`).
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5: Wire it in.** `WebChat` keeps `draft` and a page-level `act` wrapper that calls `chat.act` and clears the draft on an accepted `signOut` / `configure`; `select` passed to the body is `chat.select` plus `setDraft('')`. The directory hook receives `chat.setDirectoryIds` instead of the ref (remove the ref and the temporary setter from Task 2).
- [ ] **Step 6:** `pnpm lint && pnpm typecheck && pnpm test`; codegraph sync.
- [ ] **Step 7: Commit** `refactor(web): useBrowserChat and useThemeChoice`.

---

### Task 5: Split the components and drop the note (branch `feat/web-chat-split`, based on Task 4)

**Files:**
- Create: `src/renderer/web/ChatLayout.tsx`, `src/renderer/web/BrowserThread.tsx`
- Modify: `src/renderer/web/WebChat.tsx`, `src/renderer/features/chat/presentation/components/ConversationRail.tsx`, `src/renderer/features/chat/presentation/chat.css`, `src/renderer/README.md`
- Test: `tests/component/web-chat.test.tsx` (one new test, commit 2 only)

**Interfaces:**
- Produces:
  ```ts
  // BrowserThread.tsx
  export interface ThreadControls { draft: string; setDraft(draft: string): void; act(action: BrowserAction): Promise<boolean>; send(event?: FormEvent): Promise<void> }
  export function BrowserThread(props: { snapshot: ChatViewSnapshot; selected: number; conversation: { title: string | null; kind: 'direct' | 'group' | null; memberCount: number | null; presence: boolean | undefined }; busy: boolean; controls: ThreadControls; onBack(): void }): JSX.Element;
  // ChatLayout.tsx
  export function ChatLayout(props: { user: string; chat: Pick<BrowserChatView, 'snapshot' | 'loaded' | 'selected' | 'busy'>; select(convId: number | undefined): void; setDirectoryIds(ids: ReadonlySet<number>): void; directory: DirectoryPort; controls: ThreadControls }): JSX.Element;
  ```

**Commit A: split (behavior-neutral)**

- [ ] **Step 1:** Move `WebBody` → `ChatLayout.tsx` and `Thread` → `BrowserThread.tsx` with the grouped props above; markup, class names and `data-testid`s unchanged. `WebChat.tsx` keeps only the hooks and the `ChatShell` wiring.
- [ ] **Step 2:** `pnpm lint && pnpm typecheck && pnpm test` pass with no test edits.
- [ ] **Step 3:** Update `src/renderer/README.md`: browser reading order becomes `web/WebChat.tsx` → `presentation/hooks/` (`useBrowserChat`, `useWebSession`, `useDirectoryConversations`) → `application/browser-chat.ts`, `known-conversations.ts`.
- [ ] **Step 4: Commit** `refactor(web): split WebChat into ChatLayout and BrowserThread`.

**Commit B: remove the "About browser sessions" note**

- [ ] **Step 5: Write the failing test** in `tests/component/web-chat.test.tsx`: `does not show a browser-session note under the list`. Reuse the setup of the existing `'never flashes the login form at a restored session while the chat opens'` test; once the `Conversations` nav is present, `screen.queryByText('About browser sessions')` is `null`.
- [ ] **Step 6:** `pnpm exec vitest run tests/component/web-chat.test.tsx -t "browser-session note"`. Expected: FAIL.
- [ ] **Step 7:** Remove the `footer` argument from `ChatLayout`, the `footer?: ReactNode` prop and `{footer}` from `ConversationRail.tsx`, and both `.chat-session-note` rules (and the media-query one) from `chat.css`. Remove the `ReactNode` import if now unused.
- [ ] **Step 8:** `pnpm lint && pnpm typecheck && pnpm test`, then `pnpm web:build` and `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`. All succeed. `rg "chat-session-note|About browser sessions" src tests` finds only the new test's string.
- [ ] **Step 9: Commit** `feat(web): drop the browser-sessions note under the list`.

---

### Task 6: Open the stacked draft PRs

- [ ] **Step 1:** For each of the five branches run `gh pr list --head <branch>` and tell the user what already exists.
- [ ] **Step 2:** Ask the user to confirm before pushing. Then use the `stacked-prs` skill: one draft PR per branch, each based on the previous (first on `main`). PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
