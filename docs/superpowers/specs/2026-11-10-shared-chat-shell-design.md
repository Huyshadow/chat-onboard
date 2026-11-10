# Shared chat shell — design

Date: 2026-11-10. Status: design approved in brainstorming, pending written-spec review.

## Goal

The browser (`WebChat`) and the desktop (`ChatPanel`) render the same chat frame twice: header,
sign-in, loading, error alert, status banner and sign-out. Make that frame one component, and let
its header show which platform and device the user is on.

## Decisions

- One shared `ChatShell` owns the frame. The two clients become thin wrappers that map their own
  state into it.
- The panel header (the account bar at the top of the app, not the per-chat thread header, which
  is in `2026-11-10-chat-ui-polish-design.md`) shows `Name` and, next to it, a platform tag
  bubble: a small pill with an icon and the word **Desktop** or **Browser**, with the device id
  under the name in muted text. The tag is the first thing the eye lands on after the name, so a
  user always knows which one they are using. Both the icon (monitor / globe) and the word carry
  the meaning, so the colour is never the only cue. With no device id yet the muted line is left
  out and the tag stays.
- The platform comes from the access `kind` (`'desktop' | 'browser'`) that `ChatAccess` already
  has. No user-agent sniffing.
- The shell is the shared frame only. The chat body inside it is shared too, but that is the
  browser parity spec (`2026-11-10-browser-parity-design.md`); this spec does not move it.

Out of scope: the shared body, new browser features, restyling beyond the header tag, changing
how device ids are minted.

## 1. `ChatShell`

New file `frontend/src/renderer/features/chat/presentation/components/ChatShell.tsx`.

Props are a platform-neutral model plus a slot:

- `platform: 'desktop' | 'browser'`, `device: string | null`
- `user`, `displayName`, `state`, `node`, `pending`, `notice`, `error`, `busy`
- `signedIn`, `loading` (with an optional label), `onSignIn(login, password)`, `onSignOut()`
- `children`: the signed-in body

It renders the header (avatar, status dot, name, platform tag, device id, sign-out), the
`LoginForm` when signed out, `LoadingState` while restoring, the `role="alert"` error and the
status banner. It holds no chat logic and calls no access API.

The existing `data-testid`s (`chat-status` on desktop, `web-status` on the browser) are kept: the
shell takes them as a prop so the e2e selectors do not change.

## 2. Wrappers

- `ChatPanel` keeps `useChatStatus`, `useChatCache`, the blocked-state screens and
  `ResetChatData`. It maps `ChatStatus` into the shell and passes `ChatBody` as `children`.
- `WebChat` keeps the coordinator, the session restore and the polling. It maps the snapshot
  and `WebAccount` into the shell and passes its existing conversation list and thread, moved
  out of `WebChat.tsx` unchanged, as `children`. The browser parity spec later replaces that body
  with the shared one.

## 3. Device id

Neither client exposes its device id to the UI today.

- Desktop: `main/application/chat-session.ts` mints `electron-<uuid>` (`deps.newDevice()`) and
  keeps it with the user. Add `device: string | null` to `ChatStatus` in
  `shared/ipc/channels/chat.ts`. The schema is `.strict()`, so the schema, the status
  producer and the preload types change together.
- Browser: `chat/adapters/storage/chat-session-store.ts` mints `web-<id>`. Add
  `device?: string | null` to `ChatViewSnapshot` in `shared/domain/chat-view.ts`, set by the
  worker runtime.

The label shows the id as stored, including the `electron-` / `web-` prefix.

## Testing

- A render test for `ChatShell`: both platforms, a null device, and the signed-out, loading,
  error and banner states.
- Update the `ChatPanel` and `WebChat` tests for the new markup and the extra `device` field.
- Check the existing e2e selectors (`chat-status`, `web-status`) still match.
- Run the frontend typecheck, lint and unit tests; report any skipped coverage.

## Risks

- `ChatStatus` is an IPC contract. A missing `device` in one producer fails the strict schema,
  so every producer and fixture has to be updated in the same change.
- The shell must not start importing desktop-only or browser-only modules; `ChatPanel` and
  `WebChat` stay the only places that know their access type.
