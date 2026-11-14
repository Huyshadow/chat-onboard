# Scaling path beyond the MVP: what to lock in now and what can wait (checked 14 Nov 2026)

Notion: https://app.notion.com/p/418c53c1d44c819e8a49f1af13f2f7f5 (child of "Chat Board — DB & Flow (v2, Zalo PC-based)").

> **Scope.** How the Reaction Chat MVP should grow past 6 weeks without a rewrite. Starts from
> `zalo-pc-decisions-tradeoffs.md`. Our backend was read in the repo (`backend/`: schema, sequencer,
> ownership, delivery, SYNC, the load baseline). Nothing was run. The frontend outbox and reactions
> were not re-checked here. Sections 1–3 are findings; sections 4–6 are opinion.

## The short version

- **The backend is already partitioned by chat.** Every chat maps to one of 16 partitions (`conv_id % 16`). Each partition has one owner core, held by a Redis lease and fenced by an epoch in Postgres.
- **The partition count is the one-way door that worries most.** 16 is a constant in code and in a generated database column. Changing it later moves almost every chat. Raising it to a larger fixed number now (for example 256 or 1024) is cheap; later it is a migration.
- **Delivery already degrades safely.** Fan-out runs in bulkheads. A full message bulkhead leaves the message to the outbox sweeper; a full receipt bulkhead drops the receipt and the next SYNC repairs it. Messages are never shed.
- **Missing: a "your cursor is too old" path.** SYNC returns pages of 200 after the cursor. A long-offline client pages through everything. Reaction `event_seq` also needs a snapshot so its log can be trimmed.
- **Throughput is not the first limit.** The only load baseline is tiny (20 msg/s, 2-person chats, ACK p95 ≈ 59 ms). Sockets, large-group fan-out, hot chats and reconnect storms come first. None measured.

## How it works today, in plain words

You press send. The client connects to a **connection server (CS)**, a stateless process that only holds sockets. The CS passes the SEND to any **core**. If that core does not own the chat's partition, it forwards one hop to the owner. The owner's **sequencer** picks the next `seq` under a per-chat lock and writes the message and an **outbox** row in one Postgres transaction, then ACKs. **Delivery** looks up which CS each member is on (session registry in Redis), publishes, and deletes the outbox row on success. A **sweeper** retries what the fast path missed. Offline clients catch up with SYNC after their cursor.

## 1. Ordering and partitioning — Already built

16 partitions, `conv_id % 16`. A core takes a partition with a Redis lease; each takeover raises an epoch in Postgres so a paused old owner cannot keep handing out numbers. The per-chat counter is in memory and reloaded from max `seq` on takeover or after any write error. Different chats never wait on each other.

Why it matters: chats spread across cores with no global coordination. The cost: 16 is baked into code, the outbox `part` column and lease keys. Extra cores beyond 16 sit idle; changing the number moves about 15 in 16 chats.

## 2. Duplicates and retries — Already built

Unique index on sender + `client_msg_id`; a second unique index on (sender, device, incarnation, chat, `dev_seq`) stops two owners accepting the same device number during a handover; recall-once is enforced the same way. Any layer can retry without coordination.

## 3. Delivery, catch-up and load — Partly built

- Bulkheads: full message bulkhead → sweeper ("spilled"); full receipt bulkhead → dropped ("shed"), repaired by SYNC.
- SYNC pages of 200; inbox shows 50 chats.
- No "cursor too old → snapshot" path found.
- Kafka removed; Postgres outbox + Redis. An architecture test keeps Kafka out.
- Load tool exists (`internal/tools/load`). Baseline: 20 users, 2-person chats, 20 msg/s, ACK p50 ≈ 55 ms, p95 ≈ 59 ms, p99 ≈ 62 ms, 0 lost, 0 duplicated.

## 4. What we would lock in now (opinion)

| Decision | Why now | Cost today |
| --- | --- | --- |
| Raise the partition count to a larger fixed number (256 or 1024), many per core | Changing it later moves most chats and rewrites the outbox `part` column | A constant, a migration and lease-key tests, before real data exists |
| Keep `chat_id` as the routing key for every new table, topic and queue, including reactions | Anything keyed differently cannot follow a chat to its owner | A review rule |
| Add "cursor too old → snapshot" to SYNC, and for reaction `event_seq` | Otherwise the reaction log can never be trimmed, and long-offline clients replay everything | One response type plus a client branch |
| Server-driven limits: sends in flight, batch windows, retry counts, group-size limits | Zalo ships limits this way; tune load without a client release | One config endpoint; not checked whether our client has one |
| Keep the reaction frame a state with a revision, not a counter stream | State plus snapshot can be trimmed; counters drift | Already the proposal |

## 5. What can wait (opinion)

One Postgres, Redis for leases and presence, no Kafka, one client SQLite file, one client save queue, no more services. Rough estimate (assumed): 100k daily users × 50 messages ≈ 5M/day ≈ 60/s average, ~600/s at a 10× peak. One Postgres handles that.

