# Renderer

`main.tsx` starts the Electron renderer; `web/main.tsx` starts the browser client.

| Folder | What belongs here |
| --- | --- |
| `app/` | Desktop app shell and shared web/desktop theme |
| `web/` | Browser page and entry point; imports the shared theme and chat styles |
| `features/chat/presentation/components/` | Chat UI; shared visual classes also used by the browser |
| `features/chat/application/` | Plain asynchronous data policy: history, drafts and browser polling coordinators, their ports (`chat-access.ts`) and pure history rules. No React, DOM, desktop global, IndexedDB or IPC schema |
| `features/chat/presentation/hooks/` | React bindings: state, visibility and scroll refs around the coordinators |
| `features/chat/adapters/cache/` | IndexedDB cache and its schemas |
| `features/chat/adapters/search/` | Search client, worker and matching logic |
| `features/chat/adapters/desktop/`, `adapters/web/` | Desktop access (preload API, cache, search) and browser access (Worker snapshot and actions) behind the application's `ChatAccess` ports |
| `features/chat/presentation/utils/` | Message model, UI copy, attachment display and scroll calculations |
| `lib/` | Renderer utilities used across features. `main.tsx` and `web/main.tsx` are the composition roots |

Desktop reading order: `app/App.tsx` → `features/chat/presentation/components/ChatPanel.tsx`
→ `ChatBody.tsx` → `ConversationView.tsx` → `thread/MessageRow.tsx` and `Composer.tsx`.
Each component imports the hooks and helpers it uses directly. Both entry points import `styles.css`,
which loads `app/theme.css` and then one stylesheet per area, in this order (it is the only place they are imported, so
the cascade is the same in both apps): `components/shared.css` (metadata line, avatar and sender hues, text actions,
platform tag), `shell.css` (grid, account header, theme menu, pane switching), `rail.css` (conversation list),
`thread/thread.css`, `attachment.css`, `thread/composer.css`, `new-chat.css`, `loading.css`, `login.css`,
`error-screen.css`, `web/tab-notice.css`, `presence.css`. A rule's narrow- and medium-window media queries live in its area's file. Make a
visual change in the file of the area it changes so browser and desktop stay aligned.

Tokens live in `app/theme.css` and use the ZaUI names the design canvas uses (`--background`, `--surface`, `--surface-pressed`,
`--surface-selected`, `--text-primary/secondary/tertiary`, `--text-on-color`, `--brand`, `--link`, `--divider`, `--border`,
`--border-selected`, `--shadow-card/popover`). The values are still the pre-canvas ones; the canvas values replace them in
`theme.css` alone. Tokens ZaUI has no role for (`--bg-subtle`, `--surface-hover`, `--accent-*`, `--bubble-*`, `--hue-*`,
`--online`, ...) keep their names. `--background` must equal `WINDOW_BACKGROUND` in `src/main/adapters/shell/theme.ts`
(a unit test checks it).

Access is injected, never imported: `main.tsx` builds `createDesktopChatAccess(desktop)` and passes it to `App`;
`web/main.tsx` builds `createBrowserChatAccess(createWorkerChatApi(worker))` and passes it to `WebChat`. Desktop access
owns history, read marking, cache, search and the preload chat API; browser access owns only a snapshot, the
messages the page holds and the login/logout/send/retry actions, so the browser never acquires a desktop-only capability.
Both platforms give the conversation list and the New chat dialog a `DirectoryPort` (IPC on desktop, the bridge's
`/api/directory/*` routes in the browser).

For the browser flow, start with `web/WebChat.tsx`, then the hooks in `features/chat/presentation/hooks/` (`useBrowserChat`, `useWebSession`, `useDirectoryConversations`), then `application/browser-chat.ts`, `application/known-conversations.ts` and `web/api.ts`.
