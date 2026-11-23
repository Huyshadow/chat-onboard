# Telegram Web (telegram-t 12.0.47): reactions and the "+N" paid batch

Date: 2026-11-19. Source: `Onboarding_Project/Telegram-web-z/src` (commit `f67a40879`, package `telegram-t` 12.0.47). Paths below are relative to `src/`. Read-only, code reading only (no runtime capture). Companion to the Desktop note: [2026-11-19-telegram-desktop/reactions.md](2026-11-19-telegram-desktop/reactions.md).

## Summary

The web client uses the same server API as Desktop but different client logic. A normal reaction tap draws at once and sends `messages.sendReaction` with **your full set** of reactions for the message. There's no timer, no cancelling of the older request, and no "ignore updates while sending" guard. If the request fails, the screen is **rolled back** to the set from before that tap. Paid (Stars) reactions are the only "+N" kind. Taps are added into a local `localAmount`, a 5 s toast with Undo is shown, and every new tap **restarts the 5 s**. When the toast times out, one `messages.sendPaidReaction` goes out with the summed `count` and a fresh `random_id`. The server holds all counts. Clients refetch them every 20 s for groups and channels.

## 1. Data model (client)

- Per message: `reactions.results: ApiReactionCount[]`, one row per reaction kind: `{ reaction, count, chosenOrder?, localAmount?, localIsPrivate?, localPeerId?, localPreviousChosenOrder? }` (`api/types/messages.ts:884`).
- "My" reactions = rows with `chosenOrder` set, sorted by it (`getUserReactions`, `global/helpers/reactions.ts`). Like Desktop, no separate "mine" store.
- A normal reaction is 0 or 1 per user per kind. Tapping a chosen one removes it. Only the paid kind can go above 1 for one user.
- Server shape (TL): `messageReactions{ results:[reactionCount{chosen_order, reaction, count}], recent_reactions, top_reactors }`. The server stores **who** reacted with what: `messages.getMessageReactionsList` pages through reactors per kind (`api/gramjs/methods/reactions.ts:241-252`).

## 2. Normal reaction tap

`toggleReaction` (`global/actions/api/reactions.ts:200-273`):
1. Build the new full set: remove the kind if already chosen, else append it.
2. Trim to the user limit with `regularReactions.slice(-limit)` (`:242`). This drops the **oldest** chosen one. Desktop drops the most recent previous one (see the Desktop note §1). The two clients differ here.
3. Draw at once: `addMessageReaction` → `updateReactionCount` takes −1 from every row I had chosen, then +1 for every row in the new set (`global/reducers/reactions.ts:45-53`, `global/helpers/reactions.ts` `updateReactionCount`).
4. `await callApi('sendReaction', { reactions: full set })` (`:258`) → `GramJs.messages.SendReaction` (`api/gramjs/methods/reactions.ts` `sendReaction`). An empty list means "remove all mine".
5. On error: `addMessageReaction(global, message, userReactions)` (`:270`) puts back the set from **before this tap**.

What this means:
- **No coalescing.** N taps send N requests, all of them, none cancelled. Each one carries the full set, so the last one the server processes wins.
- **No in-flight guard.** Incoming `updateMessageReactions` replaces local state even while my request is pending (§4).
- **Rollback race.** Tap A, then quickly B. If A's request fails after B was drawn, the rollback restores the state from before A and wipes B from the screen, though B's request (full set `{A,B}` or `{B}`) may still succeed. The next 20 s poll fixes it in groups and channels. In 1:1 chats only a pushed update fixes it.

## 3. Paid reaction: the "+N" batch

