# Shared Chat Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One shared `ChatShell` frame for the desktop (`ChatPanel`) and the browser (`WebChat`), with a platform tag bubble ("Desktop" / "Browser") and the device id in its header.

**Architecture:** `ChatShell` is a presentational component: it takes a platform-neutral model plus the signed-in body as `children`, and holds no chat logic. `ChatPanel` and `WebChat` stay the only places that know their own access type and map their state into it. The device id reaches the UI through two small data additions: `ChatStatus.device` (desktop IPC) and `ChatViewSnapshot.device` (browser worker).

**Tech Stack:** TypeScript 5.9, React 19.3 (automatic JSX runtime; React 19's types have no global `JSX` namespace, so components leave their return type inferred, as the rest of the code does), zod 4 (`zod` on IPC, `zod/mini` on the web protocol), Vitest 5 with two projects (`node` for `tests/unit`, `tests/contract`, `tests/web`; `component` on happy-dom for `tests/component`) and Testing Library, plain CSS (`theme.css`, `chat.css`), pnpm 10, Node 22.12 or newer.

**Spec:** `docs/superpowers/specs/2026-11-10-shared-chat-shell-design.md`

All paths below are under `frontend/` unless they start with `docs/`. Run commands from `frontend/`.

## Global Constraints

- The platform comes from the access `kind` (`'desktop' | 'browser'`); no user-agent sniffing.
- The tag says exactly **Desktop** or **Browser**, with an icon (monitor / globe); colour is never the only cue.
- The muted device line is left out when the device is `null`; the tag stays.
- Existing `data-testid`s are kept: `chat-status` (desktop), `web-status` (browser). The shell takes the id as a prop.
- `ChatStatus` is `.strict()`: the schema, `DesktopChatStatus`, the producer and every fixture change in the same task.
- This plan does not move the chat body, restyle bubbles, or change how device ids are minted.
- Existing class names `chat`, `chat-rail`, `chat-header`, `chat-banner` stay so the current CSS keeps working.

## Review Focus

- Device id is `null` (first load, not signed in yet): tag only, no empty muted line. Pinned in Task 4.
- Browser bridge outage: `web-status` keeps `data-state="bridge_unavailable"` and a `bad` tone. Pinned in Task 6.
- Blocked desktop states (`key_lost`, `db_failed`, `db_newer`, `keystore_unavailable`, `unavailable`) still show their own screen and the Reset flow, not the shell. Pinned in Task 5.
- A failed sign-out keeps the user signed in and shows the error alert. Pinned in Task 5.
- A very long display name or device id truncates with an ellipsis and never wraps the header. Pinned in Task 4.

---

### Task 1: `device` on the desktop status

**Files:**
- Modify: `src/shared/ipc/channels/chat.ts` (the `ChatStatus` object, ~line 25)
- Modify: `src/shared/domain/chat-session-domain.ts` (`DesktopChatStatus`, ~line 36)
- Modify: `src/main/application/chat-session.ts` (`status()`, ~line 24)
- Modify: `tests/component/chat-fixtures.ts` (`ONLINE`) and every other `ChatStatus`/`DesktopChatStatus` fixture `pnpm typecheck` reports
- Test: `tests/unit/chat/desktop-session-application.test.ts`

**Interfaces:**
- Produces: `ChatStatus.device: string | null`; `DesktopChatStatus.device: string | null` (the current target's device, `null` when there is none).

- [ ] **Step 1: Write the failing test** in `tests/unit/chat/desktop-session-application.test.ts`, named `status carries the device of the current target`, using the file's existing session harness: after configuring user `bob` with device `electron-abc`, `session.status().device === 'electron-abc'`; with no configuration, `session.status().device === null`.
- [ ] **Step 2: Run it and see it fail**
  Run: `pnpm vitest run tests/unit/chat/desktop-session-application.test.ts -t "status carries the device"`
  Expected: FAIL (`device` is `undefined`).
- [ ] **Step 3: Add `device: z.string().max(128).nullable()` to `ChatStatus`, `device: string | null` to `DesktopChatStatus`, and `device: chat?.device ?? null` to the object `status()` returns.** Then fix every fixture the typechecker names (use `device: null`, or `'electron-abc'` where a test reads it).
- [ ] **Step 4: Run the test and the typecheck**
  Run: `pnpm vitest run tests/unit/chat/desktop-session-application.test.ts && pnpm typecheck`
  Expected: PASS, no type errors.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(chat): carry the device id in the desktop chat status"`

### Task 2: `device` on the browser snapshot

**Files:**
- Modify: `src/shared/domain/chat-view.ts` (`ChatViewSnapshot`)
- Modify: `src/shared/web-chat.ts` (`WebChatSnapshot` zod object; the two `*Conforms` lines must still compile)
- Modify: `src/chat/browser-runtime.ts` (`Holding`, `snapshotOf` ~line 130, and the place the device is resolved ~line 353)
- Test: `tests/unit/chat/chat-runtime.test.ts`, `tests/web/worker-api.test.ts`

**Interfaces:**
- Produces: `ChatViewSnapshot.device?: string | null`; the page copy in `worker-api.ts` already spreads the snapshot head, so `api.snapshot()` returns it unchanged.

- [ ] **Step 1: Write two failing tests.** In `chat-runtime.test.ts`: `attach snapshot carries the device the session said HELLO with` (device from the runtime's `deviceId()` dep equals `snapshot.device`). In `worker-api.test.ts`: `snapshot() keeps the device from the worker's snapshot`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm vitest run tests/unit/chat/chat-runtime.test.ts tests/web/worker-api.test.ts -t "device"`
  Expected: FAIL.
- [ ] **Step 3: Implement.** Add `device?: string | null` (with a one-line doc comment) to `ChatViewSnapshot`; `device: z.optional(z.nullable(z.string()))` to `WebChatSnapshot`; `device: string | null` to `Holding`, set from `record.deviceId` where the holding is created and from the resolved `device` after `deps.deviceId()`; `snapshotOf` returns `device: h.device`.
- [ ] **Step 4: Run the tests and the typecheck**
  Run: `pnpm vitest run tests/unit/chat tests/web && pnpm typecheck`
  Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(web): carry the device id in the browser snapshot"`

### Task 3: `PlatformTag` and its tokens

**Files:**
- Create: `src/renderer/features/chat/presentation/components/PlatformTag.tsx`
- Modify: `src/renderer/app/theme.css` (tokens, light values in `:root`, dark values in the existing dark block)
- Modify: `src/renderer/features/chat/presentation/chat.css` (`.platform-tag`)
- Test: `tests/component/platform-tag.test.tsx`

**Interfaces:**
- Produces: `export type Platform = ChatAccess['kind']` and `export function PlatformTag(props: { platform: Platform; device?: string | null })` (return type inferred) rendering `<span class="platform-tag" data-platform="desktop|browser" title={device}>` with an `aria-hidden` SVG then the word.
- Tokens: `--tag-desktop-bg/-fg` = `#dbe8ff`/`#0b3a8a` light, `#1d3f7a`/`#cfe1ff` dark; `--tag-browser-bg/-fg` = `#d3f3ee`/`#0b514a` light, `#1d4a45`/`#bff0ea` dark.

- [ ] **Step 1: Write the failing test** `tests/component/platform-tag.test.tsx`: `says Desktop with a title for the device`, `says Browser`, `the icon is hidden from assistive tech` (`svg[aria-hidden="true"]`), `has no title without a device`, `carries data-platform`.
- [ ] **Step 2: Run it and see it fail**
  Run: `pnpm vitest run tests/component/platform-tag.test.tsx`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `PlatformTag`** (monitor icon for desktop, globe for browser; 22px pill, 12px/600) and add the tokens and the `.platform-tag` rule using only the tokens.
- [ ] **Step 4: Run the test** — Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(chat): add the platform tag bubble"`

### Task 4: `ChatShell`

**Files:**
- Create: `src/renderer/features/chat/presentation/components/ChatShell.tsx`
- Modify: `src/renderer/features/chat/presentation/chat.css` (`.chat-header-name`, `.chat-header-device`: single line, ellipsis)
- Test: `tests/component/chat-shell.test.tsx`

**Interfaces:**
- Consumes: `PlatformTag`, `LoginForm`, `LoadingState`, `avatarInitial`, `statusTone`.
- Produces:

```ts
export interface ChatShellProps {
  platform: Platform;
  device: string | null;
  user: string | null;
  displayName: string | null;
  signedIn: boolean;
  loading: string | null;            // the label while opening/restoring; null otherwise
  statusState: string;               // written to data-state
  tone: ReturnType<typeof statusTone>;
  statusText: string;                // the screen-reader reading of the status
  statusTestId: 'chat-status' | 'web-status';
  pending: number;
  notice: string | null;
  error: string | null;
  busy: boolean;
  banner: { text: string; tone: ReturnType<typeof statusTone>; action?: { label: string; onClick(): void } } | null;
  onSignIn(login: string, password: string): void;
  onSignOut(): void;
  rail?: boolean;                    // adds the desktop `chat-rail` class
  children: ReactNode;
}
export function ChatShell(props: ChatShellProps);   // return type inferred
```

- [ ] **Step 1: Write failing tests** in `tests/component/chat-shell.test.tsx`: `shows the tag, name and device` (header has "Desktop", the display name, the device text); `leaves the device line out when the device is null` (no element with the device class, tag still there); `renders the login form when signed out, with the notice`; `renders the loading label while loading`; `renders the error as an alert`; `renders the banner and its action, calling onClick`; `calls onSignOut from the Sign out button`; `keeps the status test id, data-state and the sr-only reading`; `a long display name and device sit in single-line truncating elements` (the elements carry the truncation classes).
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm vitest run tests/component/chat-shell.test.tsx`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `ChatShell`.** Root `<section aria-label="Chat" className={rail ? 'chat chat-rail' : 'chat'}>`; header class `chat-header` holding the avatar with the status dot, name, `PlatformTag`, the device line, and an icon "Sign out" button (reuse the SVG from `ChatPanel`); body is `LoginForm`, `LoadingState` or `children`; then the `chat-banner` and the `role="alert"` error as `ChatPanel` renders them today. The status element is the `chat-account` span with `data-testid`, `data-state`, `title`.
- [ ] **Step 4: Run the tests** — Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(chat): add the shared ChatShell"`

### Task 5: `ChatPanel` uses the shell

**Files:**
- Modify: `src/renderer/features/chat/presentation/components/ChatPanel.tsx`
- Test: `tests/component/chat-panel.test.tsx` (and any other test the suite shows broken)

**Interfaces:**
- Consumes: `ChatShell`, `ChatStatus.device` (Task 1).
- Keeps: `useChatStatus`, `useChatCache`, the blocked-state screens, `ResetChatData`, `signIn`/`signOut`/`tryAgain`.

- [ ] **Step 1: Write the failing tests** in `tests/component/chat-panel.test.tsx`: `shows the Desktop tag and the device from the status`; `still shows the blocked screen and Reset flow for key_lost` (existing behaviour, assert it explicitly); `a failed sign-out keeps the chat and shows the error alert`.
- [ ] **Step 2: Run them and see the first fail**
  Run: `pnpm vitest run tests/component/chat-panel.test.tsx`
  Expected: the tag test FAILS; the other two PASS before and after.
- [ ] **Step 3: Replace the signed-in/login markup with `<ChatShell platform="desktop" rail statusTestId="chat-status" …>` and `ChatBody` as children.** Blocked states keep returning their own screen before the shell. Drop the duplicated "Messages" rail title (the body has its own).
- [ ] **Step 4: Run the panel tests, then all component tests**
  Run: `pnpm vitest run tests/component`
  Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "refactor(chat): ChatPanel renders through ChatShell"`

### Task 6: `WebChat` uses the shell

**Files:**
- Modify: `src/renderer/web/WebChat.tsx`
- Test: `tests/component/web-chat.test.tsx`

**Interfaces:**
- Consumes: `ChatShell`, `ChatViewSnapshot.device` (Task 2).
- Keeps: the coordinator, session restore, polling, and the existing conversation list and thread (moved out of `WebChat` unchanged into `WebBody` in the same file, passed as `children`).

- [ ] **Step 1: Write the failing tests** in `tests/component/web-chat.test.tsx`: `shows the Browser tag and the device from the snapshot`; `shows the tag only before the snapshot has a device`; `keeps web-status state bridge_unavailable with a bad tone when the bridge is down`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm vitest run tests/component/web-chat.test.tsx`
  Expected: the first two FAIL.
- [ ] **Step 3: Wrap the output in `<main className="app-main"><ChatShell platform="browser" statusTestId="web-status" …>` with the current signed-in markup as `children`.** `device` comes from `snapshot.device ?? null`.
- [ ] **Step 4: Run all component and web tests**
  Run: `pnpm vitest run tests/component tests/web`
  Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "refactor(web): WebChat renders through ChatShell"`

### Task 7: Whole-branch check

**Files:**
- Modify only what the checks below name.

- [ ] **Step 1: Run the full gate**
  Run: `pnpm typecheck && pnpm lint && pnpm test`
  Expected: all PASS; report any skip.
- [ ] **Step 2: Check the e2e selectors** — `grep -rn "chat-status\|web-status\|Sign out" tests/e2e tests/demo`; every selector must still match the new markup; fix any that do not.
- [ ] **Step 3: Look at both screens.** Run the app (`pnpm start`) and the browser build (`pnpm web`); confirm the tag shows "Desktop" / "Browser", the device id appears once signed in, a narrow window still fits on one line, and sign-out works.
- [ ] **Step 4: Commit any fixes** — `git add -A && git commit -m "chore(chat): shell follow-ups"`

---

## Self-review

- **Spec coverage:** Goal and tag (Tasks 3–4), platform from `kind` (Tasks 5–6 pass it explicitly), muted device line omitted when null (Task 4), testids kept (Tasks 4–6), device on desktop (Task 1) and browser (Task 2), wrappers (Tasks 5–6), testing list (Tasks 1–6), risk "every producer and fixture" (Task 1 Step 3 and Task 7). The spec's note that the body is not moved is respected: `WebBody` is a move inside the same file.
- **Gaps accepted:** the visual look beyond the header (list, bubbles, dark tokens) belongs to the later specs.
- **Type consistency:** `Platform`, `ChatShellProps` and `device: string | null` are defined once (Tasks 3, 4, 1) and used under those names.
