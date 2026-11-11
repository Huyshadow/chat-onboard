# Web chat: extract WebChat.tsx into hooks

## Goal

`src/renderer/web/WebChat.tsx` (384 lines) holds three components, about ten `useState` calls and five
`useEffect` calls. Session rules, polling and directory reconciliation sit inside React effects, and
`WebBody` and `Thread` take 12 props each. Make `WebChat` a thin composition: each concern moves into a
custom hook or, where it needs no React, a plain module in `application/`.

**Success:** behavior is unchanged, every existing test passes untouched, `WebChat.tsx` is about 60 lines,
and each extracted rule can be tested without rendering the page.

## Scope

In: the browser UI, `src/renderer/web/` and the web-facing parts of `src/renderer/features/chat/`.

Out: the browser Worker (`src/chat/browser-runtime.ts`), the `scripts/web/` bridge, and sharing
`ConversationView` / `Composer` with the desktop. Those two take `DesktopRendererAccess` (IPC), so the
browser's thread cannot reuse them as they are.

## Layers

The layering already exists and stays: `application/` is plain TS and imports only siblings and
`@shared/chat-view` (enforced by the `application` rule in `eslint.config.mjs`); `adapters/web/` implements
the ports; `presentation/hooks/` holds React bindings. Hooks import port types (`BrowserChatAccess`,
`DirectoryPort`, `WebAuthApi`), never concrete adapters.

## Units

| Unit | Location | Owns |
| --- | --- | --- |
| `known-conversations.ts` | `application/` | The `created` / `awaitingList` rule: `trust(id)`, `settle(listIds)`, `ids()`. No React. |
| `useDirectoryConversations({ directory, user, snapshot, loaded, setDirectoryIds })` | `presentation/hooks/` | Wraps `useConversationTitles` and `usePresence`; returns `titles`, `rows`, `directChats`, `presence`, `noteCreated(convId)`; keeps `known-conversations` and publishes ids through `setDirectoryIds`. |
| `useWebSession({ auth, coordinator, act, snapshot })` | `presentation/hooks/` | `account`, `restoring`, `restoreNote`, `signingIn`, `loginError`, `notice`; the restore-with-retry effect, the 5-attempt `endSession` loop and the session-ended effect. Returns `signIn`, `signOut`, `endSession`, `loading`. |
| `useBrowserChat(access, pollMs)` | `presentation/hooks/` | Coordinator create/dispose, the view state, the poll loop, `act`, `select`; exposes `setDirectoryIds(ids)` in place of the shared ref. |
| `useThemeChoice(themes)` | `src/renderer/web/` (beside `themeStore.ts`, which it wraps) | Theme state and `changeTheme`. |

Components in `src/renderer/web/`: `WebChat.tsx` wires the hooks into `ChatShell`; `ChatLayout.tsx`
(was `WebBody`) and `BrowserThread.tsx` (was `Thread`) take grouped props. The composer draft stays in the
page: `act`, `select` and sign-out all clear it, so moving it would change behavior.

## One intended behavior change: drop the "About browser sessions" note

The collapsible note under the conversation list ("Browser sessions are temporary. Unsent messages are lost on
sign-out, 30 minutes of inactivity, or bridge shutdown.") is removed. Nothing in `tests/` or `docs/` refers to it.
It touches:

- `WebChat.tsx`: the `footer={...}` passed to `ConversationRail` (lands in `ChatLayout.tsx`, step 5).
- `ConversationRail.tsx`: the `footer` prop, which only the browser used. Removing it keeps the shared rail
  free of an unused prop; the desktop never passes it.
- `chat.css`: the `.chat-session-note` rules, including the one inside the media query near line 1060.

It ships as its own commit in step 5, so the otherwise behavior-neutral refactor stays reviewable.

## Behavior that must not change (everything else)

- `createDirectory(endSession)` is still built once (lazy `useState`).
- `endSession` stays idempotent while running and retries `signOut` up to 5 times, 200 ms apart.
- Restore retries every 2 s when the bridge is down and never treats that as signed out.
- A chat made in the dialog is trusted until a directory list loaded after it settles it.
- The poll loop restarts when the selection changes.

## Testing

Kept as the safety net, unchanged: `tests/component/web-chat.test.tsx`, `web-chat-worker.test.tsx`,
`tests/web/browser-chat-application.test.ts`.

New: a unit test for `known-conversations`; `renderHook` tests for `useWebSession` and `useBrowserChat`
following `tests/component/use-presence.test.tsx`.

Verification, per `AGENTS.md`: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm web:build`, and
`pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`.

## Delivery

One stacked draft PR per step, each based on the previous branch, branched from `origin/main` after a fetch:

1. `known-conversations` + tests
2. `useDirectoryConversations`
3. `useWebSession`
4. `useBrowserChat` + `useThemeChoice`
5. Component split (`ChatLayout`, `BrowserThread`, slimmed `WebChat`)

Before opening PRs, run `gh pr list --head <branch>` for each branch and report what exists.
