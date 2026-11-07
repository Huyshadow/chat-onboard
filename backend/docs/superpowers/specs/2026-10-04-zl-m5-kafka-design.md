
> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.
> **Superseded 2026-11-05:** Kafka was removed from the backend; see [2026-11-05-remove-kafka-design.md](2026-11-05-remove-kafka-design.md). This document is kept as history.

# ZL-M5: Kafka event bus (`msg.committed`)

**Builds on:** ZL-M4 on `main` (`f00f987`). Uses the transactional outbox (ZL-M2), the sequencer
leases and Postgres fencing (ZL-M1), and `Fanout.Deliver` unchanged.

**Goal:** learn Kafka by running a real 3-broker cluster under the clone and breaking it on
purpose. Every committed message (recalls included) flows through the topic `msg.committed`;
delivery, a counter and replay all read from it.

## Rule

Postgres stays the source of truth. Kafka replaces the hop between "committed" and "delivered",
nothing else. Anything Kafka loses can be rebuilt from the outbox and SYNC. Receipts stay on
Redis (ZL-M4 decision 17: best-effort, repaired by the next one).

```
SEND → Router(owner of p) → store.Append ─┬─ messages row
                                          └─ outbox row ──► pump p ──► msg.committed[p]
                                                                         │
                       ┌─────────────────────────────────────────────────┼──────────────┐
                       ▼                                                 ▼              ▼
          chat-delivery group (in every core)             chat-stats (own process)   replay CLI
          Fanout.Deliver → Redis PUBLISH → CS             → conv.stats[p] (compact)   (no group)
                       │ poison
                       ▼
               msg.committed.dlq
```

`--bus=direct` (default) keeps ZL-M4 behaviour exactly: fast-path fan-out + `ClaimStale`
sweeper. `--bus=kafka` switches to the path above. A plain `docker compose up` never starts Kafka.

## 1. Cluster and topics

### Compose (profile `kafka`)

| Service | Image | Host port | Notes |
|---|---|---|---|
| `kafka-1..3` | `apache/kafka:4.1.x` (pin the patch version when building) | 59092 / 59093 / 59094 | KRaft combined mode: each node is broker + controller, 3-voter quorum |
| `kafka-ui` | `kafbat/kafka-ui` | 58080 | Partitions, ISR, consumer lag, messages, headers |

Each broker has two listeners: `INTERNAL://kafka-N:9092` (containers, kafka-ui, inter-broker)
and `EXTERNAL://localhost:5909x` (the cores and CLIs, which run on the host).

### Broker settings

| Setting | Value | What breaking it teaches |
|---|---|---|
| `default.replication.factor` | 3 | Every partition has a copy on every broker |
| `min.insync.replicas` | 2 | One broker down: writes continue. See drills 1–3 |
| `unclean.leader.election.enable` | false | Already Kafka's default; set explicitly so it is visible as code. An out-of-sync replica never becomes leader, so nothing acknowledged is lost |
| `auto.create.topics.enable` | false | A typo in a topic name fails loudly |
| `offsets.topic.replication.factor`, `transaction.state.log.replication.factor` | 3 | Internal topics survive one broker loss |
| `transaction.state.log.min.isr` | 2 | Same rule as data topics |

### Topics (created by `bin/chat kafka init`, idempotent, via the admin API)

| Topic | Partitions | Key | Cleanup | Purpose |
|---|---|---|---|---|
| `msg.committed` | 16 | `conv_id` | delete, `retention.ms` 7d | Every committed message, recalls included |
| `msg.committed.dlq` | 1 | `conv_id` (original) | delete, 30d | Records the delivery consumer gave up on |
| `conv.stats` | 16 | `conv_id` | compact; `segment.ms=60000`, `min.cleanable.dirty.ratio=0.01`, `delete.retention.ms=60000` | Latest `{messages, recalls, last_seq}` per conversation |
| `drill.isr3` | 1 | – | delete, 1h; `min.insync.replicas=3` | Drill 2 only: one dead broker → instant `NOT_ENOUGH_REPLICAS` |

`--topic-prefix` (default empty) is prepended to every name; tests use `test.<rand>.`.

### Decisions

