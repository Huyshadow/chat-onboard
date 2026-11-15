# Handoff: Chat UI v2 (updated 2026-11-13, after step 0)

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
| 1 shared thread | `refactor/shared-thread` | `chore/harness-db-guard` | **Plan written and committed; not built yet.** Not pushed |
| 2 CSS split + ZaUI tokens | `refactor/chat-css-split` | step 1 | Not started; plan it when step 1 is done |
| 3 restyle | `feat/chat-ui-v2-restyle` | step 2 | Not started |
| 4 receipts | `feat/seen-receipts` | step 3 | Not started |
| 5 backend proposal doc | `docs/chat-v2-backend-proposal` | step 4 | Not started |

Each step gets its own plan in `docs/superpowers/plans/` when it starts, because each one builds on code the previous step
changes. Step 1's plan: `docs/superpowers/plans/2026-11-13-chat-ui-v2-step1-shared-thread.md`.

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

## Step 1 decisions waiting on the owner

The plan makes three calls the owner has not confirmed yet. Ask before building if they have not answered:

1. "No visual change" is exact for desktop. The browser adopts the desktop row (runs via `data-continued`, sender hue,
   `chat-sender`/`chat-actions` wrappers); no Discard in the browser (it has no discard action); browser keeps visible
   sender names in direct chats until step 3.
2. The browser textarea becomes `readOnly` while a send is in flight (was `disabled`), same as desktop.
3. Deferred: `dayKey`/day separators, first-of-run sender name and the back button's unread count go to step 3;
   `ThreadMessage.receipt` goes to step 4.

Execution method was offered as **Native (recommended)**: implement all 5 tasks in one session, then one fresh reviewer
on the whole branch; or Subagent-driven (one implementer + reviewer per task). Not chosen yet.

## Facts found in the code (so nobody re-checks them)

- Desktop and browser share `features/chat/presentation/*`, except the thread: the browser draws its own in
  `renderer/web/BrowserThread.tsx` (used only by `web/ChatLayout.tsx`).
- Desktop rows are `ViewMessage` (`application/history-model.ts`, has `clientMsgId`, `mine`, `uploading` state, object
  attachment). Browser rows are `ChatViewMessage` (`@shared/domain/chat-view.ts`, has `key`, no `mine`, attachment is a
  file name string, browser actions only `retry`).
- `MessageRow` is `memo`ed; keep converted messages identity-stable (plan: `WeakMap` cache) or upload progress re-renders
  every row.
- Region labels differ and tests rely on both: desktop `<section aria-label={title}>`, browser `aria-label="Conversation"`
  (`tests/component/presence-ui.test.tsx`). The browser list is `role="log" name="Messages"` (`tests/component/web-chat.test.tsx`).
- e2e test ids: `chat-message` (desktop, ~45 uses) and `web-message` (browser, in `multi-tab-lock`, `web-chat`,
  `web-auth-live`, `web-parity-live`, `web-worker-chat` specs and `tests/demo/auth-demo.spec.ts`). Step 1 renames
  `web-message` → `chat-message` in one mechanical commit.
- No day separators exist today; `continuesGroup` in `presentation/utils/model.ts` is the run rule.
- Stack: React 19.3, vitest (`node` project: `tests/web`, `tests/unit`; `component` project: `tests/component`,
  happy-dom), Playwright e2e (`pnpm e2e`; live specs need `pnpm test:live` and the local stack).
- Both clients send `PROTOCOL_VERSION = 2` (`frontend/src/chat/adapters/server/protocol.ts`), so the server already
  sends `RECEIPT`. `chat/adapters/server/engine.ts` drops it today. Clients send only `READ`, not `DELIVERED` (step 4).
- `messages.ref_seq` exists, but `postgres/messages.go:133,194` fills it only for recall. The schema has
  `reaction_added`/`reaction_removed` events (`001_init.sql:561`) but no writer. Typing fan-out goes through Redis.

## Next action

1. Get the owner's answer on the three step 1 calls and the execution method (or take their answer from the prompt).
2. In the worktree, `git switch refactor/shared-thread`, then execute the step 1 plan.
3. Finish with Task 5: `gh pr list --head refactor/shared-thread --state all`, push, draft PR with base
   `chore/harness-db-guard`, "Depends on #153".
4. Then plan step 2 with `superpowers:writing-plans`.

## Prompt for a fresh session

> In `.claude/worktrees/chat-ui-v2`, switch to branch `refactor/shared-thread` and read
> `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md`, the design doc and
> `docs/superpowers/plans/2026-11-13-chat-ui-v2-step1-shared-thread.md`. I accept the plan's three step 1 calls.
> Execute it Native style (superpowers:executing-plans), then one reviewer on the whole branch, then open the stacked
> draft PR on `chore/harness-db-guard` (#153). Don't touch the Postgres/Redis adapters or migrations.
