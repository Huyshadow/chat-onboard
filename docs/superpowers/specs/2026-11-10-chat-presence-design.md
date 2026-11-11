# Chat presence — design

Date: 2026-11-10. Status: design approved in brainstorming, pending written-spec review.

Stacked on `2026-11-10-browser-parity-design.md` (the shared list and `DirectoryPort`). Amended
2026-11-10 against the code that shipped in PR #79: the thread header is `chat-thread-header` in
`ConversationView.tsx` and has no reserved status slot, so this spec adds the status line itself.

## Goal

Show whether the other person is on or off in the chat panel: a dot on each direct chat in the
list, and "Active now" / "Offline" in the thread header of a direct chat.

## Decisions

- Presence is the other person's, not the caller's own connection. The caller's own connection
  dot in the panel header is unchanged.
- It is read from the presence the CS already keeps in Redis. Nothing new is stored.
- A user can only ask about people they share an active conversation with.
- The UI polls. A failed poll keeps the last answer and shows no status; it never shows a false
  "Offline".

Out of scope: "last seen" times, typing indicators, push updates, hiding your own presence
(a setting), and groups. A group shows no presence: `ConversationTitle` carries only
`memberCount`, not the member names, so "N online" cannot be computed without widening
`GET /conversations`. That is a follow-up if wanted.

It works the same on the desktop and in the browser. This spec adds
`presence(req: { users: string[] }): Promise<AccessResult<{ online: string[] }>>` to the `DirectoryPort` of the browser parity spec
(`2026-11-10-browser-parity-design.md`) and a fourth bridge route,
`GET /api/directory/presence?users=a,b`, which calls `GET /presence` on the auth service the same
way the other three routes call theirs (refresh cookie, access token, fixed upstream path, `users`
clamped to 100).

## 1. Backend

Today the CS registers each session in Redis (`cs/adapters/redis/presence.go`: user, device,
node, refreshed on a TTL) and the core can read it with `Presence.Lookup(user)`
(`core/adapters/redis/presence.go`). No HTTP route exposes it.

- New route in `core/adapters/http/directory`: `GET /presence?users=a,b,c`, wrapped in
  `s.authed` like the others. It returns `{"online": ["a", "c"]}`.
- At most 100 users per call; more is a 400. Duplicates and the caller are ignored.
- Before the lookup, one query keeps only the users who share an active (`left_at IS NULL`)
  conversation with the caller. Anyone else is dropped silently, so a stranger and an offline
  user look the same.
- A user is online when `Lookup` returns at least one live session. A disabled user is offline.
- The handler gets the presence reader as a port, wired in `cmd/chat` next to the directory.

## 2. App

- IPC: a `chat:presence` channel (`shared/ipc/channels/chat.ts`) with request
  `{ users: string[] }` (max 100) and response `{ online: string[] }`, errors
  `E_CHAT_NOT_CONFIGURED` and `E_CHAT_UNAVAILABLE`. The main process forwards it to the core like
  `chat:conversationTitles`, and the preload and `desktop-api` types gain it.
- Browser: the bridge route `GET /api/directory/presence?users=a,b` (browser parity spec) calls
  `GET /presence` on the auth service with the session's access token. The page-side
  `DirectoryPort` for the browser calls it; nothing else in the page changes.
- Hook `usePresence(directory, identity, users)` in `presentation/hooks/`, taking the shared
  `DirectoryPort` and so identical on both platforms: polls every 20s,
  and also at once on mount and when the user set changes, in chunks of 100. It pauses while the window is
  hidden and refreshes when it becomes visible or the chat comes back online. It returns
  `Map<string, boolean>` with a user absent until the first answer.
- `ChatBody` and the browser body own the hook so the list and the open thread share one poll. Its
  users are the `peer` of every direct chat in the list.

## 3. Where it shows

- List: a green or grey dot at the bottom-right of a direct chat's avatar. A group row has none.
- Thread header (a new status line in `chat-thread-header`, `ConversationView.tsx`): a direct chat
  shows `● Active now` or `○ Offline`; a group keeps its member count and shows no presence. No
  answer yet shows nothing.
- The dot has an accessible name ("Online" / "Offline"), and colour is not the only cue: the
  header carries the words.

## Testing

- Backend: a user who shares a conversation is reported; a stranger and a user with no session are
  not; the 100 cap; an unauthenticated call is refused. Run against real Postgres and Redis
  (`-p 1`, test databases only).
- `usePresence`: chunking, pause when hidden, keep the last answer on a failed poll.
- Component: list dot and header text for direct (on, off, unknown); a group row and header show
  none. The same component tests run for the desktop and the browser body.
- Bridge: the presence route follows the same cases as the other directory routes (cookie, token,
  fixed upstream path, cross-origin refused, `users` clamped) in the browser parity spec's tests.
- E2E (`tests/e2e/web-chat.spec.ts`): alice in the browser sees bob "Offline", then "Active now"
  after bob signs in elsewhere (allow for the 20s poll or a test-only short interval).
- Check the IPC contract test still enumerates every channel.
- Run the frontend typecheck, lint and unit tests; report anything skipped.

## Risks

- The TTL makes "off" lag by up to one refresh period after a disconnect. Acceptable for a
  status dot; it is not a delivery signal.
- Polling every peer is one request per 20s per client; at 500 direct chats that is 5 chunks.
  Revisit with push only if that shows up in load tests.