| # | Decision | Why |
|---|---|---|
| 1 | 16 partitions, partition = `conv_id % 16` = `sequencer.PartitionOf` | Kafka partition N is sequencer partition N. One conversation lives in one partition, so it stays ordered, and the docs can say "sequencer p5 → Kafka p5" |
| 2 | Partition is set on each record (`kgo.ManualPartitioner`); the pump for p always writes to p | The pump already knows p; no hash function to keep in sync |
| 3 | Key = `conv_id` as 8 bytes big-endian | Fixed width, no parsing ambiguity. Docs warn that a record produced from kafka-ui/console uses murmur2 and lands in a different partition |
| 4 | Value = today's `proto.Message` JSON; headers `type=msg.committed`, `v=1` | Shows header vs payload; `v` lets a consumer refuse a format it doesn't know (→ DLQ) |
| 5 | `conv.stats` has 16 partitions with the same key, not 4 | Co-partitioning: the counter that owns input p restores its state from `conv.stats` p alone |
| 6 | Combined-mode KRaft (3 nodes), not 3 controllers + 3 brokers | Lighter. The cost is that two dead brokers also kill the controller quorum; drill 3 teaches exactly that, and `drill.isr3` gives the clean error |

## 2. Producer: the outbox pump

| # | Decision | Why |
|---|---|---|
| 7 | Only the core that holds the sequencer lease for p publishes p's outbox rows. One pump goroutine per owned partition | `ClaimStale` + `SKIP LOCKED` lets two cores take seq 41 and 42 of one conversation and publish them out of order. One publisher per partition makes order structural |
| 8 | A pump manager checks `Leases.Epoch(p)` every 500ms: starts a pump for each newly owned p, cancels the pump of each lost p | Reuses ZL-M1 leases; no new coordination |
| 9 | Pump query: `SELECT … FROM outbox o JOIN messages m USING (conv_id, seq) WHERE o.part = $1 ORDER BY o.conv_id, o.seq LIMIT 500`, no row locks | Single owner, so no locks needed; a zombie owner is stopped by Kafka fencing (decision 12), not by Postgres |
| 10 | New generated column `outbox.part smallint GENERATED ALWAYS AS (conv_id % 16) STORED` + index `(part, conv_id, seq)` | The pump reads one partition without scanning the table |
| 11 | Woken by the Router right after commit (in-process, coalesced), plus a 1s poll | Low latency without NOTIFY grace; the poll covers a missed wake |
| 12 | Transactional producer per partition: `transactional.id = chat-relay-p{p}`, idempotence on, `acks=all` | When a new owner initialises the id, Kafka raises the producer epoch and the old owner's next commit fails with `ProducerFenced`. Same idea as `partition_epoch` fencing in Postgres |
| 13 | Batch = begin txn → produce rows in order → commit txn → `DELETE FROM outbox WHERE (conv_id, seq) IN batch` | Rows are only deleted after Kafka has them durably |
| 14 | A crash between Kafka commit and `DELETE` republishes those rows. Accepted: consumers dedupe (decisions 18, 23) | A Kafka transaction is exactly-once inside Kafka only. The `DELETE` is a second system: the dual-write gap |
| 15 | On produce/commit failure the pump aborts the txn, stops at that point, and retries the whole remainder with backoff 1s doubling to 30s. It never skips a row | A later row may be the same conversation; skipping would reorder. Senders still get their ACK (message is durable); live delivery pauses and the outbox grows until Kafka is back |
| 16 | In kafka mode the Router no longer calls `Fanout.Deliver`; it wakes the local pump after every commit, a duplicate SEND included | Its outbox row (or its Kafka record) already guarantees delivery. Waking on a duplicate costs nothing and saves a branch (plan clarification 4) |
| 17 | No producer-side DLQ | A message is small JSON, far under the 1MB record limit; no realistic poison row. Poison is a consumer concept |

`outbox.attempts` / `next_try` stay; only the direct-mode sweeper uses them.

## 3. Consumers

### Delivery: group `chat-delivery`, inside every core

