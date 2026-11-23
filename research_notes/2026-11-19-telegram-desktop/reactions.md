# Telegram Desktop v7.4.4: message reactions, end to end

Source: `tdesktop-v7.4.4/Telegram/SourceFiles` (paths below are relative to it).
Binary evidence: `strings.txt` from `/Applications/Telegram.app` (same folder as this file).
Date: 2026-11-19. Read-only investigation.

## Summary

When you tap a reaction, Telegram Desktop changes the message on screen right away. It then sends
`messages.sendReaction` with **your whole current set of reactions** for that message, not a
single add or remove. There is no timer, debounce or throttle. Instead each message has **at most
one reaction request in flight**: a new tap cancels the previous request for that message and sends
a fresh one with the latest full set, so the newest tap always wins. While a request for a message
is in flight, **every server update for that message's reactions is ignored**. The client waits for
the reply to its own request, which contains the server's full current state, and replaces its local
state with it. If the request fails, nothing is rolled back.

Paid (Stars) reactions are the exception. They are a delta (`count` to add). The client **collects
taps for 5.5 s per message** before sending one combined request, uses a `random_id` so a retry is
not counted twice, and allows only one paid request in flight across the whole app.

## 1. Data model

| Thing | Where | Notes |
|---|---|---|
| `Data::ReactionId` | `data/data_message_reaction_id.h:26-64` | `std::variant<QString emoji, DocumentId customEmoji>`. Paid reaction = emoji string `"*"` (`PaidTag()`, `:29-34`). |
| `Data::MessageReaction` | `data/data_message_reaction_id.h:69-73` | `{ id, count, my }`. One row per reaction kind on a message. `my` means "I am one of the people who chose this". |
| `Data::RecentReaction` | `data/data_message_reactions.h:374-383` | `{ peer, unread, big, my }`. Who reacted (the "recent reactors" shown as userpics). `unread` drives the unread-reactions badge. |
| `Data::MessageReactionsTopPaid` | `data/data_message_reactions.h:385-394` | Paid leaderboard row `{ peer, count, top, my }`. |
| `Data::MessageReactions` | `data/data_message_reactions.h:396-457` | Per-message object owned by `HistoryItem::_reactions`. Holds `_list` (vector of MessageReaction), `_recent` (map ReactionId → recent reactors), `_paid` (top list + local scheduled/sending counters). |
| `Data::Reactions` | `data/data_message_reactions.h:83-372` | Per-session manager. Owns `_sentRequests: flat_map<FullMsgId, mtpRequestId>` (`:354`), which allows **one in-flight request per message**. Also owns the paid queues `_sendPaidItems` / `_sendingPaid` (`:362-363`) and polling. |

**"Chosen" / my reactions** are not stored separately. They are worked out from `_list` each time it is
needed (`chosen()`, `data/data_message_reactions.cpp:2485-2490`): every row with `my == true`, **in
`_list` order**. That order is the order you chose them in. Locally, `add()` moves the new choice to
the end of `_list` (`:1979-1984`). From the server, `change()` sorts my rows by `chosen_order`
(`:2201-2220`).

**Limits** (`data/data_message_reactions.cpp:113-119`): `SentReactionsLimit` =
`reactions_user_max_premium` (default 3) for Premium users, otherwise `reactions_user_max_default`
(default 1). Both values come from the server's app config. There is also a separate per-chat cap on
the number of *distinct* reaction kinds, `reactions_uniq_max` (default 11), or the channel/chat's own
`allowedReactions().maxCount` (`data/data_peer_values.cpp:90-92, 653-664`). It is used by
`LookupPossibleReactions` (`data_message_reactions.cpp:204-245`): once the cap is reached, the picker
offers only kinds already on the message. Custom-emoji reactions need Premium unless that kind is
already on the message (`window/section_widget.cpp:645-669`).

**What happens at the limit** (`MessageReactions::add`, `data/data_message_reactions.cpp:1940-1966`):
the loop keeps the first `limit-1` of my reactions, in `_list` order, and removes the rest. With
limit 1 the new reaction replaces the old one. With limit 3 and my set `[A,B,C]`, adding `D` gives
`[A,B,D]`: it replaces the **most recently chosen** one, not the oldest. The client makes this choice
locally and then sends the resulting set.

## 2. The toggle action (optimistic, full-set, cancel-and-resend)

