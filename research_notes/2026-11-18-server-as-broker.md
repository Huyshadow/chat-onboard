# Our server as a broker, like Zalo: decisions and open questions (18 Nov 2026)

Notion (v2 hub, section 1): https://app.notion.com/p/41cc53c1d44c816aa75dc07a4faab6c4

**Short version.** On 18 Nov 2026 we decided our server should work like Zalo's: a **broker** that keeps a message only until every target device has pulled it, not a permanent history store. Full history lives on the devices. The body is stored once, each device queue holds only ids, and the body is deleted after the last device acks. Open: which device refills history (we have no phone app), the queue limits, and per-conversation `seq` vs server-time order.

Today's `main` is **not** a broker yet: `backend/migrations/001_init.sql` keeps every message forever in `messages (conv_id, seq, body …)`, and devices catch up with `SYNC fromSeq=cursor`.

## 1. What Zalo's server does (inferred from the client)

- ~2.1B messages/day, ~80M users. Keeps text and media links only until each device downloads them; creates msg id and server time.
- One limited queue per device and stream (`510_0` 1-1, `511_0` group, `603_0` control …). Counter `actionId` per queue, not per conversation. Overflow → `evict == 1`.
- Keeps delivered/seen marks, groups, friends, short-lived sync sessions. Full history only with zCloud.
- Client cursor per queue (`lastId` + ≤10 `preIds`) in localStorage; the next pull carries it = the ack.
- Chat order = server time + local "+1 ms" fix; members can disagree.
- Small gaps: `VERIFY_MSG` (532) → `PUSH_MISS_MSG` (534). Big gaps: `missing_message_range {convId, fromTs, toTs, reason}` filled from the phone.

Phone fill: request relayed over the chat WebSocket (`SYNC_MESSAGE.REQUEST` 590, wake-up 592, 180 s); phone uploads encrypted batch files (2000 msgs), PC downloads `msgUrl`. All-conversations range splits into per-chat ranges; each read newest first, `toTs` moved back after each page (resumable), deleted when done, kept on import failure. 4 ranges at once, opened chat first. `replace: false`. Weak spots: overflow only noticed on the first login page; an insert failing 3× still moves the cursor (silent loss); phone offline → history stays missing.

## 2. What we agreed

1. Server is a broker; no permanent history.
2. Body stored once; device queues hold `(actionId, msgId)` (like `HAS_MSG` + `GET_MSG`).
3. Body deleted after the last target device acks (all recipients' devices + sender's other devices). Ack = cursor moves on next pull.
4. Ack only after the local save (unlike Zalo).
5. Queue caps → `evict` → refill from the history device.
6. The localStorage send copy stays: cheap at any scale (per-device in-flight only; Zalo `sm_tl`: ids only, 400 ms debounce, 1000 entries, 24 h). Best-effort: survives renderer/engine crash, not a power cut in the ~1 s before Chromium flushes.

Lifecycle: send → body once + entry per device queue → device pulls, saves, next pull acks → entry deleted → last entry gone → body deleted. Never acked before cap → entry dropped + `evict`.

Other rules: receipts are separate small records and stay; a device that logs in later is not in the fan-out (history device); recall/edit/reaction are new events pointing at `msgId`; attachments by reference with their own clean-up.

## 3. Storage (Zalo scale, ~1 KB/message)

| What | Size |
|---|---|
| Keep everything forever (today) | ~2 TB/day → ~730 TB/year |
| Broker, 7 days, body copied per device queue | ×10 fan-out → up to ~140 TB worst case |
| Broker, 7 days, body once + id per queue | Bodies ≤ ~14 TB worst case (much less in practice) + ~0.3 TB/day of entries |
| `seq` counter, one row per chat | ~1 GB |

Keep small: body once; delete on last ack; cap queues (placeholder 10k / 7 days); skip devices inactive 30+ days (mark `evict`); attachments by reference.

## 4. `seq` vs server time

| | `seq` per conversation | Server time (Zalo) |
|---|---|---|
| Same order for every member | ✅ | ❌ mostly |
| Ties | Can't happen | Need tiebreak |
| Late message | Shows at the bottom | Can land mid-history |
| Gap detection per chat | ✅ | ❌ (needs `actionId`) |
| Write path | One writer per chat | Any server |
| Busy group | Hot spot | None |
| Failover | Fencing (`partition_epoch`) | Clock sync |

