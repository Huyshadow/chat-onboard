# Handoff: Chat UI v2 (2026-11-13)

## Where things are

- **Worktree:** `.claude/worktrees/chat-ui-v2`, branch `worktree-chat-ui-v2`, based on `origin/main` `b207d90`.
  Nothing committed yet. The main checkout (`feat/chat-ui-v2`) is untouched.
- **Design doc:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md`. Written, checked by a reviewer, and every
  question answered. **Approved by the owner on 2026-11-13**, with one addition: step 4 makes the clients send `DELIVERED` (today they
  send only `READ`, so "Received" would never show).
- **Design source:** the canvas at https://claude.ai/artifact/9DAubnxMWDZh6ZKzSHjqyc. Read `project/*.dc.html` and
  `project/ds/zauizalodesignsystem-c93c52/tokens.css` with the Artifact tool's read action.

## What the owner decided

| Decision | Choice |
|---|---|
| Scope | Refactor **and** restyle the UI to the canvas, on desktop and browser |
| Approach | **A**: shared thread components → CSS split + ZaUI tokens → restyle once → receipts |
| Backend | Allowed, but **no change to Postgres/Redis access** (`core/adapters/{postgres,redis}`, `cs/adapters/redis`, `migrations`) |
| Replies, reactions, typing | **Not built.** They need Postgres/Redis, so step 5 is a proposal doc for the owner to apply |
| Receipts | **Zalo style**, in **both 1:1 and group**: Sent → Received → Seen (1:1: peer avatar; group: "Seen by N" + reader avatars), on your last message only |
| Kinds | Every UI change applies to 1:1 and group threads alike |
| PRs | One stacked draft PR per step (CLAUDE.md); run `gh pr list --head <branch>` first |

## Steps (each one a branch and a draft PR, stacked)

0. `chore/harness-db-guard`: a PreToolUse hook that blocks Write/Edit/Bash writes to the Postgres/Redis paths above,
   plus a shell test.
1. `refactor/shared-thread`: `ThreadHeader`, `MessageList`, `MessageRow`, `ComposerView` shared by
   `ConversationView` (desktop) and `BrowserThread` (browser). No visual change.
2. `refactor/chat-css-split`: split the 1,572-line `chat.css` per component; rename `theme.css` tokens to ZaUI names.
3. `feat/chat-ui-v2-restyle`: the canvas look plus fixes (group sender names and hues, real day separators, truly
   disabled Send, keyboard-reachable tabs and rows, New chat chip/checkbox sync and 44px targets, empty list state,
   browser phone-width list/thread switch).
4. `feat/seen-receipts`: parse `RECEIPT` (already sent by the server over protocol v2) → per-member cursors → IPC and
   browser snapshot → `receiptFor()` rules → UI.
5. `docs/chat-v2-backend-proposal`: replies, reactions and typing, with the exact Postgres/Redis changes for the owner.

## Facts found in the code (so nobody re-checks them)

- Desktop and browser share `features/chat/presentation/*`, except the thread: the browser draws its own in
  `renderer/web/BrowserThread.tsx`.
- Both clients send `PROTOCOL_VERSION = 2` (`frontend/src/chat/adapters/server/protocol.ts`), so the server already
  sends `RECEIPT`. `chat/adapters/server/engine.ts` drops it today.
- `messages.ref_seq` exists, but `postgres/messages.go:133,194` fills it only for recall. The schema has
  `reaction_added`/`reaction_removed` events (`001_init.sql:561`) but no writer. Typing fan-out between nodes goes
  through the Redis publisher.
- The existing hook `.claude/hooks/block-connection-strings.sh` blocks literal DSNs only.
- e2e tests select by class and by `data-testid` (`chat-message` on desktop, `web-message` in the browser).

## Next action

1. The owner approves the design doc, or says what to change.
2. Then invoke `superpowers:writing-plans` on the design doc. Start with step 0.

## Prompt for a fresh session

> In `.claude/worktrees/chat-ui-v2`, read `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md` and
> `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md`. The design is approved. Use superpowers:writing-plans to
> plan it, then build step 0 (harness guard) as the first stacked draft PR. Don't touch the Postgres/Redis adapters
> or migrations.