Entry points that call `HistoryItem::toggleReaction`:
- picker/selector: `history/history_inner_widget.cpp:584`, `history/view/history_view_list_widget.cpp:4645` (source `Selector` → `add_to_recent` flag)
- quick/double-click favorite: `history/history_inner_widget.cpp:2814`, `history_view_list_widget.cpp:4387` (`Quick`)
- tapping an existing reaction chip on the bubble: `history/view/history_view_element.cpp:3038` (`Existing`)
- context menu: `history/view/history_view_context_menu.cpp:2679`

The steps for one tap:
1. `HistoryItem::toggleReaction` (`history/history_item.cpp:3874-3901`). If the reaction is already in
   `chosen()`, it calls `remove()`. Otherwise it checks `canReact()` and calls `add()`. The
   `MessageReactions` object is created on first use.
2. `MessageReactions::add` / `remove` (`data_message_reactions.cpp:1926-1991`, `1993-2034`) **change
   local state right away**: count ±1, `my` flag, a self entry added to or removed from `_recent`, and
   any evicted reactions removed. Then they call `owner.reactions().send(_item, addToRecent)` and
   `notifyItemDataChange` (repaint). This is an **optimistic update before the server replies**.
3. `Reactions::send` (`data_message_reactions.cpp:1481-1510`):
   ```cpp
   auto i = _sentRequests.find(id);
   if (i != end(_sentRequests)) {
       api.request(i->second).cancel();      // drop the previous in-flight request for this msg
   } else {
       i = _sentRequests.emplace(id).first;
   }
   const auto chosen = item->chosenReactions();   // FULL current set
   ... MTPmessages_SendReaction(flags, peer, msg_id,
           MTP_vector<MTPReaction>(chosen minus paid))
   .done([=](const MTPUpdates &result) {
       _sentRequests.remove(id);
       _owner->session().api().applyUpdates(result);   // server's authoritative state
   }).fail([=](const MTP::Error &error) {
       _sentRequests.remove(id);                       // no rollback
   }).send();
   ```
   - **Full list, not a delta.** The request carries the whole `chosen` vector, in order. An empty
     vector (no `f_reaction` flag) means "remove all my reactions".
   - **No debounce, throttle or timer.** I searched `history/view/reactions/*.cpp`. The only timers
     there are for hover, expand and hide of the reaction button (`history_view_reactions_button.cpp:72-237, 331`).
   - **Coalescing happens through cancellation.** `cancel()` goes to `mtproto/session.cpp:353-362`.
     If the old request has not left the send queue yet, it is removed from `toSendMap` and never
     sent. If it was already sent, it is only removed from `haveSentMap`, so its reply will be
     ignored. No `rpc_drop_answer` is sent, so **the server may still apply it**. This is safe only
     because every request carries the full set: the later request overwrites the earlier one.
   - **No request id, sequence or version number** is attached to `sendReaction`. "Last write wins"
     means the last request the server processes. Telegram relies on MTProto handling requests from
     one session in `msg_id` order. The client does not use `invokeAfterMsg` for this
     (`Reactions::send` is a plain `api.request`).

## 3. Merging server updates

Server updates arrive through:
- `updateMessageReactions` → `api/api_updates.cpp:1835-1856`. If the message is loaded:
  `item->updateReactions(&d.vreactions())`. If it is not loaded and the update has unread reactions:
  `history->unreadReactions().checkAdd(msgId)` plus `requestDialogEntry`.
- the reply to `sendReaction` (`applyUpdates(result)`), which takes the same path.
- message edits/loads (`setReactions` / `updateReactions` in `history/history_item.cpp:5558-5627`).
- **polling**: `Reactions::poll` (`data_message_reactions.cpp:1512-1535`) is called for every visible
  message while painting (`history/history_inner_widget.cpp:1584`,
  `history_view_list_widget.cpp:3620`). Every `kPollEach = 20 s` (`:49`) it batches messages per
  peer into `messages.getMessagesReactions` (`pollCollected`, `:1696-1729`). Private chats are not
  polled (`:1517`).

`HistoryItem::changeReactions` (`history_item.cpp:5585-5627`) then calls
`MessageReactions::change` (`data_message_reactions.cpp:2161-2310`):
- **The guard that handles races** (`:2166-2170`, the same guard is in `checkIfChanged` `:2105-2109`):
  ```cpp
  if (owner.reactions().sending(_item)) {
      // We'll apply non-stale data from the request response.
      return false;
  }
  ```
  `sending()` is true while a `sendReaction` or a paid request for that message is in flight
  (`:1731-1734`). Any reaction state arriving in that window is **thrown away, not queued**.