| # | Decision | Why |
|---|---|---|
| 18 | Each core joins the group (cooperative-sticky). One goroutine per assigned partition processes records strictly in order | Order per conversation; parallel across partitions. Killing a core shows a rebalance in kafka-ui |
| 19 | `read_committed`; `kgo.AutoCommitMarks()`: only offsets a worker marked after `Deliver` succeeded are committed, every few seconds, on revoke and on close | At-least-once: a crash re-handles a record, never skips it. Committing only marked offsets gives the same guarantee as auto-commit off, and it is franz-go's standard way to get it (plan clarification 1) |
| 20 | Per-partition in-memory `lastSeq[conv]` skips already-delivered seqs; reset on assignment | Cheap filter for relay republishes. Repeats that slip through are harmless: inbox `Bump` is a max-merge and clients drop known seqs |
| 21 | **Outage** errors (Redis/Postgres unreachable, timeouts): block the partition, retry with backoff forever | DLQ-ing during an outage would just move the whole backlog somewhere harder to replay |
| 22 | **Poison** errors (undecodable JSON, unknown `v`, conversation with no members): produce to `msg.committed.dlq` with headers `error`, `src.partition`, `src.offset`, `attempts`, then commit and move on | One bad record must not stop a partition forever |

### Counter: group `chat-stats`, process `bin/chat stats`

| # | Decision | Why |
|---|---|---|
| 23 | Keeps `{conv_id, messages, recalls, last_seq, updated_at}` per conversation; skips records with `seq <= last_seq` | The skip absorbs relay republishes, which the Kafka transaction can't prevent |
| 24 | `GroupTransactSession`: the `conv.stats` write and the input offset commit are one transaction. Transactional id `chat-stats-<instance>` (default instance = pid) | The one place exactly-once is real: input, output and offsets are all in Kafka. One id per process, because a shared id would let a second `chat stats` fence the first; KIP-447 group fencing protects the offsets (plan clarification 2) |
| 25 | On assignment, reads its `conv.stats` partitions to the end before consuming | State survives restart/rebalance; works because of decision 5 |

### Replay: `bin/chat kafka replay --conv X [--since 10m] [--deliver]`

| # | Decision | Why |
|---|---|---|
| 26 | No group: assign partition `X % 16`, ListOffsets for `--since`, filter by key, print. `--deliver` calls `Deliver` | Shows offsets and time-based seek without disturbing the groups |
| 27 | Drill 9 resets `chat-stats` to earliest; past 7d retention the counts come out short | Kafka is a replayable log, not the system of record |

## Code layout

| Path | Owns |
|---|---|
| `internal/bus/topics.go` | Topic names + prefix, key encode/decode, headers, `Init` (admin API) |
| `internal/bus/pump.go` | One partition's pump (decisions 9–15) |
| `internal/bus/pumps.go` | Pump manager tied to leases (decision 8) |
| `internal/bus/delivery.go` | Delivery consumer, error classification, DLQ, redrive |
| `internal/stats/stats.go` | Counter (decisions 23–25) |
| `internal/store` | `OutboxPartition(ctx, p, limit)`, `DeleteOutbox(ctx, keys)` |
| `internal/router` | `Config.Bus`; kafka mode wakes the local pump instead of fanning out |
| `cmd/chat` | Flags `--bus`, `--kafka` (default `localhost:59092,59093,59094`), `--topic-prefix`, `--chaos-crash-after-publish`; subcommands `kafka init|status|poison|dlq redrive|replay`, `stats` |
| `migrations/001_init.sql` | `outbox.part` + index |
| `docker-compose.yml`, `scripts/demo.sh` | Profile `kafka`; `demo.sh up --bus=kafka` (also starts `chat stats`), `demo.sh broker kill|start kafka-N` |

Go client: `github.com/twmb/franz-go` (`kgo`, `kadm`). It supports transactions,
`GroupTransactSession`, manual partitioning and the admin API in one module.

## Tests (one per invariant)

Test-first; look at RED for every test. Integration tests need `CHAT_KAFKA`; without it they
`t.Skip` with an explicit "CHAT_KAFKA not set" message (the silent-skip gotcha). Each run uses
its own topic prefix, so tests never touch demo topics.