| Step | Code |
|---|---|
| Tap → `addLocalPaidReaction({count})` adds to `localAmount` on the paid row (created with `count: 0` if missing) and marks it chosen (`chosenOrder: -1`). Nothing is sent yet. | `global/actions/api/reactions.ts:275-311`, `addPaidReaction` in `global/helpers/reactions.ts` |
| The button shows `count + localAmount` and a "+N" badge. | `components/middle/message/reactions/ReactionButton.tsx:202, 220` |
| A toast "N Stars sent" with **Undo** opens, `duration: PAID_SEND_DELAY` = **5000 ms**, `cacheBreaker: paidLocalCount`. | `components/middle/message/reactions/Reactions.tsx:41, 149-180` |
| Each new tap changes `localAmount`, so `cacheBreaker` changes and the toast's timer **restarts** (a debounce per message). | `components/ui/Notification.tsx:143-152` |
| Timeout → `closeAndDismiss(true)` → `dismissAction` = `sendPaidReaction`. | `Notification.tsx:93-101, 144` |
| `sendPaidReaction` reads `localAmount`, **clears it first** (`resetLocalPaidReactions`), then sends `messages.sendPaidReaction{count, random_id: generateRandomTimestampedBigInt(), private}`. | `global/actions/api/reactions.ts:313-344`, `api/gramjs/methods/reactions.ts:158-177` |
| Undo → `resetLocalPaidReactions`: drop `localAmount`, restore the old `chosenOrder`, remove the row if its server count is 0. The send never happens. | `global/actions/ui/reactions.ts:100-140` |
| `BALANCE_TOO_LOW` → opens the top-up modal. After paying, it resends with `forcedAmount`. Any other error: the taps are gone (`localAmount` was already cleared) and nothing is retried. | `reactions.ts:339-343`, `global/actions/ui/stars.ts:47-53` |

Edges:
- **Leaving the message cancels the taps.** On unmount (chat switch, or the message leaving the rendered list), `Reactions` calls `resetLocalPaidReactions` (`Reactions.tsx:196-201`). That dismisses the toast without its `dismissAction`, so pending Stars are **dropped, not sent**. Desktop does the opposite: it flushes pending paid sends and even holds off quitting for them.
- **Not persisted.** `localAmount` is stripped before the global state is cached (`global/cache.ts:868, 917-933`). A reload loses unsent taps.
- **Server updates keep local taps on top.** In `updateMessageReactions`, a pending `localAmount` is re-added onto the fresh server rows (`global/actions/apiUpdaters/messages.ts:1398-1403`).
- **`random_id` is new per send** and there's no retry, so it only guards against MTProto-level resends of the same request.

## 4. Incoming state

- Push: `updateMessageReactions` → if the result is deep-equal, skip it; otherwise **replace** `message.reactions` (plus re-add the local paid amount) (`global/actions/apiUpdaters/messages.ts:1139, 1390-1405`).
- Poll: every **20 s**, for groups and channels only, the visible messages that have reactions → `messages.getMessagesReactions`, in chunks (`components/middle/MessageList.tsx:195, 594-607`; `api/gramjs/methods/reactions.ts:228-239`). The server replies through the same `updateMessageReactions`.
- No version or sequence check: the last update applied wins.

## 5. Desktop vs Web vs Zalo PC

| | Telegram Desktop 7.4.4 | Telegram Web 12.0.47 | Zalo PC |
|---|---|---|---|
| Same icon tapped again | Removes it | Removes it | +1 more |
| Normal tap sends | Full set | Full set | One "+1" item |
| Burst of taps | Cancel the older request, one in flight per message | All requests sent | Batched per chat per 300 ms, max 10 (11th dropped) |
| Updates while sending | Dropped | Applied | Applied (added up) |
| Failure | No rollback | Rollback to before the tap | No rollback |
| Over the user limit | Replaces the last chosen | Drops the oldest | No limit on kinds |
| "+N" type | Paid: 5.5 s debounce, one request app-wide, flush on quit | Paid: 5 s toast debounce, dropped on unmount/reload | All reactions: +1 events |
| Duplicate guard on +N | `random_id` (retry on `RANDOM_ID_EXPIRED`) | `random_id`, no retry | Per-item `clientId`, dedupe filter on receive |
| Who holds the count | Server | Server | Each device adds events |
| Repair | Poll 20 s (groups/channels) + reply state | Poll 20 s (groups/channels) | None |

## 6. Takeaways for our design

- Telegram's answer to "why not send the total?" is to **let the server hold the count**. A normal tap sends the user's whole state, which can be safely resent, and the "+N" kind sends a summed delta with an idempotency key after a debounce. Zalo instead sends +1 events and lets each device add. Telegram never drifts for long because the 20 s poll overwrites local state; Zalo has no repair path.
- If we ever batch taps into one "+N", both Telegram clients show the parts that matter: a **per-message debounce that restarts on each tap**, an **idempotency key** per send, and **clearing the local amount only on success** (the web clears it before sending, which loses taps on error; Desktop moves scheduled → sending and unlocks on failure).
- The web's rollback-on-failure has a race when taps overlap. If we roll back, tie it to the request (Desktop-style single in-flight per message) rather than to a captured "before" snapshot.
- Background only: we copy Zalo (see `reaction-no-outbox` decision, 19 Nov).
