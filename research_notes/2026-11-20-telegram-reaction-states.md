# Telegram Desktop 7.4.4: every state of one reaction, sender → receiver

Date: 2026-11-20. Source: `tdesktop-v7.4.4/Telegram/SourceFiles`. Builds on
`2026-11-19-telegram-desktop/reactions.md` (data + races) and
`2026-11-19-telegram-reaction-animation.md` (animation timings).
Purpose: a state list to draw as a 3-lane sequence (Sender client | Server | Receiver client).

"Sender" = the person who taps the reaction. "Receiver" = the author of the message being reacted to.
Only the receiver gets an *unread* reaction. Reacting on someone else's message never makes it unread for you.

## Lane A: Sender client

| # | State | What is true | Trigger to leave | Code |
|---|---|---|---|---|
| A0 | IDLE | message on screen, no reaction of mine | hover 300 ms → button, or right click → strip, or double-click (quick) | `history_view_reactions_button.cpp` |
| A1 | PICKING | picker/strip open | click an emoji | `history_inner_widget.cpp:584` |
| A2 | APPLIED LOCALLY (optimistic) | `_list` count +1, `my=true`, self added to `_recent`; evicts my last one if at limit (1, or 3 Premium) | immediate, same call | `MessageReactions::add` `data_message_reactions.cpp:1926-1991` |
| A3 | ANIMATING | 300 ms fly → center Lottie + "around" burst (~1-2 s). Remove = no animation | runs in parallel with A4 | `history_inner_widget.cpp:592` `animateReaction` |
| A4 | REQUEST QUEUED | `_sentRequests[msg]` set → `sending(item)` = true. Request in MTProto `toSend` map | socket writes it | `Reactions::send` `:1481-1510` |
| A5 | IN FLIGHT | request in `haveSent`. **All incoming reaction updates for this message are dropped** | reply / error / another tap / reconnect | `MessageReactions::change` guard `:2166-2170` |
| A5a | ↳ TAP AGAIN | old request cancelled (unsent: removed from queue; sent: reply ignored, server may still apply it). New request with the full new set → back to A4 | — | `mtproto/session.cpp:353-362` |
| A5b | ↳ OFFLINE / RECONNECT | `resendAll()` moves `haveSent` → `toSend`; stays "in flight" forever while offline. Nothing on disk: quit = lost | reconnect | `mtproto/session_private.cpp:2349-2366` |
| A6 | CONFIRMED | reply = `Updates` with server's full reactions → `_sentRequests.remove`, then `applyUpdates` **replaces** local state | — | `.done` in `Reactions::send` |
| A6' | FAILED | `_sentRequests.remove` only. **No rollback**: screen keeps the optimistic state | next push update, or poll (20 s, groups/channels only) | `.fail` `:1504-1506` |
| A7 | SETTLED | local = server. Later changes come by push `updateMessageReactions` or poll | — | `api_updates.cpp:1835-1856` |

The sender never learns that the receiver *saw* the reaction. There is no "seen" for reactions.

## Lane B: Server (closed source; from the API contract only)

| # | State | Evidence |
|---|---|---|
| B1 | receives `messages.sendReaction(peer, msg_id, [full set], add_to_recent?)` | TL in binary `messages_sendReaction` |
| B2 | replaces the sender's set on that message (last processed request wins; no seq number) | full-set request shape |
| B3 | replies to the sender with `Updates` containing `updateMessageReactions` (full state) | `.done` → `applyUpdates` |
| B4 | if author ≠ sender: marks it unread for the author (`recent_reactions[].unread`), bumps dialog `unread_reactions_count`, pushes `updateMessageReactions` to author's online sessions | `RecentReaction.unread`, `history.cpp:3535` |
| B5 | if `add_to_recent`: pushes `updateRecentReactions` to the sender's sessions | `api_updates.cpp:2874` |
| B6 | on `readMessageContents` from the author: clears unread | `apiwrap.cpp:1473-1520` |

## Lane C: Receiver client (message author)

| # | State | What is true | Trigger to leave | Code |
|---|---|---|---|---|
| C0 | NOT LOADED / OFFLINE | message not in memory (Telegram keeps no history on disk) | on open: dialog has `unread_reactions_count` → `getUnreadReactions` loads ids; message load → `setReactions` sets the flag | `history.cpp:3535`, `api_unread_things.cpp:168-182`, `history_item.cpp:5557-5563` |
| C1 | UPDATE RECEIVED | `updateMessageReactions` → `updateReactions` → `change()` replaces state. (If the receiver has its *own* request in flight on this message, the update is **dropped**; it arrives later inside their own reply) | — | `history_item.cpp:5566-5583` |
| C2 | UNREAD | `HasUnreadReaction` flag set; message id added to history/topic `unreadReactions()` → chat list badge + jump-to-reaction button in the chat. Bubble shows the pill **with no animation yet** | — | `addToUnreadThings` `:3180-3205` |
| C3 | NOTIFIED (optional) | desktop notification "X reacted 👍 to your message", if settings allow (all / contacts / none). Only for reactors new since the last update; **at most 1 per message per hour per session** | — | `CheckReactionNotificationSchedule` `history_item_helpers.cpp:1314`, `notifications_manager.cpp:300-335` (`kReactionNotificationEach` = 1 h) |
| C4 | SEEN | chat open + window active + the **pill's y** is in the visible area | paint pass | `history_inner_widget.cpp:1534-1547, 1570` |
| C5 | PLAY ANIMATION | `markContentsRead(fromThisClient=true)` → `requestUnreadReactionsAnimation` → each unread reaction plays the same fly/burst as the sender's | — | `history_item.cpp:1995-2000`, `history_view_element.cpp:3579` |
| C6 | READ | flag cleared, removed from unread sets, badge updated; sends `messages.readMessageContents([ids])` (or `channels.` variant) | — | `markReactionsRead` `history_item.cpp:1969-1983`, `apiwrap.cpp:1473-1520` |

Other ways out of UNREAD: "Mark all reactions read" menu → `messages.readReactions` (`menu_send.cpp:1024-1040`), no animation.
If the reaction is removed before it is seen: next update has no unread → `markReactionsRead` (`history_item.cpp:5576-5577`), badge drops, nothing plays.

## Drawing guide (one line per arrow)

```
Sender                         Server                          Receiver (author)
A0 IDLE
A1 PICKING
A2 APPLIED LOCALLY ──┐
A3 ANIMATING (∥)     │
A4 QUEUED            │
A5 IN FLIGHT ──sendReaction([full set])──▶ B1,B2
                                     B4 ──updateMessageReactions──▶ C1 UPDATE RECEIVED
A6 CONFIRMED ◀──Updates(full state)── B3                            C2 UNREAD (+badge)
   (or A6' FAILED, no rollback)                                     C3 NOTIFIED (opt, ≤1/h/msg)
A7 SETTLED                                                          C4 SEEN (pill visible)
                                                                    C5 PLAY ANIMATION
                                     B6 ◀──readMessageContents───── C6 READ
   (sender gets nothing back)
```

Not checked: whether the server pushes the "read" to the author's other devices (`updateReadMessagesContents`) — the client handles that update but I did not trace it for reactions.

## Compared with Zalo (reliability / time / concurrency)

- Reliability: Telegram has no outbox for reactions either. In-flight requests survive reconnects, but not an app quit. Same "best effort, in memory" choice as ours ([reaction-no-outbox]).
- Time: no throttle; cancel and resend with the full set. Zalo throttles per message.
- Concurrency: Telegram drops incoming updates while its own request is in flight. Our design should queue them instead.
