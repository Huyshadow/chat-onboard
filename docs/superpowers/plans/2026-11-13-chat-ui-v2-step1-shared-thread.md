# Chat UI v2, Step 1: Shared Thread Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Desktop `ConversationView` and browser `BrowserThread` draw the thread with the same presentational components (`ThreadHeader`, `MessageList`, `MessageRow`, `ComposerView`) fed by one shared `ThreadMessage` shape.

**Architecture:** A pure module `presentation/utils/thread-message.ts` defines `ThreadMessage` and converts desktop `ViewMessage` and browser `ChatViewMessage` into it. The four components live under `presentation/components/thread/` and import no access, IPC, Worker or IndexedDB. `ConversationView`, `Composer` and `BrowserThread` become containers that map their data into props. No CSS changes in this step.

**Tech Stack:** React 19 + TypeScript, vitest (node + happy-dom projects), Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md` (Step 1). Branch `refactor/shared-thread`, stacked on `chore/harness-db-guard` (PR #153).

**Deferred on purpose:** these parts of the spec's step 1 list only matter once something visible uses them, and this step changes nothing visible. `dayKey` and day separators, plus the first-of-run sender name, move to step 3, where the real separators and sender hues ship. So does the unread count on the back button, which belongs to step 3's phone-width switch. `ThreadMessage.receipt` is added in step 4. Today's `continuesGroup` already plays the role of `runsOf`.

## Global Constraints

- Shared components stay presentational: no imports from `adapters/`, `@shared/ipc`, Worker or IndexedDB code. Each container maps its own data to the shared props.
- `@renderer/features/chat/application/*` stays free of React and DOM.
- No CSS changes. Existing class names (`chat-message`, `chat-bubble`, `chat-meta`, `chat-sender`, `chat-body`, `chat-time`, `chat-actions`, `chat-link`, `chat-thread-header`, `chat-back`, `chat-avatar`, `chat-messages`, `chat-composer`, `chat-composer-bar`, `chat-attach`, `chat-send`, `chat-hint`) stay.
- "No visual change" holds exactly for desktop. The browser now gets the desktop's markup, so it picks up desktop row details the CSS already styles: `data-continued` runs, sender `data-hue`, and the `chat-sender`/`chat-actions` wrappers. That's the point of sharing them. The browser keeps its visible sender names in direct chats (`showSenders` = `true`) until step 3.
- One test id for message rows: `data-testid="chat-message"`. `web-message` goes away, renamed in one mechanical e2e commit. No assertion gets weaker.
- Region labels stay: desktop `<section aria-label={title ?? `Conversation ${convId}`}>`, browser `aria-label="Conversation"` (component tests select both).
- The message list keeps `role="log"` with `aria-label="Messages"` (browser component test selects it), now on both apps.
- No changes under `backend/` (the step 0 guard enforces this for the Postgres/Redis folders).

## Review Focus

1. A pending desktop row keeps its React key when it becomes sent (`c:<clientMsgId>`), so an attachment's `<img>`/`<video>` isn't remounted. Pinned in Task 1 (`key` equals `rowKey`).
2. Converting a `ViewMessage` gives back the same `ThreadMessage` object for the same input, so a memoized `MessageRow` doesn't re-render every row on each upload-progress tick. Pinned in Task 1.
3. Browser failed rows: Retry is disabled while `busy`, and there's no Discard button because the browser has no discard action. Pinned in Task 2.
4. Pressing Enter during IME composition (Vietnamese input) must not send; Shift+Enter inserts a newline. Pinned in Task 3.
5. A browser snapshot with `user: null` (before sign-in completes) marks no message as mine and doesn't crash. Pinned in Task 1.

---

### Task 1: `ThreadMessage` and converters

**Files:**
- Create: `frontend/src/renderer/features/chat/presentation/utils/thread-message.ts`
- Modify: `frontend/src/renderer/features/chat/presentation/utils/model.ts:19-27` (widen `continuesGroup`'s parameter type only)
- Test: `frontend/tests/web/thread-message.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ThreadAttachment =
    | { kind: 'media'; attachment: ViewAttachment }   // desktop: drawn by AttachmentView
    | { kind: 'elsewhere'; name: string };            // browser: "Attachment: <name> (open in desktop)"
  export interface ThreadMessage {
    key: string;                 // React key, stable from pending to sent
    clientMsgId: string | null;  // what Retry/Discard act on; null for others' rows
    mine: boolean;
    sender: string;
    body: string;
    ts: number;
    state: 'sent' | 'uploading' | 'pending' | 'failed';
    attachment: ThreadAttachment | null;
  }
  export function fromViewMessage(m: ViewMessage): ThreadMessage;                       // desktop
  export function fromChatViewMessage(m: ChatViewMessage, user: string | null): ThreadMessage; // browser
  ```
  `continuesGroup(messages: readonly Pick<ThreadMessage, 'sender' | 'mine' | 'state' | 'ts'>[], i: number): boolean`. Same body; `ViewMessage[]` callers still type-check.

- [ ] **Step 1: Write the failing tests** in `tests/web/thread-message.test.ts`:
  - `fromViewMessage` of a pending row with `clientMsgId: 'a'` → `key === rowKey(m) === 'c:a'`, `clientMsgId: 'a'`; of an others' row with `seq: 7` → `key: 's:7'`, `clientMsgId: null`.
  - `fromViewMessage(m) === fromViewMessage(m)` (same object, cached in a module `WeakMap<ViewMessage, ThreadMessage>`); a changed copy `{ ...m, state: 'sent' }` gives a different object.
  - an attachment row → `attachment: { kind: 'media', attachment: m.attachment }`; no attachment → `null`.
  - `fromChatViewMessage({ key: 'k1', sender: 'bob', state: 'failed', attachment: 'cat.png', … }, 'bob')` → `{ key: 'k1', clientMsgId: 'k1', mine: true, state: 'failed', attachment: { kind: 'elsewhere', name: 'cat.png' } }`.
  - `fromChatViewMessage(m, null).mine === false`; others' sent row has `clientMsgId: null`.
  - `continuesGroup` takes `ThreadMessage[]`: two of alice's sent rows 1 minute apart → `true`; `GROUP_GAP_MS + 1` apart → `false`.

- [ ] **Step 2: Run, expect failure**
  Run: `cd frontend && pnpm vitest run tests/web/thread-message.test.ts`
  Expected: FAIL, module `thread-message` not found.

- [ ] **Step 3: Implement** `thread-message.ts` with the interfaces above. `fromViewMessage` uses `rowKey`. `fromChatViewMessage` sets `clientMsgId` to `m.key` only for your own rows (the browser retries by key). Widen the `continuesGroup` type in `model.ts`.

- [ ] **Step 4: Run, expect pass**
  Run: `pnpm vitest run tests/web/thread-message.test.ts tests/web/chat-model.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git commit -m "refactor(chat): one ThreadMessage shape both apps convert into"`

### Task 2: `ThreadHeader`, `MessageList`, `MessageRow` in `thread/`; desktop uses them

**Files:**
- Create: `frontend/src/renderer/features/chat/presentation/components/thread/ThreadHeader.tsx`
- Create: `frontend/src/renderer/features/chat/presentation/components/thread/MessageList.tsx`
- Move + modify: `components/MessageRow.tsx` → `components/thread/MessageRow.tsx`
- Modify: `frontend/src/renderer/features/chat/presentation/components/ConversationView.tsx`
- Test: `frontend/tests/component/thread-components.test.tsx`

**Interfaces:**
- Consumes: Task 1's `ThreadMessage`, `continuesGroup`.
- Produces:
  ```ts
  // ThreadHeader.tsx: the current header markup, unchanged
  interface ThreadHeaderProps { convId: number; title: string | null; kind: 'direct' | 'group' | null;
    memberCount: number | null; presence: boolean | undefined; onBack?(): void }
  // MessageRow.tsx
  export interface RowActions { retry(clientMsgId: string): void; discard?(clientMsgId: string): void;
    save?(mediaId: string): void; onMediaLoad?(): void }
  interface MessageRowProps { message: ThreadMessage; continued: boolean; onlineEpoch: number;
    progress: UploadProgress | undefined; actions: RowActions; busy: boolean; showSender: boolean }
  // MessageList.tsx
  interface MessageListProps { messages: readonly ThreadMessage[]; actions: RowActions; showSenders: boolean;
    busy?: boolean; onlineEpoch?: number; progress?: ReadonlyMap<string, UploadProgress>;
    emptyText?: string; extra?: ReactNode;            // extra: rendered first inside the <ol> (desktop LoadOlder)
    listRef?: RefObject<HTMLOListElement | null>; onScroll?(): void }
  ```
  `MessageList` renders `<ol className="chat-messages" role="log" aria-label="Messages">`. Each row gets `continued={continuesGroup(messages, i)}`, `onlineEpoch` only for `attachment?.kind === 'media'` (else `0`, as today), and `progress.get(clientMsgId)`. When `messages` is empty and `emptyText` is set, it renders `<li className="chat-pick"><p className="empty">{emptyText}</p></li>`.
  `MessageRow` keeps today's desktop markup and `memo`. A `'media'` attachment renders `AttachmentView` (`onSave={actions.save ?? noop}`, `onLoad={actions.onMediaLoad ?? noop}`); `'elsewhere'` renders `<small className="chat-meta">Attachment: {name} (open in desktop)</small>`. Retry and Discard are each `disabled={busy}`. Discard renders only when `actions.discard` exists.

- [ ] **Step 1: Write the failing tests** in `tests/component/thread-components.test.tsx` (render `MessageList` directly):
  - a failed mine row with `actions = { retry }` and `busy` → Retry button is disabled, no `Discard` button; with `busy: false` clicking Retry calls `retry('k1')`.
  - an `'elsewhere'` attachment shows text `Attachment: cat.png (open in desktop)`, and there's no `[data-testid="chat-attachment"]`.
  - `emptyText="No messages yet. Say hello!"` with `[]` shows that text; without `emptyText`, the `<ol>` has no `<li>`.
  - `extra={<li>older</li>}` renders before the first row.
  - `getByRole('log', { name: 'Messages' })` exists; each row has `data-testid="chat-message"`.
  - `ThreadHeader` without `onBack` has no `Back to conversations` button; with it, clicking calls it.

- [ ] **Step 2: Run, expect failure**
  Run: `pnpm vitest run tests/component/thread-components.test.tsx`
  Expected: FAIL, modules not found.

- [ ] **Step 3: Implement** the three components. Then change `ConversationView` to render `ThreadHeader` and `MessageList` with `messages={useMemo(() => messages.map(fromViewMessage), [messages])}`, `showSenders={kind !== 'direct'}`, `progress`, `onlineEpoch`, `listRef={list}`, `onScroll={scroll.onScroll}`, and `extra={hasMore === true && <LoadOlder … />}`. `LoadOlder`, the `<section>`, the dock and the error alert stay in `ConversationView`. Delete the old `components/MessageRow.tsx` and update its imports.

- [ ] **Step 4: Run, expect pass**
  Run: `pnpm vitest run --project component && pnpm typecheck`
  Expected: PASS. All existing desktop component tests (`chat-redesign`, `presence-ui`, `conversation-rail`, …) pass unchanged.

- [ ] **Step 5: Commit**
  `git commit -m "refactor(chat): shared ThreadHeader, MessageList and MessageRow; desktop thread uses them"`

### Task 3: `ComposerView`; desktop `Composer` becomes its container

**Files:**
- Create: `frontend/src/renderer/features/chat/presentation/components/thread/ComposerView.tsx`
- Modify: `frontend/src/renderer/features/chat/presentation/components/Composer.tsx`
- Test: `frontend/tests/component/thread-components.test.tsx` (add a `describe('ComposerView')`)

**Interfaces:**
- Produces:
  ```ts
  interface ComposerViewProps { draft: string; onDraftChange(draft: string): void; onSend(): void;
    onAttach?(): void;                 // no prop → no Attach button (browser)
    busy: boolean;                     // a send/attach is in flight: textarea readOnly, buttons disabled
    blockedBy?: string | undefined;    // id of the element saying why: textarea disabled, buttons disabled
    placeholder?: string; hint?: string }
  ```
  The markup is a `<form className="chat-composer">` whose submit calls `onSend` (Send becomes `type="submit"`), followed by `<p id="chat-composer-hint" className="chat-meta chat-hint">{hint}</p>`. Defaults: `placeholder = 'Write a message…'`, `hint = 'Enter to send · Shift+Enter for a new line'`. Send is disabled when `busy || !!blockedBy || draft.trim() === ''`. Enter without Shift and outside IME composition prevents the default and calls `onSend`. The textarea's `aria-describedby` and `maxLength={MAX_CHAT_BODY}` stay as today.
- `Composer` keeps `send`, `attach`, `sendId`/`attachId` and `useDraft`, and passes `hint={composerHint(draft)}`. Its `onDraftChange` resets `sendId.current = null` before `setDraft`.

- [ ] **Step 1: Write the failing tests:**
  - empty or whitespace draft → Send `toBeDisabled()`; `'hi'` → enabled; `busy` → disabled and textarea has `readOnly`; `blockedBy="x"` → textarea disabled.
  - Enter calls `onSend` once; Shift+Enter doesn't; Enter `keyDown` with `isComposing: true` doesn't.
  - no `onAttach` → no `Attach` button; with it, clicking calls it.

- [ ] **Step 2: Run, expect failure**
  Run: `pnpm vitest run tests/component/thread-components.test.tsx`
  Expected: the `ComposerView` cases FAIL.

- [ ] **Step 3: Implement** `ComposerView` and make `Composer` render it.

- [ ] **Step 4: Run, expect pass**
  Run: `pnpm vitest run --project component && pnpm typecheck`
  Expected: PASS, including the existing draft and request-key tests.

- [ ] **Step 5: Commit**
  `git commit -m "refactor(chat): shared ComposerView; desktop Composer only keeps drafts, sends and attaches"`

### Task 4: Browser thread on the shared components, one message test id

**Files:**
- Modify: `frontend/src/renderer/web/BrowserThread.tsx` (container only; `ThreadControls` stays exported)
- Modify (mechanical rename `web-message` → `chat-message`): `frontend/tests/e2e/{multi-tab-lock,web-chat,web-auth-live,web-parity-live,web-worker-chat}.spec.ts`, `frontend/tests/demo/auth-demo.spec.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- `BrowserThread` keeps its props. It renders `<section className="chat-conv" aria-label="Conversation">`, then `ThreadHeader` with `onBack`, then `MessageList` with `messages = snapshot.messages.filter(convId === selected).map((m) => fromChatViewMessage(m, snapshot.user))`, `actions = { retry: (id) => void act({ type: 'retry', clientMsgId: id }) }`, `busy`, `showSenders` = `true` and `emptyText="No messages yet. Say hello!"`. Inside `.chat-dock` comes `ComposerView` with `draft`, `onDraftChange={setDraft}`, `onSend={() => void send()}` and `busy`.

- [ ] **Step 1: Rewrite `BrowserThread`** as above. Delete its own row, header and composer markup.

- [ ] **Step 2: Run the browser component tests**
  Run: `pnpm vitest run tests/component/web-chat.test.tsx tests/component/presence-ui.test.tsx && pnpm typecheck`
  Expected: PASS without changing either test file. If one fails, fix the component, not the assertion.

- [ ] **Step 3: Commit** `git commit -m "refactor(web): browser thread draws the shared thread components"`

- [ ] **Step 4: Rename the test id in e2e and demo specs (mechanical)**
  Run: `grep -rl "web-message" tests | xargs sed -i '' 's/web-message/chat-message/g' && ! grep -rn "web-message" src tests`
  Expected: the last `grep` prints nothing. `git diff --stat` shows only the six spec files, with the same number of lines added and removed.

- [ ] **Step 5: Commit** `git commit -m "test(e2e): select browser message rows by the shared chat-message id"`

### Task 5: Full verification and stacked PR

- [ ] **Step 1:** `pnpm lint && pnpm typecheck && pnpm test`. Expected: all green.
- [ ] **Step 2:** `pnpm e2e`. Expected: all specs that don't need the live stack pass. `web-auth-live`/`web-parity-live` run under `pnpm test:live` when the local stack is up; report them as skipped if it isn't.
- [ ] **Step 3:** Desktop screenshot check: open a direct and a group thread with the app before (`chore/harness-db-guard`) and after. They should look the same.
- [ ] **Step 4:** `gh pr list --head refactor/shared-thread --state all` → report. Then `git push -u origin refactor/shared-thread` and `gh pr create --draft --base chore/harness-db-guard --head refactor/shared-thread`. The body lists the browser's adopted desktop row details (from Global Constraints), the test id rename, and "Depends on #153".