| Invariant | Test |
|---|---|
| Pump publishes one partition's rows in `(conv_id, seq)` order | unit, fake producer |
| Pump never skips past a failed row; retries the remainder with backoff | unit |
| Rows are deleted only after a successful txn commit | unit + integration |
| Key round-trips; record lands in partition `conv_id % 16` | unit + integration |
| Crash after commit, before DELETE → republished, client view still shows the message once | integration (`--chaos-crash-after-publish`) |
| Old owner is fenced (`ProducerFenced`) after a new pump initialises the same id | integration |
| Kafka-mode SEND → DELIVER reaches the recipient via the consumer | integration |
| Outage errors block and retry; poison goes to DLQ with the four headers; redrive delivers it | unit (classification) + integration |
| `lastSeq` skips repeats | unit |
| Counter totals exact after kill mid-stream; republished records not double-counted | integration |
| `--bus=direct` unchanged | existing suite passes |

Plus `go vet ./...` and a fresh review before merge.

## Break-it drills

| # | Do | Expect | Proves |
|---|---|---|---|
| 1 | Kill one broker | Sends continue; ISR of each partition shrinks to 2 | RF=3 / min ISR 2 |
| 2 | Kill one broker, produce to `drill.isr3` | Instant `NOT_ENOUGH_REPLICAS` | acks=all + min ISR |
| 3 | Kill two brokers, keep sending | Senders get ACKs; pump logs `REQUEST_TIMED_OUT`; outbox grows. Restart → backlog drains in order | Outbox decouples commit from the bus; quorum loss freezes ISR changes |
| 4 | Core with `--chaos-crash-after-publish` | Duplicate record in the topic; client shows the message once | Dual-write gap + idempotent consumer |
| 5 | `kill -STOP` a core past its lease, then `-CONT` | Its pump logs `ProducerFenced` | Producer epoch fencing |
| 6 | Kill a core | `chat-delivery` rebalances to the survivor; no message lost | Consumer groups |
| 7 | `bin/chat kafka poison [conv]` (default conv 17: no members, partition 1 like conv 1) | Record in DLQ with headers; conv 1 on the same partition keeps flowing; `dlq redrive` delivers it once conv 17 has a member | Poison vs outage. Conv 17 shares p1 with conv 1, so the drill shows the partition is not blocked (plan clarification 3) |
| 8 | Send many messages, watch `conv.stats` in kafka-ui | Older values per key disappear after ~1 min | Compaction |
| 9 | Reset `chat-stats` to earliest | Counts rebuild; anything past retention is missing | Log vs source of truth |

## Documentation deliverables

Written after the code works, from real code and real demo output.

- Repo: `SRC/learning/chat/ZL-M5.md`, `SYSTEM-MAP.md` (new components, flows, tech rows), README
  "How to read the source", HANDOFF. Every function gets a teaching comment (repo rule).
- One published Artifact, **"Chat Kafka Guide"** (English, diagrams legible in light and dark):
  1. Big picture: diagram of commit → outbox → pump → Kafka → three consumers, with the guarantee at each arrow
  2. Tech explained: partition, replication/ISR, acks, idempotent producer, transactional id + epoch, consumer group + rebalance, offsets, `read_committed`, compaction, DLQ, each linked to the code line using it
  3. How to run: from an empty machine to a working kafka-mode demo
  4. Break-it labs: the 9 drills with command, expected output, why
  5. How to read the source: reading order and what each file owns
  6. How to code-review Kafka code: checklist (offset after side effect, per-key order, idempotent consumer, fencing, outage vs poison, configs that silently lose data) with good/bad examples from this code
  7. Limits vs real Chat

## Known limits

- Kafka down pauses live delivery: senders get ACKs, recipients see nothing until Kafka returns or
  they reconnect and SYNC (inbox pointers are bumped by the consumer, so they lag too).
- Partition count is fixed at 16. Changing it breaks the sequencer ↔ Kafka mapping and per-conv order.
- One producer client per owned partition (up to 16 per core): fine here, wasteful at scale.
- `lastSeq` is in memory; after a rebalance a few repeats reach `Deliver` (harmless).
- No schema registry: JSON + `v` header. No TLS/SASL. Single `chat stats` instance is the norm (a
  second one works and shares partitions).
- Receipts and typing indicators stay off Kafka.