Likely order when they come back: (1) sockets per CS and the session registry; (2) large-group fan-out — merge events over a short window, limits behind config; (3) hot chats — one chat's writes are serialized by its lock and commit; (4) reconnect storms — random reconnect delay plus the snapshot path; (5) history aging/retention and moving the usage report onto an event stream.

## 6. Which Zalo trade-offs come back as we grow (opinion)

- **Volume and cost:** keeping all history is cheap now, not at Zalo's size. Plan aging and retention.
- **Legal risk of holding content:** a policy decision; the `e2e_*` tables reduce it.
- **Rejecting `out_of_order`** repeats resends under congestion. A short reorder buffer on the owner fixes it with no client change. See section 7.
- **One client save queue for all chats:** one queue per chat fixes it, no protocol change.

Check every item on reliability (nothing lost or duplicated), time (order stays `seq`) and concurrency (many sends in flight, revision checks on frames).

## 7. Early messages: refuse them or let them wait? (opinion)

**In one line:** today the server refuses a message that arrives before the one in front of it, and the app sends it again. A short "bench" on the server would let it wait a moment instead. Nothing changes in the app, and in the worst case it behaves exactly like today. Build it only after parallel send, and only if measurements show many refusals.

**The problem.** You type A, B, C quickly; the app numbers them 1, 2, 3 (`dev_seq`) and sends all three. The server receives C(3), A(1), B(2). Today's rule is "only the next number": C is refused, A and B are saved, and the app sends C again. Nothing is lost, but C is sent twice and arrives late. On a bad network this repeats and makes congestion worse.

**The fix.** New rule: "if a message is only a little early, hold it for a moment". C waits (up to ~300 ms); A and B are saved; C is next and is saved. Sent once, no resend. If A never comes, C is refused after the wait, exactly like today, and the app resends from A as it already does.

Picture a bank counter calling tickets in order: today ticket 3 is sent out of the building while they call 1; with the bench, ticket 3 sits down for a minute and is called after 1 and 2.

**Why the app needs no change.** The app only sees "OK" or "refused, try again"; both exist today. The server just says OK more often.

**When to build it.** Not yet: the web app sends one message at a time per chat, so nothing overtakes (the terminal client already sends up to 8). Order: (1) parallel send in the web app; (2) measure refusals on a slow, lossy network with the load tool; (3) if common, add the bench behind a server setting (wait 0 = today); if rare, skip it.

**Safety rules for whoever builds it.**
- In the sequencer on the owner core, one bench per sender device and chat; no coordination needed.
- Only messages at most 8 numbers ahead, while there is room, for up to ~300 ms. Others are refused at once.
- No OK before the message's own transaction commits.
- Leave the bench through the normal save path so the duplicate check runs first (covers renumbering).
- Two copies with the same number: keep the newest, refuse the older.
- Core loses the lease: refuse everyone on the bench; never hand them over.
- Go code only, no database change.
- Counters: held, released in order, timed out, evicted.
- Tests: existing `dev_seq`/renumber tests unchanged; new cases for 2-shortly-after-3, 2-after-the-wait, owner dies mid-wait, renumber.

Evidence: `backend/internal/core/adapters/postgres/messages.go` (`Append` step 2, `OutOfOrderError{Expect: last + 1}`); `backend/internal/client/application/engine.go` (`onSendFailed`, `goBack`, `DefaultWindow = 8`).

## Still unknown

- Where the backend breaks: load run with 50- and 500-member groups, past 20 msg/s to the knee, with a core and CS restart (`k8s.sh drill`).
- Client-side timings (send → bubble, reaction click → receiver display p50/p95/p99).
- Whether the client already reads server-driven limits.
- Whether more than 16 cores is ever needed.

## Corrections to earlier answers

- The 14 Nov chat answer called "partition by `chat_id`" future work. It is done for messages and outbox; the open issue is the fixed count of 16.
- The comparison page says "Nothing has been timed on either side". True for the client; the backend has one small load baseline.

## Evidence

- `backend/internal/domain/conversation/partition.go`: `const Partitions = 16`, `PartitionOf = convID % Partitions`.
- `backend/migrations/001_init.sql`: `partition_epoch`; `outbox.part GENERATED ALWAYS AS ((conv_id % 16)::smallint)`; `messages_dedupe`; `messages_dev_seq_u`; `messages_recall_once`.
- `backend/internal/core/application/chat/sequencer.go`: per-conversation `convState` mutex; counter "loaded lazily from the Log (MaxSeq)".
- `backend/internal/core/application/delivery/ports.go`: `Spilled()`; `backend/internal/core/application/chat/receipts.go`: receipts_shed.
- `backend/internal/contract/proto/messages.go`: `SyncPageSize = 200`; `backend/internal/core/application/chat/inbox.go`: `inboxLimit = 50`.
- `backend/docs/architecture.md`: ownership row; `TestNoKafkaInProductionImports`.
- `backend/docs/qa/fixtures/clean-architecture/load-baseline.json` (4 Nov 2026).
- `backend/deploy/k8s/chat.yaml`: "A learning manifest for kind, not production".
