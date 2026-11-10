# Browser parity — design

Date: 2026-11-10. Status: design approved in brainstorming, pending written-spec review.

Builds on the shared `ChatShell` (merged in PR #79). The UI polish, presence and theme specs build
on this one, so each of them applies to the desktop and the browser alike.

Amended 2026-11-10 after a second brainstorming round, on the request "the browser should have
everything the desktop has: search, create a conversation, list conversations, and a better warning
when another tab is open". Two changes to the first draft: browser message search is now in scope
(section 5), and the other-tab screens are redesigned (section 6). Presence is specified separately
in `2026-11-10-chat-presence-design.md`; it adds a method to `DirectoryPort` and a fourth bridge
route on top of this spec.

## Goal

The desktop app and the browser show the same chat UI: the same list, thread header, bubbles,
composer, message search and "New chat" dialog. The only differences are the platform tag in the
panel header and the features a platform genuinely cannot do. When the chat is open in more than one
browser tab, the tab that cannot run it says so in the same visual language as the rest of the app.

## Decisions

- One presentational layer, shared: `ChatShell`, the conversation list, the thread header, the
  message bubbles, the composer and the new-chat dialog. They depend on a platform-neutral
  `ChatPlatform` object, never on `DesktopRendererAccess` or `BrowserChatAccess` directly.
- Two adapters build that object: desktop (over IPC) and browser (over the page's Worker and the
  Node bridge).
- The directory calls (conversation titles, user search, create) become a
  `DirectoryPort` with two implementations. The browser reaches them through new same-origin
  routes on the bridge, because the page has a strict CSP (`connect-src 'self'`) and no CORS.
- A feature the browser cannot do is hidden there, not faked and not left as a dead button.
- The look is identical. Anything the redesign draws on desktop is drawn the same way in the
  browser, down to the tokens.

Out of scope: browser attachments, a durable browser message cache or search over history the
Worker does not hold, browser unread badges and read marking (the browser has no read state),
browser drafts that survive a reload, offline sending beyond what the Worker already does, presence,
changing the auth flow, and warning the tab that holds the chat when a second tab opens (that needs
a BroadcastChannel and is a possible follow-up).

## 1. `ChatPlatform` (scoped down in the implementation plan)

The plan (`docs/superpowers/plans/2026-11-10-browser-parity-search-presence.md`) does not build the
full `ChatPlatform` object below. It builds only what the requested features need: the
`DirectoryPort` (section 2), one shared `ConversationRail` and `mergeRows`, and the capability
flags as explicit props (the rail's `search` is `null` where a platform has no search). The thread
header, bubbles and composer stay per-platform for now. Unifying them behind `ChatPlatform` is a
follow-up; the interface below is the direction, not this piece's deliverable.

```ts
interface ChatPlatform {
  kind: 'desktop' | 'browser';
  device: string | null;
  directory: DirectoryPort;
  capabilities: { history: 'paged' | 'window'; messageSearch: boolean; attachments: boolean; drafts: boolean };
  // plus the message, status and action methods each adapter already has
}
```

- Desktop: `history: 'paged'`, search, attachments and drafts all `true`. Wraps the existing IPC
  (`chat.conversations`, `history`, `read`, the cache and the search worker).
- Browser: `history: 'window'` (the Worker mirrors the newest page of each listed conversation, up
  to `WEB_SESSION_LIMITS.snapshotMessages`), `messageSearch: true` (over that window, section 5),
  `attachments` and `drafts` `false`.
- The shared components read `capabilities` to decide what to render: no search box without
  `messageSearch`, no attach button without `attachments`, no "Load older" without
  `history: 'paged'`.

## 2. `DirectoryPort`

```ts
interface DirectoryPort {
  // Each returns AccessResult<T> ({ ok: true; data } | { ok: false; error: { code } }) with the desktop
  // IPC codes, so the dialog's existing error copy works unchanged on both platforms.
  conversations(): Promise<AccessResult<{ items: ConversationTitle[] }>>;
  searchUsers(req: { query: string }): Promise<AccessResult<{ users: Person[]; total: number }>>;
  createConversation(req: { kind: 'direct' | 'group'; title?: string; members: string[] }): Promise<AccessResult<{ convId: number; kind: 'direct' | 'group'; title: string | null; created: boolean }>>;
}
```

Errors keep the existing codes (`session_ended`, `bad_request`, `unknown_member`, `unavailable`);
only `session_ended` signs the user out.

- Desktop: a thin wrapper over the existing `chat:conversationTitles`, `chat:searchUsers` and
  `chat:createConversation` channels.
- `NewConversationDialog` currently takes `Pick<DesktopRendererAccess, 'chat'>`; it takes the
  `DirectoryPort` instead and keeps its `AccessResult`-style error handling, so its body barely
  changes.
- Browser: `fetch` to the bridge routes below, with `credentials: 'same-origin'`, the same
  timeout (10s) and the same error mapping as `directory-client.ts`.

## 3. Bridge routes

`scripts/web/server.ts` gets three allowlisted routes (the presence spec adds a fourth) under `/api/directory/`, next to
`/api/auth/*`:

| Route | Calls on the auth service |
|---|---|
| `GET /api/directory/conversations` | `GET /conversations` |
| `GET /api/directory/users?q=&limit=` | `GET /users/search` |
| `POST /api/directory/conversations` | `POST /conversations` |

- The bridge identifies the user from the refresh cookie, gets an access token the way the
  `token` route already does, and calls the auth service (`$CHAT_AUTH_URL`) with it through the
  existing `createDirectoryClient`. The page never sends or sees a directory token.
- `POST` keeps the same origin check as the auth routes. `limit` is clamped to the search cap.
- Nothing else is forwarded: the path is chosen by the bridge, never taken from the request.
- A 401 from the auth service becomes `session_ended`; any other failure becomes `unavailable`.
- The CSP does not change, because the page only talks to its own origin.

## 4. Browser list and selection

- The list is built the way the desktop does it: the conversations the Worker knows plus the ones
  that only the directory knows (a brand-new chat), merged by `conversation id`. That merge moves
  out of `ChatBody` into a shared pure function, `mergeRows`.
- Titles and member names come from `DirectoryPort.conversations()`, reloaded when the chat comes
  back online and after a chat is created, as the desktop does today.
- The browser coordinator starts with nothing selected. Today it selects conversation 1 (the
  seeded demo chat); that default is removed so the empty "Start a conversation" state is the same
  on both platforms.
- Selection is judged against the merged rows, not the Worker's list. Today `apply()` in
  `browser-chat.ts` resets `selected` whenever `snapshot.conversations` does not include it, so a
  brand-new chat with no messages would be deselected by the next poll. The coordinator takes the
  set of known conversation ids from the page (Worker list plus directory) and only clears a
  selection that is in neither.
- A conversation the Worker has not heard of can be sent into: `send` carries its own `convId`, the
  Worker adds the conversation to its list when the outbox entry lands, and the server checks
  membership. The e2e spec proves this end to end (section Testing).
- The list keeps `ConversationRail`: the header, New chat button, search box, hits and rows move
  out of `ChatBody` into one presentational component that `ChatBody` and the browser body both
  render. Browser rows show title and kind from the directory and preview and time from the last
  message of each conversation in the snapshot; there is no unread badge.

## 5. Browser message search

- The same search box as the desktop, shown because `capabilities.messageSearch` is true.
- It runs in the page, over the messages the browser already holds (the page's message map, which
  the Worker fills with the newest page of every listed conversation plus deltas). No new Worker
  action, no new storage. The coordinator's `snapshot(selectedConvId)` only returns the selected
  conversation's messages, so the page's API gains a `loaded()` accessor that returns every message
  the page holds, unsliced; the list previews and the search both read it.
- The matcher is the desktop's `bodyMatcher` (every folded word must appear, so "tieng viet" finds
  "tiếng Việt"). It moves to a pure module both platforms import; the desktop search worker keeps
  its cursor walk and calls the same matcher. The same hit limit and newest-first order apply.
- Hits have the desktop shape (`convId`, `seq`, `sender`, `body`, `ts`); a pending message has no
  `seq` and is not a hit. Choosing a hit opens that conversation.
- The empty state says "No loaded message matches." so it is honest that this is not a search of
  all history.

## 6. Other-tab screens

Today `WorkerGate` renders a bare card when the Worker reports `elsewhere`: it sits outside
`ChatShell`, so it loses the header and the theme menu, and it uses the same words whether this
tab never held the chat or was displaced from it.

- `WorkerGate` renders a `TabNotice` built on the redesign tokens, with the platform tag and the
  theme menu, so it matches the shell. The `error` card is restyled the same way.
- Two variants, chosen in the page with no change to the Worker protocol:
  - **Open in another tab**: this page never held the chat (its first status is `elsewhere`).
    "Chat is open in another tab. Only one tab can run the chat at a time." Button: **Use here**.
  - **Moved to another tab**: this page was running the chat and then got `elsewhere` (it was
    displaced by Use here in another tab). "Chat moved to another tab." Button: **Use here**, with
    a line saying that it moves the chat back and puts the other tab on hold.
- Both keep `role`, focus and keyboard behaviour of the current card: the heading is a heading, the
  button takes focus on appear, and the status is announced politely.
- Out of scope here: a warning in the tab that holds the chat (see Out of scope).
- Messages: the browser's `ChatViewMessage` and the desktop's `ViewMessage` are mapped to one row
  model by their adapters, so the bubble component takes one shape.

## Testing

- Adapters: each builds a `ChatPlatform` that satisfies the same contract test; the shared
  components render the same markup for the same data on both (a snapshot per component).
- Capabilities: no attach button on the browser, and a search box on both; the desktop keeps its
  attach button and its "Load older".
- Bridge routes, against a fake auth service: each route calls the right upstream path with the
  access token; a missing or bad cookie is `session_ended`; a cross-origin `POST` is refused;
  limits are clamped; an unknown route is 404; no other path is forwarded.
- Browser list: a conversation known only to the directory appears, and merges when the Worker
  learns it. Nothing is selected on first load. A selected brand-new chat stays selected across a
  poll that does not list it yet.
- Browser search: the shared matcher finds accent-folded words in loaded messages across
  conversations, newest first, capped at the hit limit; a pending message is not a hit; clearing
  the box restores the list. The desktop search tests still pass against the shared matcher.
- Tab screens: component tests for both `TabNotice` variants (copy, heading, focus on the button,
  Use here calls `useHere`) and for the restyled error card; `WorkerGate` picks "moved" only after
  the page has been running.
- E2E (`tests/e2e/web-chat.spec.ts`): alice creates a direct chat with bob from the browser, sends
  into it while it has no messages, and bob receives it; searching for the text finds it; the
  existing second-tab test is updated to the new screen and a displaced tab shows "moved".
- Existing browser tests and e2e selectors that assume conversation 1 are updated.
- Run the frontend typecheck, lint and unit tests, and the bridge tests; report anything skipped.

## Risks

- The bridge becomes a small proxy for the directory. Keeping it to three fixed routes with fixed
  upstream paths is what stops it from turning into an open relay.
- The Worker only mirrors a window of messages, so the browser thread cannot page back through old
  history, and browser search covers only that window. That is a real difference: the thread has no
  "Load older", and the search empty state says "loaded" rather than implying all history.
- Sending into a conversation with no messages yet depends on the Worker adding it to its list when
  the outbox entry lands. This is read from the code, not yet run; the e2e send test is the proof,
  and if it fails the fix belongs in `browser-runtime.ts`, which makes this piece larger.
- Removing the "conversation 1" default changes the first screen for anyone used to it; the tests
  and the demo script need the same update.
