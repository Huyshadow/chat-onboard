# How to present the Zalo PC client design (guide, 14 Nov 2026)

> **Scope.** A guide for presenting what we learned about how the Zalo for macOS 26.11.10 client works and why it is built that way. Every fact comes from the existing research notes (static reading of the shipped app code; nothing was run, no traffic was captured, Zalo's server was never visible). Every "why" is inferred: Zalo has not published its reasons. Sources are listed per part.

## The short version

- **Present decisions and their costs, not modules and tables.** For each decision say: what Zalo chose, what it gains, what it pays, and the code that proves it.
- **One thread runs through everything:** *Zalo PC never makes the user wait for the disk or the network, and pays for it with consistency.*
- **Judge every part on speed and reliability**, and for each ask three questions: can it lose data, can order break, what runs in parallel?
- **Six parts:** architecture, send, receive, storage, business reasons, what we copy or avoid.
- **Credibility comes from precision and honesty:** know about six numbers by heart, label "confirmed" vs "inferred", and name the limits of a static read up front.

## The thread to build around

> **Zalo PC never makes the user wait for the disk or the network, and pays for it with consistency.**

| Where | What the user gets | What it costs |
| --- | --- | --- |
| Send | Bubble at once; save and send at the same time; many sends in flight | No order between sends in flight; temp-row swap can lose a row on crash |
| Receive | Message shows at once; "delivered" sent at once | "Delivered" ≠ saved; a batch that fails 3 saves is dropped |
| Storage | Writes in one chat never block another | No transaction across files; chat list can drift from messages |
| History | No server history to pay for | Gaps are only filled while the phone is online |
| Reactions | Instant, batched, cheap | Taps dropped, no rollback, counts can drift, crash loses up to 5 min |

## Part 1. Architecture in one picture (about 2 minutes)

**Message:** the UI never touches SQLite; sending is HTTP; everything else arrives on the WebSocket; history gaps come from the phone.

```mermaid
flowchart LR
  UI[Chat window<br/>renderer] --> ZS[ZStorage<br/>data layer]
  ZS -- MessagePort --> SP[SQLite utility process<br/>pool, SQLCipher, WAL]
  SP --> F[(17 logical DBs<br/>Core/Message/convId.db per chat)]
  UI -- HTTP POST send, receipts --> SRV[Zalo server]
  SRV -- WebSocket push 501/521/502/522 --> UI
  PH[User's phone] -- history over the socket --> UI
```

Points to make:
- **Separate SQLite process.** SQLite is native and blocking; keeping it out of the window keeps the UI smooth. Every query is a message over a MessagePort.
- **Two channels.** Sends are HTTP POST (`/api/message/sms`, `/api/group/sendmsg`); confirmations and new messages arrive as WebSocket pushes (501 = 1:1, 521 = group, 502/522 = delivered/seen).
- **The phone is the history source** for gaps (first login, queue overflow, corruption, new device). The server relays and then lets its copy expire.

Sources: `zalo-pc-notion/zalo-pc-message-sequence-flows.md` (Architecture), `zalo-pc-db-guide.md` §1, `zalo-local-history-tradeoffs.md`.

## Part 2. Send flow — the clearest story about speed

**Message:** nothing waits; correctness is repaired later by the server echo.

Walk-through:
1. Build the row with a client id and a local message id.
2. Show the bubble (status `MSG_LOCAL`) and keep it in memory.
3. **At the same time:** insert a temporary row into the chat's file (not awaited) and POST to the server.
4. If the server's WebSocket echo arrives before the HTTP answer, the HTTP request is cancelled.
5. **Success:** the message handler deletes the local-id row and inserts a copy under the server id (`MSG_SENT`). Delete + insert, never UPDATE, because the id is the primary key.
6. **Failure:** delete the temp row, insert a new `MSG_FAIL` row with resend data.
7. **Crash or reload:** pending sends are kept in a `localStorage` list (up to 1000, 24 h) and resent 2 s after start with the same client id.
8. Separately and not awaited, the conversation manager merges the chat-list row.

| Decision | Gains | Costs |
| --- | --- | --- |
| Save and send at the same time | No disk wait before the request | Server can accept a message whose temp row was never saved |
| Up to 13 sends in flight per server domain | Fast typing never waits | No order between in-flight sends; a retry lands behind newer ones |
| Delete + insert to swap ids | Row key is the server id once known | Two writes, no transaction; crash in between loses the row until the echo |
| Retry a timeout only if the request never left; "try later" (112) once after 30 s | No double sends | A request that left and got no answer is not retried |

Sources: `zalo-send-verification.md`, `Zalo PC messaging design tradeoffs/send_path_tradeoffs.md` D1–D5, `zalo-send-conversation-evidence.md`.

## Part 3. Receive flow — the clearest story about reliability

**Message:** Zalo prefers "never get stuck" to "never lose a message".

Walk-through:
1. Binary WebSocket frame → decrypt if E2EE → dispatch by command.
2. **"Delivered" is POSTed at once**, not after the save.
3. Duplicate check in memory on sender + client id; the smaller server id wins.
4. Batches go through **one save queue for all chats**, merged every 100 ms.
5. `insertMulti(replace: true)` into the chat's file; up to 3 tries, 1 s apart.
6. **After the third failure the batch is dropped and the cursor still moves on.** The server will not resend it, and no gap is recorded.
7. Side writes (media, mentions, chat list, unread, preview) run separately.

| Decision | Gains | Costs |
| --- | --- | --- |
| Delivered before the save | Sender sees "delivered" fast | The tick can be wrong |
| Dedup in memory | No DB read on the hot path | Empty after a restart |
| Drop after 3 failed saves | One bad file never blocks the queue | Silent loss on this device |
| One queue for all chats | Per-chat order kept, fewer writes | A busy group delays every other chat |
| Sort incoming by timestamp | Your bubble never jumps | Members in different places can see a different order |

Sources: `zalo-receive-verification.md`, `zalo-reliability.md` (scorecard), `zalo-timestamps-and-regions.md`.

## Part 4. Storage design and why it looks like this

**Message:** the layout is shaped by encryption keys, lifetimes and blast radius, not by data modelling.

**17 logical databases.** Each has its own scope, encryption, schema version and corruption setting:

| Split by | What the code shows |
| --- | --- |
| Account vs machine | 11 per-user DBs closed at logout; 6 shared across accounts |
| Encryption | Per-user files SQLCipher-encrypted (one key per file); shared files plain |
| Corruption | PARTIAL: that file deleted and recreated silently. FULL: every FULL DB deleted, forced restart |
| Schema version | Each DB has its own `user_version` (Core 13, many at 1) |
| Web build | The same schema DSL maps each DB to its own IndexedDB database |

Likely reasons (inferred): one SQLCipher key per file; different lifetimes; upgrade one feature without migrating 44 Core tables; pick what is safe to throw away; parallel writers (SQLite allows one writer per file); one schema for desktop and web.

**One message file per chat** (`Core/Message/<convId>.db`, groups `g<id>.db`, about 186 files on the inspected machine). Gains: no cross-chat write lock, delete a chat = delete a file, a corrupt chat file is rebuilt silently and refilled by conversation id, small per-chat indexes. Costs: no transaction for message + chat-list row, cross-chat search needs a separate FTS file, hundreds of files and a pool to manage them.

**The two writers to explain:**
- *Message handler* (`bdot`): swaps the temp row for the server row after a send.
- *Conversation manager* (`3OF5`): merges the chat-list row (`lastSmsLocalId`, `numMsg`, `respondedByMe`…) on every send, receive and sync. Not awaited, errors swallowed, never in the message's transaction. `numMsg` is a merge counter, not a real count.

**Show the correction:** "one file per chat, so a corrupt file affects one chat" is true only for message files. A corrupt core file wipes every FULL database (chat list, receipts, reactions, E2EE) and restarts the app. Showing that you found and fixed an error in your own notes builds trust.

Sources: `zalo-pc-notion/zalo-pc-database-table-design.md`, `zalo-pc-db-guide.md` §2–6, `zalo-db-broken-at-startup.md`, `zalo-send-conversation-evidence.md`.

## Part 5. Why Zalo chose this (inferred)

Four forces explain most decisions:

1. **Scale on a budget:** about 80 million monthly users and 2 billion messages a day.
2. **Phone-first:** the PC logs in by QR from the phone; history lives on the phone; zCloud is paid and set up from the phone.
3. **Variable networks and modest PCs:** never block the UI, merge work in batches.
4. **Regulation:** Vietnamese rules make holding message content on the server a liability.

Then say plainly: **our MVP has none of these.** Our server keeps all history, so we can afford the safe version of each decision.

Sources: `Zalo PC messaging design tradeoffs/business_context.md`, `zalo-local-history-tradeoffs.md`.

## Part 6. What we copy, avoid, or do differently

| | Zalo | Our proposal |
| --- | --- | --- |
| **Copy** | Save and send together | Draw, save to `outbox` and SEND at once (parallel send, not built yet) |
| **Copy** | Stable client id on every retry | `client_msg_id`, deduped by the server (in the demo) |
| **Copy** | Chat list from local disk | New local `conversations` table (not built yet) |
| **Copy, keep order** | Many sends in flight | Many in flight with `dev_seq`; server refuses N before N-1 |
| **Avoid** | Drop a batch after 3 failed saves | The failed `seq` becomes a hole and SYNC fetches it again (in the demo) |
| **Avoid** | Dedup in memory | Database unique key on client and server (in the demo) |
| **Avoid** | Order by timestamp | One server `seq` per chat; time is only a label (in the demo) |
| **Avoid** | Reactions: dropped taps, no rollback, drift | Shared frame with revision, `op_id`, ACK/REJECT, `event_seq` catch-up |
| **Different** | History from the phone | History on our server; client catches up after its cursor |

Where we are behind: speed (parallel send, offline chat list, merged reaction events). Nothing has been timed on either side.

Source: `zalo-pc-decisions-tradeoffs.md`.

## What makes it convincing

- **Cover reliability, time and concurrency in every part**, not only tables and flows.
- **Know these numbers:**

| Number | Meaning | Evidence |
| --- | --- | --- |
| 13 | Sends in flight per server domain (`<=` 12 check) | send queue `3AlX` |
| 3 × 1 s | Save tries before a received batch is dropped | storage layer `XS0u`, `retry_set_message:3` |
| 30 s | Wait before the single retry of "try later" (112) | chat processor `dThN` |
| 2 min | Own send time kept if within 2 minutes of the server's | `XS0u`, `<= 12e4` |
| 300 ms / 10 | Reaction batch window and size; the 11th tap is dropped | `send_reaction_config`, reaction sender `WK05` |
| 5 min | Reaction cache flush to SQLite | reaction cache `ofhN`, `R=3e5` |

- **Label certainty:** "confirmed in code" for what was read; "inferred" for every "why".
- **Name the limits first:** static read of one build; no live run; server never visible; nothing timed.
- **Say names, keep ids in backup:** "the send queue", not `3AlX`.

## Questions to prepare for

| Question | Short answer |
| --- | --- |
| Why does the cursor move past a failed save? | Never getting stuck matters more to Zalo than one lost batch; the server will not resend it |
| Why not one database? | One SQLCipher key per file, different lifetimes, independent upgrades, choosing what is safe to throw away, parallel writers |
| Why one file per chat? | No cross-chat write lock, cheap delete, isolated damage for message rows; costs atomicity |
| Is Zalo actually fast? | Unknown; nothing timed. Planned: send→bubble, send→ACK p50/p95, arrive→shown, reaction click→receiver |
| Does the server dedupe or order? | Unknown; would need a network capture or Zalo's docs |
| What changes at our scale? | See `2026-11-14-scaling-path-beyond-mvp.md` |

## Still unknown (say this out loud)

- What Zalo's server does: ordering, retention, regional servers.
- Real timings on Zalo and on our demo.
- Which remote flags are on for real accounts.
- What Zalo shows when a reaction animation file is missing.

## Where the material is

| Part | Source |
| --- | --- |
| Flows and diagrams | `zalo-pc-notion/zalo-pc-message-sequence-flows.md` |
| Tables and storage | `zalo-pc-notion/zalo-pc-database-table-design.md`, `zalo-pc-db-guide.md` |
| Trade-offs with reasons | `reports/Zalo PC messaging design tradeoffs.md` |
| Copy / avoid | `zalo-pc-decisions-tradeoffs.md` |
| Reliability scorecard | `zalo-reliability.md` |
| Corruption | `zalo-db-broken-at-startup.md` |