With a broker, `actionId` catches gaps, so `seq` only buys identical order. Cost is small: ~23k msg/s avg (70–120k peak) over tens of millions of chats; in-memory `+1`; owner routing already built; `sequencer.go` holds the per-chat lock during the append (~200 msg/s per chat at 5 ms). New cost: counter can't reload from `MAX(seq)` without history → own table with **block reservation** (one write per 100). Skipped numbers are fine.

**Recommendation:** keep `seq` with block reservation.

## 5. Reliability / time / concurrency vs Zalo

| | Zalo | Our broker plan |
|---|---|---|
| Reliability | Cursor moves after failed insert; overflow seen only on first login page; history from phone | Ack after save; `evict` on every pull; history device TBD |
| Time | Server time + "+1 ms" | `seq` per chat (recommended) |
| Concurrency | No per-chat lock; fan-out per device | One writer per chat; same fan-out (500 × 2 = 1000 writes) |

## 5a. Reactions under the broker (added 19 Nov)

With a broker the server deletes a reaction event once every device has pulled it. Each device's local copy is the only copy, so Zalo's reaction gaps matter more for us than for Zalo (Zalo can refill from the phone).

Zalo PC today (WK05, ofhN, dThN):
- **Receive:** `processReactionMessages` is not awaited (dThN:6740). Rows land in the in-memory `ofhN` cache, then localStorage after 60 s and `Reaction.db` after 5 min. Nothing waits for that save, so the cursor (the ack) can move first. A crash in that window loses the reaction for good under a broker.
- **Send:** `sendQueue` is memory only. The 11th tap in a 300 ms batch is dropped but drawn. No outbox, nothing resends after a crash.
- **Reload:** the renderer draws from the localStorage snapshot first. `beforeunload` writes the in-memory cache back, so clearing localStorage and reloading brings the key back.

Cloning it with our chat engine in its own process (`DeskFlow Chat` utilityProcess, SQLite in `DeskFlow DB`):

| Zalo PC (renderer) | Ours |
|---|---|
| `ofhN` memory cache | Cache in the chat engine process. A UI reload does not drop it (the engine keeps running) |
| `WK05.sendQueue`, 300 ms / 10 per chat, one batch in flight | Same rules, in the engine |
| localStorage snapshot every 60 s + `beforeunload` (sync) | No localStorage or `beforeunload` in a utilityProcess. Write through the DB process instead; on quit, main asks the engine to flush before exiting |
| Receive: cursor can pass the unsaved reaction | Already fixed: `applyReactChanges` saves the changes and the cursor in ONE transaction (`frontend/src/chat/frames-wiring.ts`, `reaction-storage.ts`) |
| Send: no outbox | Same, by choice (decided 19 Nov, see Open #5): memory send queue only, losing a tap on a crash is accepted |

## 6. Open

1. Which device holds full history (no phone app)? Reactions travel with it, since there is no fetch-reactions API.
2. Queue limits (10k / 7 days / 30-day inactive are placeholders).
3. `seq` vs server time.
4. Zalo's server retention for undelivered messages: not traced.
5. ~~Reaction outbox~~ **Decided 19 Nov: no outbox for reactions** (copy Zalo). Pending taps stay in the engine's memory send queue; a crash before the send loses them, and the sender's own screen may show a reaction the server never got. Accepted because a reaction is emotion, not content: the receiver needs the messages, not every tap. Received reactions are still saved with the device cursor in one tx (history).

Next: proposal with the DB change (device queues, body table, counter table), reviewed before anything touches Postgres.

Sources: `research_notes/2026-11-17-zalo-queues.md`, `zalo-phone-sync-transport.md`, `zalo-pc-db-guide.md` §8b, `zalo-receive-verification.md` §7, `Zalo PC messaging design tradeoffs/business_context.md`, `2026-11-18-outbox-sync-failure-cases.md` §8a, `backend/migrations/001_init.sql`, `backend/internal/core/application/chat/sequencer.go`.
