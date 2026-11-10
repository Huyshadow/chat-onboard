# Browser parity — design

Date: 2026-11-10. Status: design approved in brainstorming, pending written-spec review.

Stacked on `2026-11-10-shared-chat-shell-design.md`. The UI polish, presence and theme specs build
on this one, so each of them applies to the desktop and the browser alike.

## Goal

The desktop app and the browser show the same chat UI: the same list, thread header, bubbles,
composer and "New chat" dialog. The only differences are the platform tag in the panel header and
the features a platform genuinely cannot do.

## Decisions

- One presentational layer, shared: `ChatShell`, the conversation list, the thread header, the
  message bubbles, the composer and the new-chat dialog. They depend on a platform-neutral
  `ChatPlatform` object, never on `DesktopRendererAccess` or `BrowserChatAccess` directly.
- Two adapters build that object: desktop (over IPC) and browser (over the page's Worker and the
  Node bridge).
- The directory calls (conversation titles, user search, create, presence) become a
  `DirectoryPort` with two implementations. The browser reaches them through new same-origin
  routes on the bridge, because the page has a strict CSP (`connect-src 'self'`) and no CORS.
- A feature the browser cannot do is hidden there, not faked and not left as a dead button.
- The look is identical. Anything the redesign draws on desktop is drawn the same way in the
  browser, down to the tokens.

Out of scope: browser attachments, browser message cache or full-text search, browser drafts that
survive a reload, offline sending beyond what the Worker already does, changing the auth flow.

## 1. `ChatPlatform`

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
- Browser: `history: 'window'` (the Worker mirrors the most recent `MAX_SNAPSHOT_MESSAGES`),
  `messageSearch`, `attachments` and `drafts` `false`.
- The shared components read `capabilities` to decide what to render: no search box and no search
  icon without `messageSearch`, no attach button without `attachments`, no "Load older" without
  `history: 'paged'`.

## 2. `DirectoryPort`

```ts
interface DirectoryPort {
  conversations(): Promise<ConversationTitle[]>;
  searchUsers(query: string, limit: number): Promise<{ users: Person[]; total: number }>;
  createConversation(req: { kind: 'direct' | 'group'; title?: string; members: string[] }): Promise<{ convId: number }>;
  presence(users: string[]): Promise<string[]>; // the ones online
}
```

Errors keep the existing codes (`session_ended`, `bad_request`, `unknown_member`, `unavailable`);
only `session_ended` signs the user out.

- Desktop: a thin wrapper over the existing `chat:conversationTitles`, `chat:searchUsers` and
  `chat:createConversation` channels, plus `chat:presence` from the presence spec.
- Browser: `fetch` to the bridge routes below, with `credentials: 'same-origin'`, the same
  timeout (10s) and the same error mapping as `directory-client.ts`.

## 3. Bridge routes

`scripts/web/server.ts` gets four allowlisted routes under `/api/directory/`, next to
`/api/auth/*`:

| Route | Calls on the auth service |
|---|---|
| `GET /api/directory/conversations` | `GET /conversations` |
| `GET /api/directory/users?q=&limit=` | `GET /users/search` |
| `POST /api/directory/conversations` | `POST /conversations` |
| `GET /api/directory/presence?users=a,b` | `GET /presence` (presence spec) |

- The bridge identifies the user from the refresh cookie, gets an access token the way the
  `token` route already does, and calls the auth service with it. The page never sends or sees a
  directory token.
- `POST` keeps the same origin check as the auth routes. `limit` and `users` are clamped
  (limit at most the search cap, 100 users).
- Nothing else is forwarded: the path is chosen by the bridge, never taken from the request.
- A 401 from the auth service becomes `session_ended`; any other failure becomes `unavailable`.
- The CSP does not change, because the page only talks to its own origin.

## 4. Browser list and selection

- The list is built the way the desktop does it: the conversations the Worker knows plus the ones
  that only the directory knows (a brand-new chat), merged by `conversation id`. That merge moves
  out of `ChatBody` into a shared hook, `useChatRows`.
- Titles and member names come from `DirectoryPort.conversations()`, reloaded when the chat comes
  back online and after a chat is created, as the desktop does today.
- The browser coordinator starts with nothing selected. Today it selects conversation 1 (the
  seeded demo chat); that default is removed so the empty "Start a conversation" state is the same
  on both platforms.
- Messages: the browser's `ChatViewMessage` and the desktop's `ViewMessage` are mapped to one row
  model by their adapters, so the bubble component takes one shape.

## Testing

- Adapters: each builds a `ChatPlatform` that satisfies the same contract test; the shared
  components render the same markup for the same data on both (a snapshot per component).
- Capabilities: no search box, search icon or attach button on the browser; present on desktop.
- Bridge routes, against a fake auth service: each route calls the right upstream path with the
  access token; a missing or bad cookie is `session_ended`; a cross-origin `POST` is refused;
  limits are clamped; an unknown route is 404; no other path is forwarded.
- Browser list: a conversation known only to the directory appears, and merges when the Worker
  learns it. Nothing is selected on first load.
- Existing browser tests and e2e selectors that assume conversation 1 are updated.
- Run the frontend typecheck, lint and unit tests, and the bridge tests; report anything skipped.

## Risks

- The bridge becomes a small proxy for the directory. Keeping it to four fixed routes with fixed
  upstream paths is what stops it from turning into an open relay.
- The Worker only mirrors a window of messages, so the browser thread cannot page back through old
  history. That is a real difference, and the thread simply has no "Load older" there.
- Removing the "conversation 1" default changes the first screen for anyone used to it; the tests
  and the demo script need the same update.
