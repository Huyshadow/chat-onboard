# Handoff: Chat UI v2 (updated 2026-11-13, after step 1)

## Where things are

- **Worktree:** `.claude/worktrees/chat-ui-v2`. The main checkout (`feat/chat-ui-v2`) is untouched; work only in the worktree.
- **Design doc:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md`. **Approved by the owner on 2026-11-13**, including the
  step 4 addition: the clients send `DELIVERED` (resend after reconnect; e2e "B online but not in the chat → Received; B opens
  it → Seen").
- **Design source:** the canvas at https://claude.ai/artifact/9DAubnxMWDZh6ZKzSHjqyc. Read `project/*.dc.html` and
  `project/ds/zauizalodesignsystem-c93c52/tokens.css` with the Artifact tool's read action.

| Step | Branch | Base | State |
|---|---|---|---|
| 0 harness guard | `chore/harness-db-guard` | `main` | Built, pushed, **draft PR #153**. 22/22 hook tests pass |
| 1 shared thread | `refactor/shared-thread` | `chore/harness-db-guard` | **Built, pushed, draft PR #154** ("Depends on #153"). Reviewed; one fix applied |
| 2 CSS split + ZaUI tokens | `refactor/chat-css-split` | step 1 | **Branch created locally (holds only this handoff commit), not pushed. No plan yet: write it first** |
| 3 restyle | `feat/chat-ui-v2-restyle` | step 2 | Not started |
| 4 receipts | `feat/seen-receipts` | step 3 | Not started |
| 5 backend proposal doc | `docs/chat-v2-backend-proposal` | step 4 | Not started |

Each step gets its own plan in `docs/superpowers/plans/` when it starts, because each one builds on code the previous step
changes. Step 1's plan (done): `docs/superpowers/plans/2026-11-13-chat-ui-v2-step1-shared-thread.md`.

## What the owner decided

| Decision | Choice |
|---|---|
| Scope | Refactor **and** restyle the UI to the canvas, on desktop and browser |
| Approach | **A**: shared thread components → CSS split + ZaUI tokens → restyle once → receipts |
| Backend | Allowed, but **no change to Postgres/Redis access** (`core/adapters/{postgres,redis}`, `cs/adapters/redis`, `migrations`). The step 0 hook blocks these once this checkout's settings load it |
| Replies, reactions, typing | **Not built.** They need Postgres/Redis, so step 5 is a proposal doc for the owner to apply |
| Receipts | **Zalo style**, in **both 1:1 and group**: Sent → Received → Seen (1:1: peer avatar; group: "Seen by N" + reader avatars), on your last message only |
| Kinds | Every UI change applies to 1:1 and group threads alike |
| PRs | One stacked draft PR per step (CLAUDE.md); run `gh pr list --head <branch>` first |
| Step 1 calls | Accepted: browser adopts the desktop row (no Discard, sender names kept in direct chats until step 3); browser textarea `readOnly` while sending; day separators, first-of-run sender name, back-button unread count → step 3; `ThreadMessage.receipt` → step 4 |
| Execution method | **Native** (`superpowers:executing-plans`): all tasks inline, then one fresh reviewer on the whole branch. Worked well for step 1; keep it unless the owner says otherwise |

## Step 1 result (PR #154)

- `presentation/utils/thread-message.ts`: `ThreadMessage`, `fromViewMessage` (WeakMap-cached, key = `rowKey`),
  `fromChatViewMessage(m, user)` (a failed row keeps `clientMsgId = key` even when `user` is null).
- `presentation/components/thread/`: `ThreadHeader`, `MessageList` (`role="log"`, `aria-label="Messages"`, `extra` slot for
  LoadOlder, `emptyText`), `MessageRow` (moved here; Discard only when `actions.discard` exists; Retry/Discard `disabled={busy}`),
  `ComposerView` (`<form className="chat-composer">`, Send `type="submit"`, Attach only with `onAttach`, IME-safe Enter).
- `ConversationView`, `Composer`, `web/BrowserThread.tsx` are containers now. Test id is `chat-message` everywhere.
- Deferred minors from the review (owner decides): browser rows re-render on every snapshot (`useMemo` the converted list on
  `[snapshot.messages, selected, snapshot.user]` and the actions on `[act]`); no Safari `keyCode 229` IME test.

## Facts found in the code (so nobody re-checks them)

### Environment and tests
- A fresh worktree has no `node_modules`: run `pnpm install --frozen-lockfile` in `frontend/` first (≈10 s).
- **Before `pnpm e2e`, `rm -rf .vite out .run test-results` in `frontend/`.** Stale build output made `web-chat.spec.ts`
  fail at desktop sign-in ("Invalid account name or password") although the code was fine; a clean rebuild passed.
- e2e baseline on step 1: **37 passed, 6 failed, 10 skipped.** The 6 failures are `tests/e2e/reaction/*` (they need
  `window.__reactionHarness`, which is in neither `main` nor this stack) and are expected. Skips: `web-auth-live`,
  `web-parity-live` (need `pnpm test:live` + local stack) and `reaction-goals` placeholders.
- No `@testing-library/jest-dom`: assert `(el as HTMLButtonElement).disabled`, not `toBeDisabled()`.
- `tests/component/chat-perf.test.tsx` mocks `components/thread/MessageRow` by path and counts renders by `props.message.key`.
  Move or rename `MessageRow` again → update that mock.
- Screenshot check without PIL: the e2e already writes `test-results/chat-layout-{desktop,web}-…/{wide,compact,dark}.png`,
  `chat-M8…/chat-media*.png` and `web-chat…/{desktop,browser}-pingpong.png`. Build the base branch in a temporary
  `git worktree add --detach <scratch> <base>`, run `chat-layout.spec.ts web-chat.spec.ts` there, and compare by eye.
  On desktop `compact` = `wide` (the spec resizes only the web page). Hashes always differ (device id, overlay scrollbar).

### Code
- Desktop rows are `ViewMessage` (`application/history-model.ts`); browser rows are `ChatViewMessage`
  (`@shared/domain/chat-view.ts`). Both now go through `ThreadMessage`.
- Region labels: desktop `<section aria-label={title ?? `Conversation ${convId}`}>`, browser `aria-label="Conversation"`
  (`tests/component/presence-ui.test.tsx`). The list is `role="log" name="Messages"` in both (`tests/component/web-chat.test.tsx`).
- `continuesGroup` in `presentation/utils/model.ts` is the run rule (now typed on a `Pick<ThreadMessage, …>`). No day separators yet.
- Stack: React 19.3, vitest (`node` project: `tests/web`, `tests/unit`; `component` project: `tests/component`,
  happy-dom), Playwright e2e (`pnpm e2e`; live specs need `pnpm test:live` and the local stack).
- Both clients send `PROTOCOL_VERSION = 2` (`frontend/src/chat/adapters/server/protocol.ts`), so the server already
  sends `RECEIPT`. `chat/adapters/server/engine.ts` drops it today. Clients send only `READ`, not `DELIVERED` (step 4).
- `messages.ref_seq` exists, but `postgres/messages.go:133,194` fills it only for recall. The schema has
  `reaction_added`/`reaction_removed` events (`001_init.sql:561`) but no writer. Typing fan-out goes through Redis.

### For step 2 (CSS)
- `frontend/src/renderer/styles.css` is two lines: `@import './app/theme.css';` then
  `@import './features/chat/presentation/chat.css';`. It is imported by `renderer/main.tsx` (desktop) and
  `renderer/web/main.tsx` (browser); `renderer/README.md` describes this order.
- `features/chat/presentation/chat.css` is **1572 lines with 6 `@media` blocks**; `app/theme.css` is **604 lines, ~136
  custom properties**. Step 2 splits `chat.css` per area next to its component and renames tokens to the ZaUI names
  (design doc, Step 2 section); no visual change.
- Class names the shared thread components rely on (keep them): `chat-message`, `chat-bubble`, `chat-meta`, `chat-sender`,
  `chat-body`, `chat-time`, `chat-actions`, `chat-link`, `chat-failed`, `chat-thread-header`, `chat-back`, `chat-avatar`,
  `chat-messages`, `chat-pick`, `chat-older`, `chat-sentinel`, `chat-composer`, `chat-composer-bar`, `chat-attach`,
  `chat-send`, `chat-hint`, `chat-dock`, `chat-conv`; attributes `data-mine`, `data-state`, `data-continued`, `data-hue`, `data-kind`.

## Next action

1. In the worktree, `git switch refactor/chat-css-split` (based on `refactor/shared-thread`, local only).
2. Write the step 2 plan with `superpowers:writing-plans` from the design doc's Step 2 section into
   `docs/superpowers/plans/2026-11-13-chat-ui-v2-step2-css-split.md`; commit it. Surface any calls that need the owner.
3. Execute it Native style, one reviewer on the whole branch, then `gh pr list --head refactor/chat-css-split --state all`,
   push, draft PR with base `refactor/shared-thread`, "Depends on #154".

## Prompt for a fresh session

> In `.claude/worktrees/chat-ui-v2`, switch to branch `refactor/chat-css-split` and read
> `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md` and the design doc. Write the step 2 plan (CSS split + ZaUI
> tokens) with superpowers:writing-plans and show me any calls it makes that need my answer. Once I answer, execute it
> Native style (superpowers:executing-plans), then one reviewer on the whole branch, then open the stacked draft PR on
> `refactor/shared-thread` (#154). Don't touch the Postgres/Redis adapters or migrations.
