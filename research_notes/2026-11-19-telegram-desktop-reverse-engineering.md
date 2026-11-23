# Telegram Desktop 7.4.4: send, storage, reactions, ordering (reverse engineering)

Date: 2026-11-19. Target: installed `/Applications/Telegram.app`, bundle `com.tdesktop.Telegram`, version 7.4.4 (Qt/C++ Telegram Desktop, not the Swift "Telegram for macOS" looked at on 29 Oct).

## Short answer

Telegram Desktop is a thin client: **it keeps no message history on disk at all**. Messages, read state, reactions and even unsent outgoing messages live only in memory and are refetched from the server each launch. The server owns ordering (per-chat increasing message ids); the client draws the bubble immediately with a temporary local id and swaps in the server id when the reply carries back its `random_id`. Reactions are optimistic, send your **full** reaction list each time, and keep at most one request in flight per message (a newer tap cancels the older one) — no throttle except for paid reactions.

This is the opposite end from Zalo PC (local DB + outbox + recovery) and close to our 18 Nov "server as broker" idea only in that the server is the source of truth — Telegram has no local outbox to survive a crash.

## Method and evidence

- Binary: `strings` on the 549 MB Mach-O (stripped, but C++ RTTI/lambda type names survive) — symbol hits per finding are in each detail file's "binary evidence" section. UTF-16 literals (error codes, some file names) are not visible to `strings`; checked separately where it mattered.
- Source: official `telegramdesktop/tdesktop` tag `v7.4.4` (commit `bf4f714`), cloned to `~/Desktop/Onboarding_Project/tdesktop-v7.4.4`. Its `Tgw::` additions also appear in the binary (739 string hits), so source and binary match.
- REA: `rea analyze` timed out (120 s) waiting for Hopper's initial analysis of the 549 MB binary; cleanup reported incomplete (`hopper-document`, `/private/tmp/rea-k50aQw`). Not retried. No REA decompilation backs these notes.
- Runtime: the app has never been launched here (no `tdata`), so nothing on disk or at runtime was observed.

Spot-checked by hand: `Reactions::send` (`data/data_message_reactions.cpp:1481`), `StartClientMsgId` (`data/data_msg_id.h:84`), "ignore real date" (`api/api_updates.cpp:1622`), no SQLite (0 hits in binary, `otool -L`, and source).

## Findings by area

### Send — [detail](2026-11-19-telegram-desktop/send-flow.md)
1. Ids: local id from an in-memory counter starting at `1 - 2^58`, reset each launch; a random 64-bit `random_id` per send; server id arrives via `updateMessageID` → `setRealId`, which re-keys the same bubble.
2. Order inside `ApiWrap::sendMessage`: make ids → draw bubble → queue request → clear input and save empty draft. **No disk write of the message.**
3. Per-chat chaining with `invokeAfterMsg`: the server processes sends in order, many in flight; replies to a still-sending message wait for its real id.
4. Network errors: MTProto resends silently forever (no timeout; offline = stays "sending"). Only a final server error marks failed. Failed shows the same clock icon as sending; text is usually turned back into a draft. **No resend button.**
5. Crash/quit: pending messages are lost unless the server already got them. Quit is blocked only during uploads.

### Local storage — [detail](2026-11-19-telegram-desktop/local-storage.md)
1. On disk: auth keys, settings, drafts, sticker/emoji lists, config, encrypted media caches. **Not on disk: history, read state, reactions, outbox.**
2. Small files: `TDF$` header + AES-256-IGE payload + MD5; safe writes via temp-file-then-rename (`QSaveFile`). Without a passcode the local key is wrapped with an empty passcode, so copying `tdata` is enough to read it.
3. Corrupt file = treated as missing, no repair (bad `key_data`/`map` logs the account out).
4. Media cache: append-only encrypted binlog, 1 GiB / 31 days default, LRU + age eviction, corrupt tail truncated, bad blob re-downloaded.

### Reactions — [detail](2026-11-19-telegram-desktop/reactions.md)
1. Optimistic local update, then `messages.sendReaction` with the full ordered list of my reactions (empty = remove all).
2. One request in flight per message; a new tap cancels the old one. No debounce, no sequence number — last processed full list wins, relying on MTProto ordering within a session.
3. Server reactions updates for a message with a request in flight are **dropped**; my request's reply replaces local state wholesale. No rollback on failure; a 20 s poll (not in private chats) corrects it.
4. Limits from app config: 1 reaction/user (3 premium), 11 distinct per message. At the cap, adding a new one removes one of mine (the last in list order), not the oldest.
5. Paid reactions are the only throttled path: 5.5 s collect window, one request with `random_id` for idempotency.

### Ordering, sync, receipts — [detail](2026-11-19-telegram-desktop/ordering-sync.md)
1. Server assigns order. The open chat view appends in arrival order; a pending message stays where it was drawn after getting its server id and only moves to its true position when that history range is reloaded.
2. Display time of my own message = local clock corrected by server time offset at send; the server date is not applied to the bubble. Incoming = server date.
3. Gaps: pts/qts/seq; out-of-order updates wait 1 s, then `getDifference` / `getChannelDifference`. Id updates are applied first so pending messages are matched before they reappear as "new".
4. Two devices of one user: nothing reconciled; the other device's message is appended; order can differ until reload.
5. Receipts: one check = server has it; two checks = peer's `read_outbox_max_id` passed it (monotonic). **No "delivered to device" state.** Exact read time fetched only on demand.

## Compared with Zalo PC (reliability / time / concurrency)

| Axis | Telegram Desktop 7.4.4 | Zalo PC (our notes) |
|---|---|---|
| Local history | None; server refetch | Local DB, recovery on broken DB |
| Unsent message survives crash | No | Yes (outbox in DB) |
| Retry | Silent MTProto resend; no user retry button | Retry flow with visible failed state |
| Id before draw | Yes, in-memory local id + `random_id` | Yes, `newId` (Zalo clock) → draw → send |
| Order authority | Server msg id; view appends until reload | Client/Zalo clock with server reconciliation (see client-side-ordering notes) |
| Display time | Corrected local clock for own messages | Zalo clock |
| Reaction send | Full list, cancel previous in-flight, no throttle | Throttled per message |
| Receipts | Sent / read only | Sent / delivered / seen |

Takeaways for our design:
- Telegram's "send full reaction list + one in-flight per message" is a simple alternative to throttling that still converges; worth comparing with Zalo's throttle in the multi-react design. Its weaknesses (dropped updates while in flight, no rollback) are not worth copying.
- Telegram shows that "server as broker" with zero local history is viable for a desktop client, but only because MTProto gives it ordered, resumable delivery (`invokeAfterMsg`, getDifference). We'd need equivalents if we go that way.
- Telegram's lack of an outbox is a deliberate trade-off we should not copy if "never lose a typed message" is a requirement (Zalo keeps it).

## Open / not covered
- No runtime observation (needs one launch + login). No REA decompilation (Hopper timeout).
- Scheduled, quick-reply and secret-chat sends were not traced.
