# Renderer

`main.tsx` starts the Electron renderer; `web/main.tsx` starts the browser client.

| Folder | What belongs here |
| --- | --- |
| `app/` | Desktop app shell and shared web/desktop theme |
| `web/` | Browser page and entry point; imports the shared theme and chat styles |
| `features/chat/presentation/{shell,conversations,thread,composer,attachments}/` | Chat UI by screen area, each component with its stylesheet and the hooks and pure helpers only that area uses: `shell/` (panel, app rail, login, loading, error, theme menu), `conversations/` (conversation list, new chat), `thread/` (`ConversationView` and `thread.css`; `header/` title and presence, `messages/` list, rows and their view model, `scroll/` anchoring, `status/` send status, network banner, toasts), `composer/`, `attachments/` |
| `features/chat/presentation/reactions/` | Reaction UI in `components/` (pill, who-reacted dialog, picker, icons, Lottie, custom reacts) and its context providers (renderer, factory, receive budget) and receive rules |
| `features/chat/presentation/shared/` | What several areas use: `shared.css` (visual classes every area and the browser use), `model.ts` (message model), `ui-copy.ts`, `attachment-display.ts` |
| `features/chat/application/` | Plain asynchronous data policy by feature: `access/` (the `ChatAccess` ports, browser polling), `history/` (conversation, drafts, pure history rules), `directory/`, `send/` (submission, client ids), `reactions/` (sender lane, pending reacts). No React, DOM, desktop global, IndexedDB or IPC schema |
| `features/chat/ports/` | Type-only contracts UI and adapters share: `desktop-access.ts` (`DesktopRendererAccess`), `web-auth.ts`, `web-chat-api.ts` (`WebChatApi`, `WorkerChatApi`). UI imports these, never `adapters/` (ESLint enforces it) |
| `features/chat/adapters/desktop/`, `adapters/web/` | Desktop access (preload API: history, drafts and search in the chat database) and browser access (Worker snapshot and actions) behind the application's `ChatAccess` ports |
| `lib/` | Renderer utilities used across features. `main.tsx` and `web/main.tsx` are the composition roots |
| `lib/reaction-anim/` | Reaction animation library, no chat code (ESLint enforces it): `core/` (renderer interface, factory, worker protocol, play bookkeeping, receive budget), `page-wiring.ts` (the page's renderer and budget, composed with the decorators and bench hooks on first use), `engines/` (ThorVG worker, lottie-web, raw Lottie, tlottie, sprite, cached blit, SVG still), `workers/` (worker entries, pools, in-page port), `decorators/` (observer, interaction stop), `frames/` (frame cache, ticker, shared canvas), `assets/` (the reaction file index), `bench/` (renderer benchmark; a shipped build stubs `bench-renderers.ts`) |

Desktop reading order: `app/App.tsx` → `features/chat/presentation/shell/ChatPanel.tsx`
→ `shell/ChatBody.tsx` → `thread/ConversationView.tsx` → `thread/messages/MessageRow.tsx` and `composer/Composer.tsx`.
Each component imports the hooks and helpers it uses directly. Both entry points import `styles.css`,
which loads `app/theme.css` and then one stylesheet per area, in this order (it is the only place they are imported, so
the cascade is the same in both apps): `shared/shared.css` (metadata line, avatar and sender hues, text actions,
platform tag), `shell/shell.css` (grid, account header, theme menu, pane switching), `shell/rail/app-rail.css`, `conversations/rail.css` (conversation list),
`thread/thread.css`, `attachments/attachment.css`, `composer/composer.css`, `thread/status/chat-status.css`, `conversations/new-chat.css`, `shell/screens/loading.css`, `shell/screens/login.css`,
`shell/screens/error-screen.css`, `web/tab/tab-notice.css`, `thread/header/presence.css`. A rule's narrow- and medium-window media queries live in its area's file. Make a
visual change in the file of the area it changes so browser and desktop stay aligned.

Tokens live in `app/theme.css` and use the ZaUI names the design canvas uses (`--background`, `--surface`, `--surface-pressed`,
`--surface-selected`, `--text-primary/secondary/tertiary`, `--text-on-color`, `--brand`, `--link`, `--divider`, `--border`,
`--border-selected`, `--shadow-card/popover`). The values are still the pre-canvas ones; the canvas values replace them in
`theme.css` alone. Tokens ZaUI has no role for (`--bg-subtle`, `--surface-hover`, `--accent-*`, `--bubble-*`, `--hue-*`,
`--online`, ...) keep their names. `--background` must equal `WINDOW_BACKGROUND` in `src/main/adapters/shell/theme.ts`
(a unit test checks it).

Access is injected, never imported (UI names its types from `features/chat/ports/`): `main.tsx` builds `createDesktopChatAccess(desktop)` and passes it to `App`;
`web/main.tsx` builds `createBrowserChatAccess(createWorkerChatApi(worker))` and passes it to `WebChat`, with the Worker's custom react stills as `stillUrl`. Desktop access
owns history, read marking, drafts, search and the preload chat API; browser access owns only a snapshot, the
messages the page holds and the login/logout/send/retry actions, so the browser never acquires a desktop-only capability.
Both platforms give the conversation list and the New chat dialog a `DirectoryPort` (IPC on desktop, the bridge's
`/api/directory/*` routes in the browser).

For the browser flow, start with `web/WebChat.tsx`, then the hooks `presentation/shell/state/useBrowserChat.ts`, `shell/state/useWebSession.ts` and `conversations/useDirectoryConversations.ts`, then `application/access/browser-chat.ts`, `application/directory/known-conversations.ts` and `adapters/web/worker-api.ts`.