- When nothing is in flight, the server state **replaces** local state. Counts and `my` are taken
  from `results[].count` / `chosen_order`, rows missing from the server are removed, my rows are
  sorted by `chosen_order`, `_recent` is rebuilt from `recent_reactions`, and the paid top list is
  rebuilt from `top_reactors`.
- **`min` updates** (the server sends a reduced version without the per-user `my` info): `my` is kept
  from local state (`:2185`, `IsMyRecent`/`IsMyTop` at `:121-157`). If the message has unread
  reactions, a `min` update cannot be applied safely. `checkIfChanged` then only marks the message
  "unknown" (`updateReactionsUnknown` sets `_reactionsLastRefreshed = 1`), which forces the next poll
  (`history_item.cpp:5619-5625`).

**Unread reactions** (someone reacted to my message):
- `RecentReaction.unread` → `HistoryItem` flag `HasUnreadReaction` → per-thread unread set
  (`history_item.cpp:5566-5583`, `3180-3205`). The list of unread ids is loaded with
  `messages.getUnreadReactions` (`api/api_unread_things.cpp:168-182`).
- Read when the message is viewed: `markContentsRead` → `messages.readMessageContents` /
  `channels.readMessageContents` (`apiwrap.cpp:1473-1520`, local clear in `history_item.cpp:1969-2000`).
  "Mark all reactions read" → `messages.readReactions` (`menu/menu_send.cpp:1024-1040`).

