# Zalo PC: why history lives on the device, not the server (checked 13 Nov 2026)

Notion: https://app.notion.com/p/417c53c1d44c8107875ad226276590e7 (child of "Chat Board — DB & Flow (v2, Zalo PC-based)")

> **Scope.** Sources: the Notion pages *Zalo PC: Database Table Design* and *Zalo PC: Message Sequence Flows*, the notes in `research_notes/` (static reading of the shipped Zalo for macOS 26.11.10 code), and the public sources in `Zalo PC messaging design tradeoffs/business_context.md`. No live traffic, server, database file or key was inspected. Zalo has never said why it chose this design, so every "why" below is labelled as inferred.

## The short version

- **The Zalo server relays messages and then lets its copies expire.** Zalo's own help page says so. It does not keep a full chat history for you.
- **The PC fills missing history from your phone, not from the server.** This is the traced gap-sync path. It is not the only way history arrives: messages still held on the server, backup restore and zCloud are other paths.
- **The server's offline queue has a limit.** When it overflows, the server tells the PC, and the PC records a gap to pull from the phone.
- **Most likely reasons: storage cost at Zalo's scale and a phone-first product.** This is inferred. Zalo has never said so.
- **Two earlier claims were wrong.** Receipts are stored twice, not only as a watermark. And VNG's 2023 to 2024 losses can't be the cause, because the design is older than the losses.
- **For our MVP, keep history on the server.** Copy Zalo's client-side patterns, not its storage model.

## How it works, in plain words

You send a message. Your PC saves a copy and posts it to the Zalo server. The server pushes it to the other person's devices over a WebSocket. If a device is offline, the server holds the message in a queue for that device. Once the recipient has downloaded it, the server copy expires.

So the full history lives only on devices. When the PC is missing a stretch of history, it can't ask the server for it. This happens on first login, after the server's queue overflowed, after an encryption device change, or after a corrupt database file. Instead the PC records the gap as a time range and asks your phone to send those messages over the socket. The phone is the device you log in from (by QR code), so it is treated as the main copy.

| Who | What it keeps | For how long |
| --- | --- | --- |
| Zalo server | Messages waiting for a device to download them | Until downloaded, then expired. No duration published |
| Your phone | Full history | Until you lose the phone, unless backed up or in zCloud |
| Zalo PC | Its own copy, in encrypted SQLite (SQLCipher) files, one per chat | Until deleted. Gaps are filled from the phone |
| zCloud (paid) | Cloud copy of history and media | Set up from the phone only |

## Claim by claim

### The server is a relay whose copies expire

**Verdict: Confirmed by Zalo's own documentation.** The retention period is not published.

- **What we thought:** the server is "just a broker".
- **What the sources say:** Zalo's zCloud help page says the sender's message goes to the server and a copy stays on the sender's device. The server holds it until the recipient downloads it. After that, "the message data on the server expires". Talks from 2013 already describe "relay storage".
- **Why it matters:** a new PC can't download full history from the server, because the server no longer has it.

### The server's offline queue has a limit

**Verdict: Confirmed in code.** The size of the limit is not known.

- **What we thought:** guessed only from a reason value called `overflow_queue`.
- **What the code does:** when a batch arrives, the chat handler (`fdn9`) checks a flag the server sends for each queue. If the server says the queue was evicted, the handler raises a queue-overflow event. That records a gap from "last online" to "now", which is then filled from the phone.
- **Why it matters:** a PC that stays offline too long loses messages from the server and depends on the phone to get them back.

### Missing history comes from the phone

**Verdict: Partly true.** It holds for the traced gap-sync path, not for all history.

- **What we thought:** "the phone is the only source of history".
- **What the code does:** the gap-sync worker asks the phone for conversations (`getConversationsFromMobile`), then for messages in each gap, over the socket (`SYNC_MESSAGE.REQUEST`). Imported rows are marked as coming from the phone and never overwrite rows that already exist. Other paths still deliver history: missed-message pushes and fetches from the server (commands 534 and 570), backup restore and zCloud.
- **Why it matters:** if the phone is offline or lost, these gaps are not repaired.

### Delivered and seen receipts are only a watermark

**Verdict: Wrong.** They are stored twice.

- **What we thought:** one watermark per conversation, not a status per message.
- **What the code does:** each status push (502 for 1:1 chats, 522 for groups) writes the highest seen and delivered message per member into `MsgInfo.ConvMsgStatus`. It **also** updates `status` on each message you sent in `Core.Message`. The two writes are not in one transaction, so one can land while the other fails.
- **Why it matters:** the watermark is a good pattern to copy, but Zalo still keeps per-message status for your own messages.

### End-to-end encryption (E2EE) drove the design

**Verdict: Unlikely to be the main reason.**

- **What we thought:** with E2EE the server can't read messages, so devices have to hold the readable copy.
- **What the sources say:** Zalo published an E2EE whitepaper in April 2022, and the PC code has E2EE stores. But Zalo's terms FAQ says it is still seeking regulators' permission to deploy E2EE for personal chats. The relay model is much older than 2022.
- **Why it matters:** E2EE fits the design, but it doesn't explain it.

### VNG's losses explain the design

**Verdict: Wrong.** The order of events doesn't allow it.

- **What we thought:** VNG lost money, so Zalo avoids paying for server-side history.
- **What the sources say:** VNG reported consolidated net losses of about VND 2.3 trillion in 2023 and VND 1.18 trillion in 2024. On 21 Aug 2024, Zalo cut free cloud storage from 1 GB to 500 MB and sells zCloud (100 GB for VND 490,000 a year). But the relay model goes back to at least 2013. The losses also cover all of VNG (games, cloud, fintech), and Zalo's own costs are not published.
- **Why it matters:** the losses explain why Zalo now **charges** for cloud history. They don't explain why history was put on devices in the first place.

