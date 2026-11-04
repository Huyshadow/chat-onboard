# Renderer

`main.tsx` starts the Electron renderer; `web/main.tsx` starts the browser client.

| Folder | What belongs here |
| --- | --- |
| `app/` | Desktop app shell and shared web/desktop theme |
| `web/` | Browser page and HTTP adapter; imports the shared theme and chat styles |
| `features/chat/components/` | Chat UI; shared visual classes also used by the browser |
| `features/chat/hooks/` | React state, subscriptions, drafts and scrolling |
| `features/chat/cache/` | IndexedDB cache and its schemas |
| `features/chat/search/` | Search client, worker and matching logic |
| `features/chat/utils/` | Message model, UI copy, attachment display and scroll calculations |
| `lib/` | Renderer utilities used across features |

Desktop reading order: `app/App.tsx` → `features/chat/components/ChatPanel.tsx`
→ `ChatBody.tsx` → `ConversationView.tsx` → `MessageRow.tsx` and `Composer.tsx`.
Each component imports the hooks and helpers it uses directly. Both entry points import `styles.css`,
which loads `app/theme.css` followed by `features/chat/chat.css`. Keep visual changes in those source
stylesheets so browser and desktop stay aligned.

For the browser flow, start with `web/WebChat.tsx`, then `web/api.ts`.