**Recent reactions** (the picker's recent list, not per message): the `add_to_recent` flag on
`sendReaction` → server pushes `updateRecentReactions` → `refreshRecentDelayed()` (10 s,
`api_updates.cpp:2874-2875`, `data_message_reactions.cpp:430-440`) → `messages.getRecentReactions(limit 40)`.

## 4. Conflicts and races: what actually happens

| Scenario | Behaviour |
|---|---|
| I tap A, then quickly tap B on the same message | Local state changes twice at once. The request for {A} is cancelled (dropped if not yet sent, its reply ignored if already sent), and a request for {B} (or {A,B} with Premium) is sent. One reply is applied in the end. |
| Someone else reacts while my request is in flight | Their `updateMessageReactions` is **dropped** (`change` returns false). Their reaction appears when my `sendReaction` reply arrives, because that reply contains the server's full state, which already includes theirs. |
| My request fails | `_sentRequests.remove(id)` only. **The optimistic state is not rolled back** (`:1504-1506`). It is fixed by the next server update or poll (groups/channels only, 20 s). Private chats wait for the next pushed update. |
| An update arrived (and was dropped) while in flight, then my request fails | That update is lost. Also, `changeReactions` sets `_reactionsLastRefreshed = now` *before* the guard (`history_item.cpp:5586-5588`), so the dropped update also pushes back the next poll. |
| A cancelled (already sent) older request is processed after the newer one | Not guarded on the client. No sequence number. It relies on MTProto processing requests in order within a session. |

## 5. Paid (Stars) reactions: accumulate, then send a delta

- Tap → `Payments::TryAddingPaidReaction` (`payments/payments_reaction_process.cpp:47-113`) → balance
  check → `HistoryItem::addPaidReaction(count, shownPeer)` (`history_item.cpp:3837-3850`) →
  `MessageReactions::scheduleSendPaid` (`data_message_reactions.cpp:2347-2365`). This adds to
  `_paid->scheduled`, **locks** those Stars locally, and calls `Reactions::schedulePaid(item)`.
- `schedulePaid` sets `_sendPaidItems[item] = now + kPaidAccumulatePeriod` (**5.5 s**, `:56`,
  `:1637-1642`). Each new tap pushes that time back (debounce per message). The toast shows a
  countdown and an Undo button (`history_view_paid_reaction_toast.cpp:194-214`). Undo calls
  `undoScheduledPaid` → `cancelScheduledPaid`, which unlocks the Stars (`:1644-1647`, `:2371-2387`).
- `sendPaid()` (`:1765-1801`) runs only when `_sendingPaid` is empty. It sends **one paid request at a
  time for the whole app** and returns after starting one. `startPaidSending` moves `scheduled` →
  `sending` (`:2389-2408`), so taps made during the send are collected again under `scheduled`.
- `sendPaidRequest` (`:1845-1888`): `messages.sendPaidReaction(peer, msg, count, random_id =
  mtproto_msg_id(), privacy)`. This is a **delta** with an idempotency key. On `RANDOM_ID_EXPIRED` it
  retries with a new random_id. Count 0 means only a privacy change, sent as
  `messages.togglePaidReactionPrivacy` (`:1813-1843`).
- `finishPaidSending` (`:2410-2444`): on success the locked Stars are withdrawn, on failure they are
  unlocked. Then the next queued item is sent.
- The local paid count is shown on top of the server count (`reactionsWithLocal`,
  `history_item.cpp:3933-3960`). On quit, pending paid sends are flushed and quitting waits for them
  (`isQuitPrevent`, `:1620-1635`).

## 6. Compared with Zalo PC and our design

- **Per-message throttling or coalescing.** Telegram has none for normal reactions. Coalescing comes
  from "one in-flight request per message (`_sentRequests` keyed by `FullMsgId`), cancel and replace,
  full set". Zalo's per-message throttle sends fewer requests during a burst. Telegram may send N
  requests for N taps, but at most one is live, and the server gets the final set. For paid
  reactions Telegram does use a per-message debounce (5.5 s, reset on each tap). That is the closest
  match to Zalo's throttle, and it uses a delta plus `random_id` because the reaction costs money and
  cannot simply be overwritten.
- **Request id or ordering.** There is no client sequence number for `sendReaction`. Ordering relies
  on transport order within a session. Correctness comes from **full-set (idempotent)** requests, so
  replaying or reordering an older request only matters if it is processed after a newer one. Paid
  requests use `random_id` for deduplication, not for ordering.
- **How "last write" is decided.** On the server: the last `sendReaction` processed replaces my whole
  set. On the client: while my request is in flight, local state always wins (all incoming updates are
  dropped). Once the reply arrives, server state replaces local state completely. No merge, no
  three-way diff.
- **Weak spots to avoid copying:** no rollback on failure; incoming updates are dropped rather than
  queued while in flight; and with limit > 1 the client chooses locally which reaction to evict (the
  most recent previous one, not the oldest).

## Binary evidence (`strings.txt`, 2,067,472 lines; most names appear twice, once per architecture slice)

Found:
- `MTPDupdateMessageReactions` / `"_type == mtpc_updateMessageReactions"` / `{ updateMessageReactions` (lines 1225595, 1454921, 1455903, …): yes
- `{ messages_sendReaction` (1458129, 2044951) and its field `add_to_recent:` (1458130): yes
- `messages_sendPaidReaction`, `messages_togglePaidReactionPrivacy`, `messages_getMessagesReactions`, `messages_getRecentReactions`, `messages_readReactions`, `messages_getUnreadReactions`, `messages_readMessageContents`: 2 each
- `updateRecentReactions`: 4. `chosen_order:` (1456962): yes. `messagePeerReaction`, `MTPDmessageReactor`, `MTPDmessageReactions`, `reactionPaid`, `reactionCustomEmoji`, `reactionEmoji`, `paidReactionPrivacy*`: yes
- `ZN4Data9Reactions4sendEN3gsl8not_nullIP11HistoryItemEEbE3$_1` / `$_2` (1326544-1326547): the fail and done lambdas of `Data::Reactions::send(not_null<HistoryItem*>, bool)`. This confirms the function exists in the shipped binary with the same signature.
- `Data::Reactions::pollCollected` (1326568), `sendPaidRequest`, `sendPaidPrivacyRequest`, `requestRecent`, `refreshRecentDelayed`, `setFavorite`: present as lambda type names
- `Payments::TryAddingPaidReaction` (8), `HistoryReactionSource` (38, inside mangled lambda names), `Data::MessageReactionsTopPaid` (in mangled names)
- Log strings `Reactions prevents quit, sending paid...` (1461612) and `Reactions doesn't prevent quit any more.`: yes
- App config keys `reactions_user_max_premium`, `reactions_user_max_default`, `reactions_uniq_max` (1461627-1461652): yes

Not found (expected for a stripped release build: functions without lambdas leave no symbol, and
`u"..."_q` literals are stored as UTF-16, which `strings` does not extract by default):
- `toggleReaction`, `chosenReactions`, `SentReactionsLimit`, `updateReactions`, `changeReactions`, `scheduleSendPaid`, `startPaidSending`, `finishPaidSending`, `ShowReactPremiumError`, `toggleFavoriteReaction`, `sendingScheduledPaidAt`: 0
- `Data::MessageReactions` as a class symbol (`4Data16MessageReactions`): 0. Only `MessageReactionsTopPaid` appears.
- `RANDOM_ID_EXPIRED`: 0 (UTF-16 literal)
- The dotted TL names (`messages.sendReaction`): 0. The binary uses the `messages_sendReaction` form.