## Why Zalo probably chose this (inferred)

None of these reasons is stated by Zalo.

1. **Storage cost at scale.** About 80M monthly users and 2.1B messages a day. If the server only relays, its storage stays roughly flat however much history users build up. Telegram, which keeps all history on its servers, is the model Zalo did not follow.
2. **A phone-first product.** You log in on the PC by scanning a QR code with the phone. History sync has to be confirmed on the phone. zCloud can only be set up from the phone. WhatsApp, LINE and WeChat PC work the same way.
3. **Holding less data on the server.** Vietnam's Decree 53 and Decree 13 and the data protection law in force from 1 Jan 2026 make long-lived server copies a compliance burden.
4. **Speed and offline use.** The chat list, unread counts and search all load from local disk, with no network call.

## Pros and cons

| Pros | Cons |
| --- | --- |
| Server storage stays small and flat | Lose the phone without a backup and the history is gone. A new or corrupt PC can't rebuild without the phone online |
| Fits E2EE if it is ever turned on, and keeps little data on the server | Every device holds its own copy, which needs gap tracking, de-duplication (`cliMsgId` and sender) and swapping a local id for the server id. Each is a source of bugs |
| Opens instantly, works offline, search is local | No transaction spans the message and conversation writes. A crash in between leaves the chat list behind the messages |
| One SQLite file per chat: writes in one chat don't block others, and a corrupt message file affects one chat (a corrupt core file still wipes every FULL-impact database and restarts the app) | Schema upgrades ship to every client: 17 databases with their own versions, tables nothing writes to, media in two places picked by a server flag |
| A broken side database (sync, settings) doesn't take down the main one | Server-side features are hard: search across devices, moderation, spam, analytics, export |
| | **Silent loss:** after 3 failed tries a received batch is dropped and the read position moves past it. No gap is recorded, so the phone never fills it |

## What we would do differently (opinion)

Zalo's design suits a phone-first messenger with 80M users. Our 6-week reaction-chat MVP has one server database, no E2EE and no phone-to-PC sync. For us:

- **Keep history on the server.** A client recovers by asking for everything after its last `seq`. No phone and no gap table needed.
- **Copy the client-side patterns:**
  - a client message id (`cliMsgId`) so a retried send isn't stored twice
  - a precomputed preview row per chat for the chat list
  - unread counters with a "last counted message" cursor
  - a seen and delivered watermark per member per chat
  - one row per reacted message, with the reactions grouped inside it
- **Don't copy:** moving the read position past a batch that failed to save.

## Still unknown

| Question | What would settle it |
| --- | --- |
| How long the server keeps undelivered messages, and the queue size | Zalo stating it, or a long offline test on a real account |
| Whether gap sync works when the phone is offline, and whether gaps expire | A live run with the phone switched off |
| Which server feature flags apply to a given account (send queue, media database, importer) | Capturing the remote config on a logged-in client |
| Why Zalo actually chose this design | Only Zalo can say |

## Corrections to earlier pages

An earlier unpublished summary (chat, 13 Nov 2026) made three claims this page corrects:

- "The phone is the only source of history." It is the source only for the traced gap-sync path.
- "Receipts are a watermark, not per message." They are both.
- "E2EE and VNG's losses are reasons for the design." E2EE is not deployed, and the losses came about 10 years after the design.

14 Nov 2026: "a corrupt file affects one chat" holds only for a chat's message file. A corrupt core file (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState) deletes all of those and forces a restart; see `zalo-db-broken-at-startup.md`.

The *Zalo PC: Database Table Design* page is unchanged. Its gap-sync description ("History gaps still to be fetched from the phone") is accurate for that table.

## Evidence

- Server relays and expires: [Zalo Help: setting up zCloud](https://help.zalo.me/huong-dan/chuyen-muc/dich-vu-nang-cao/giai-dap-ve-zcloud/thiet-lap-va-chuyen-du-lieu-zalo-cu-len-zcloud/); "Inside Zalo", VN Mobile Day 2013; `Zalo PC messaging design tradeoffs/business_context.md` §3, §4
- Queue limit: `fdn9.__gotData`, `1 == e.queueStatus[o].evict` → `emit(QUEUE_OVERFLOW, o)` (`zalo-receive-verification.md` lines 97, 103); gap reasons in `zalo-pc-db-guide.md` §8b
- History from the phone: `zalo-pc-db-guide.md` line 279; import with `replace: false`, `src = SYNC_MOBILE_DB` (Message Sequence Flows page); scope warning in `zalo-public-research.md` line 15
- Receipts stored twice: Message Sequence Flows page, "Incoming: others got or read your messages" (`RZHG._saveToDB` → `ConvMsgStatus`; `dThN._processUpdatedStatusMessages` → `XS0u.updateMessage`; `Promise.allSettled`)
- Silent loss: `zalo-reliability.md` line 155
- E2EE: [Zalo E2EE Whitepaper, Apr 2022](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf); [Zalo Help terms FAQ, Q2](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/tai-khoan/cac-van-de-thuong-duoc-quan-tam-ve-dieu-khoan-su-dung/)
- VNG losses and storage cut: [Tuoi Tre News, Dec 2025](https://news.tuoitre.vn/vietnams-80-million-user-messaging-giant-zalo-puts-spotlight-on-parent-vngs-business-103251229150347905.htm); [VnExpress International](https://e.vnexpress.net/news/business/companies/zalo-slashes-cloud-storage-without-notice-4783935.html)
