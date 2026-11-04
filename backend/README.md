# backend

New here? Start with the [onboarding and code map](docs/ONBOARDING.md), then run the demos below.

A small Go copy of Zalo's chat backend, built so you can **read** the architecture from the
artifact "Zalo Desktop — Bản đồ hệ thống" (https://claude.ai/artifact/HJhBq3nNzJXKMbkaSpPgQF)
and **break** it on your laptop. Learning sandbox: local only. Auth and end-to-end encryption (ZL-M7) and TLS (ZL-M8) exist,
all opt-in (see "Security (ZL-M7)").

DeskFlow (`SRC/deskflow`) will be the desktop client for this backend, playing the role of Zalo PC.

```
zcli / DeskFlow ══TCP frames══▶ cs (Connection Server) ──HTTP──▶ core (Router → Sequencer → Postgres)
        ▲                          ▲                                      │
        └──────── DELIVER ─────────┴── Redis pub/sub "cs:<node>" ◀── Fan-out ──▶ Redis inbox / cursors
```

## Run it (2 minutes)

```bash
scripts/demo.sh up        # Docker Postgres:55432 + Redis:56379, then core-1 core-2 cs-1 cs-2
bin/zalo cli --user alice --device phone --cs 127.0.0.1:7001
bin/zalo cli --user bob   --device pc    --cs 127.0.0.1:7002,127.0.0.1:7001
# in alice:  send 1 hello bob
scripts/demo.sh status    # nodes + which core owns each of the 16 partitions
scripts/demo.sh down      # keeps data; `docker compose down -v` wipes it
```

Users and conversations are seeded: **conv 1** = alice, bob · **conv 2** = alice, bob, carol.
CLI commands: `send <conv> <text>`, `file <conv> <path> [caption]`, `recall <conv> <seq>`, `burst <conv> <n>`, `resend`, `read <conv>`, `sync <conv>`, `inbox`, `e2ee <conv>`, `verify <user> [ok]`, `quit`.
CLI flags: `--window N` (in-flight messages per conversation, default 8) and `--lag 60ms` (simulated mobile latency).
Every role reads `ZALO_PG`, `ZALO_REDIS` and `ZALO_REDIS_DB` (default 0; tests use 1, the e2e suite 2).
Each device's sync cursors **and unsent outbox** are saved in `~/.backend/<user>-<device>.json` (fsynced, mode 0600
since ZL-M7), its E2EE keys in `<user>-<device>.keys.json`. Delete both to act as a brand-new device.

## Three demos ("break it")

| # | Do this | You should see | Idea it proves |
|---|---|---|---|
| 1 | alice: `send 1 hi`, then `resend` | Both ACKs show the **same** `#seq`. bob shows it once (the retry re-runs fan-out, and his client drops the duplicate seq) | Idempotency key + durable dedupe + idempotent fan-out |
| 2 | bob on cs-2 (`--cs 127.0.0.1:7002,127.0.0.1:7001`). `scripts/demo.sh kill cs-2`, alice sends 3 messages | bob: "disconnected … retry", "connected to cs-1", then the 3 messages arrive through INBOX → SYNC | The registry is only a hint; the Log is the truth; SYNC repairs gaps |
| 3 | `scripts/demo.sh status`, then `kill` the core that owns partition 2, and send in conv 2 straight away | `! error retry`, an automatic retry, then `✓ sent`. `status` shows the other core holding it with a **higher epoch** | Single owner per partition, lease + fencing, safe retries |

**Demo 4, quit mid-failover:** kill the owner of conv 2, then `send 2 A`, `send 2 B`, `quit` at once. Start the same user/device again: both messages are sent from the saved outbox and commit as A then B.

**Demo 5, crash between ACK and fan-out (server outbox):** `scripts/demo.sh chaos core-1` and
`chaos core-2` restart both cores in a mode that ACKs but never fans out. alice gets ✓, and bob
still gets the message about **0.5–0.6s** later: each core polls the durable outbox every
100ms and delivers rows at least 500ms old. The age threshold gives the fast path time to finish.
The optional LISTEN/NOTIFY lab remains, but running cores skip per-message notifications because
Postgres serializes notifying commits on a global lock. `grep sweeper .run/core-*.log` shows it. Run `stop` then `start` on both cores to go
back to normal.

**Demo 6, pipelining:** `bin/zalo cli --user alice --device phone --cs 127.0.0.1:7001 --lag 60ms --window 1`,
then `burst 1 20`. Do the same with `--window 8`. On this machine: **1.44s vs 234ms**. To check
the order, run `docker compose exec postgres psql -U zalo -c "select seq, dev_seq from messages where conv_id=1 order by seq"`.
`dev_seq` rises by 1 with `seq`, even if you `kill` the owner core mid-burst.

**Demo 7, files go around the socket (ZL-M3):** in alice, `file 1 ~/some-video.mp4 look`. bob sees
`📎 some-video.mp4 (… bytes, video/mp4) media_id=…`. The chat frame only carried that reference; the bytes
went over HTTP in 512 KiB chunks. Fetch a slice the way a video player seeks:
`curl -D - -H 'X-Zalo-User: bob' -H 'X-Zalo-Device: pc' -H 'Range: bytes=0-99' http://127.0.0.1:8001/media/<id>`
→ `206` and `Content-Range: bytes 0-99/…`, from either core. As `carol` (not in conv 1) it's `404`. Run
`file` again with the same path: no chunk is re-sent (same sha256 → same upload, already complete). A local
upload is too fast to interrupt by hand, so the "crash mid-upload, resume" case is pinned by
`TestUploadResumes` in `internal/cli/upload_test.go` instead.

**Demo 8, recall (ZL-M4):** alice `send 1 oops`; bob sees it. alice `recall 1 <seq>` (the seq from her ✓). bob sees
`[conv 1 #N] alice@phone: ↩ recalled #<seq>`. Start a fresh bob device (`--device tablet`) and `sync 1`: the original shows
as `(message recalled)` and the text is never sent to it, because the owner core blanks the row in the same transaction as the recall.
zcli always speaks protocol v2; to see the v1 path (the CS rewrites a recall as text for an old client) run
`go test -p 1 -run V1Sees -v ./internal/cs/`.

**Demo 9, receipts (ZL-M4):** in conv 2, alice `send 2 hi all`. bob's terminal receives it and about 0.5s later alice sees
`✓✓ conv 2: bob has #N, read #0`. bob `read 2` → alice sees `✓✓ conv 2: bob has #N, read #N`. alice also sees `✓✓ conv 2: carol has #N, read #0`. carol, who sent nothing,
sees no receipts: a RECEIPT goes only to the senders of the messages a cursor newly covers.

Try `stop` (SIGTERM) instead of `kill` in demo 3: the lease is released immediately and the
"retry" window disappears. That gap is what a lease TTL costs you.

**Demo 11, circuit breaker (ZL-M6):** `scripts/demo.sh freeze core-2` (SIGSTOP: the socket accepts, nothing answers),
then `burst 1 20` in alice. The first few sends that cs-1 routes to core-2 wait for its 5s timeout; after 3 of them
the breaker opens and every send goes straight to core-1 (`breaker_open` on `curl -s 127.0.0.1:9101/debug/vars`
counts the skips). Every 2s one probe tries core-2 again. `thaw core-2`: the next probe succeeds and traffic is
shared again.

**Demo 12, membership cache (ZL-M6):** carol is not in conv 1, so her `sync 1` gets `! error forbidden`. Run
`docker compose exec postgres psql -U zalo -c "insert into conv_members values (1,'carol')"`: her next `sync 1` works
and she receives conv 1's next message at once. The cores cache membership, and a trigger's `pg_notify` told them.
`delete from conv_members where conv_id=1 and user_id='carol'` stops her deliveries the same way.

**Demo 13, rate limit (ZL-M6):** in alice, `burst 1 200`. The first 40 go at once, then the CS answers
`! error rate_limited` and zcli goes back and resends after exactly the `retry_after_ms` it was given. All 200 commit,
in order (check `dev_seq` with the psql query from demo 6), at about 20 per second. `rate_limited` on cs-1's
`/debug/vars` counts the refusals. If nothing is refused, your cores are slower than 50ms per send: the CS takes a
device's SENDs one at a time, core call included, so it can't take tokens faster than the core answers. Restart the CS
with a lower limit (`--send-rate 5 --send-burst 5`) to see it.

**Demo 10, fair share (ZL-M6):** after demo 3, `scripts/demo.sh start` the core you killed and run `status`: within a
second or two "partitions per core" is back to **8 / 8** (until ZL-M6 the restarted core owned nothing until the other
one died). `scripts/demo.sh start core-3` → **6 / 5 / 5**, each moved partition with a higher epoch. `stop core-3` →
8 / 8 again at once (a graceful stop leaves the directory); `kill core-3` → 8 / 8 after the 3s TTL.

### Frames added in ZL-M4

| Type | Name | Direction | Payload |
|---|---|---|---|
| 14 | `DELIVERED` | client → CS | `{conv_id, up_to_seq}`, no reply |
| 15 | `RECEIPT` | CS → client | `{conv_id, user, delivered_seq, read_seq}` |

`SYNC_RESULT` also carries `receipts: [{user, delivered_seq, read_seq}]` (a snapshot of the other members, on the final page). `ERROR` gains the final code `not_allowed`. HELLO `v` is now 2; the CS accepts 1 and 2.

### Frame changes in ZL-M6

All additive: a field old clients don't know is ignored, and no v1 socket (DeskFlow) ever sees a new code.

| Frame | Field | Meaning |
|---|---|---|
| `ERROR` | `conv_id` | Set when a SYNC failed (still **no `ref`**: `ref` only ever names a failed SEND, which is how DeskFlow tells the two apart). zcli clears that conversation's SYNC-in-flight flag and, on `retry`, asks again after a backoff. |
| `ERROR` | code `rate_limited` + `retry_after_ms` | v2 only: this device sends faster than its per-device limit (20/s, burst 40); nothing was committed, resend after the wait. **A v1 socket gets plain `retry` instead** (`cs/compat.go` `errorForV1`), because a v1 client treats any code but `retry` as final. |
| `SYNC_RESULT` | `more` | The page was cut: ask again from its last seq. A page is bounded by **200 rows and 512 KiB** encoded (`proto.SyncPageBytes`), so a short page can still be cut. A v1 client that ignores `more` keeps asking while INBOX's `last_seq` is ahead of its cursor. |

## Kafka mode (ZL-M5)

With `--bus=kafka`, every committed message (recalls included) goes outbox → pump → Kafka topic
`msg.committed` → the `zalo-delivery` consumer group → the unchanged `Fanout.Deliver`. A counter
(`zalo stats`) and a replay tool read the same topic. `--bus=direct` (the default) is exactly ZL-M4.
Postgres stays the source of truth: the ACK still means "committed in Postgres", and Kafka only
replaces the hop between "committed" and "delivered".

```bash
scripts/demo.sh up --bus=kafka   # Postgres, Redis, 3 Kafka brokers (:59092-59094), kafka-ui (:58080),
                                 # `zalo kafka init`, core-1 core-2 (--bus kafka), zalo stats, cs-1 cs-2
bin/zalo cli --user alice --device phone --cs 127.0.0.1:7001
bin/zalo cli --user bob   --device pc    --cs 127.0.0.1:7002,127.0.0.1:7001
# in alice:  send 1 hello via kafka
bin/zalo kafka status            # brokers, leader/replicas/ISR per partition, group lag, DLQ size, outbox backlog
scripts/demo.sh logs stats       # conv 1: 1 messages, 0 recalls, last seq 85
open http://localhost:58080      # kafka-ui: topics, messages + headers, consumer groups
```

Other commands: `bin/zalo kafka poison [conv]`, `bin/zalo kafka dlq redrive`,
`bin/zalo kafka replay --conv 1 [--since 10m] [--deliver]`, `scripts/demo.sh broker kill|start kafka-N`,
`scripts/demo.sh freeze|thaw <node>`, `scripts/demo.sh chaos-publish <core>`.

`docker compose down` wipes Kafka (the brokers have no volume): run `bin/zalo kafka init` again
after it. `scripts/demo.sh down` only stops the containers and keeps the data.

**Warning: a record typed into kafka-ui (or the console producer) lands in a different partition.**
Our key is the conv id as 8 big-endian bytes and the pump sets the partition itself
(`conv_id % 16`). A tool that hashes a text key with Kafka's default murmur2 partitioner picks some
other partition, outside the per-conversation order. Such a record is also usually parked in the DLQ
as poison (no `v` header, or a key that isn't 8 bytes; see `bus.Decode`). Use `bin/zalo kafka poison`
to inject test records. It refuses a conversation that has members, since its fake message from
"mallory" would reach real devices.

### Switching modes

- **kafka → direct is only safe once Kafka is drained.** A record the pump already published
  (its outbox row is deleted) but `zalo-delivery` hasn't handled yet is never delivered by a
  direct-mode core, because direct mode never reads Kafka. Recipients' inbox pointers aren't bumped
  either, so SYNC/INBOX won't surface the message until the next message in that conversation, or
  until kafka mode comes back. Procedure: stop sending, wait until `bin/zalo kafka status` shows
  `outbox rows waiting: 0` and a `zalo-delivery` lag of at most one per partition (16 in total:
  each partition's last commit marker, which consumers never see), then restart the last core in
  direct mode.
- **`docker compose down` with lag has the same risk**: it wipes the brokers (no volume), records
  not yet delivered included. Drain first, as above.
- **direct → kafka is safe.** Leftover outbox rows, even ones the sweeper backed off, are published
  by the pump.
- **Mixed mode (one core direct, one kafka) is refused at startup** (ZL-M6). Every core announces its bus
  mode in the `seq:cores` directory, and a core whose mode differs from a live one exits with
  "mixed bus modes are not supported". Before, it ran: delivery stayed safe (the direct core's sweeper
  delivered and deleted rows of the kafka core's partitions, duplicates only), but those messages never
  reached Kafka and the counter and replay came out short. To switch, stop every core first, as above.
- **Other startup guards (ZL-M6):** a second core or CS with a `--node` name already live elsewhere refuses to
  start (cores check `seq:cores`, a CS checks `PUBSUB NUMSUB cs:<node>`); `--chaos-skip-fanout` only runs in
  direct mode and `--chaos-crash-after-publish` only in kafka mode; a core refuses a database whose
  `partition_epoch` row count differs from `sequencer.Partitions`. Running cores skip per-message outbox `pg_notify`: direct mode polls the
  durable rows every 100ms, while Kafka mode runs its pumps. Membership invalidations still use NOTIFY.

### The nine Kafka drills

Real output for each one is in `.run/drills.md` (gitignored) and the "Zalo Kafka Guide" artifact.

| # | Do | You should see | Proves |
|---|---|---|---|
| 1 | `scripts/demo.sh broker kill kafka-2`, then send | `brokers alive: [1 3]`; every partition `isr` shrinks to 2; sends keep working. The first delivery after the kill took 5-20s (clients reconnect), later ones ~0.5s | Replication factor 3 + `min.insync.replicas` 2 survive one broker loss |
| 2 | With kafka-2 still dead: `(echo x; sleep 8) \| docker compose exec -T kafka-1 /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server localhost:9092 --topic drill.isr3 --producer-property acks=all` | `NOT_ENOUGH_REPLICAS` three times, then `NotEnoughReplicasException` in under a second. After `broker start kafka-2`, the same command works | `acks=all` + min ISR is checked at write time: the broker refuses a write it can't make durable |
| 3 | `broker kill kafka-2` and `kafka-3`, send 5 messages | 5 × `✓ sent`, bob gets nothing; pump logs `records have timed out before they were able to be produced`, then `unable to initialize a producer ID`; `outbox rows waiting: 5`; `kafka status` still claims `brokers alive: [1 2 3]`. Start both: bob gets #88-#92 in order ~29s later | The outbox decouples "committed" from "published"; quorum loss freezes metadata. Afterwards check `docker compose exec kafka-1 /opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --replication`: Kafka 4.1 sometimes leaves the broker that survived alone at LogEndOffset -1, serving stale metadata (new topics look missing) until you `docker compose restart kafka-1` (ZL-M6 e2e finding) |
| 4 | `scripts/demo.sh chaos-publish <owner of p1>`, then send in conv 1 | `chaos: exiting after a Kafka commit, before DELETE`; the other core republishes; the same seq sits at two offsets of `msg.committed` p1; bob shows it once; the counter +1. Bob got it 47s later (the dead core kept p1 in the group until the ~45s session timeout) | Dual-write gap + idempotent consumers |
| 5 | `burst 1 200`, then `scripts/demo.sh freeze <owner>`; `sleep 6`; `thaw <owner>` | Usually `lease lost` × 16. On the 3rd try: `pump: ProducerFenced, a newer owner of this partition took over partition=1 epoch=33`. 600 messages, no gap, no duplicate; 6 aborted records visible only with `read_uncommitted` | Producer epoch fencing. Deterministic version: `go test -run TestOldOwnerIsFenced -v ./internal/bus/` |
| 6 | `scripts/demo.sh kill core-2`, send in conv 1 and 2 | The group keeps 2 members for ~45s, then 1 member owns all 16 partitions; both messages arrive 45s after the kill, nothing lost | Consumer groups; failover time = session timeout (a graceful `stop` hands over at once) |
| 7 | `bin/zalo kafka poison` (conv 17: no members, same partition as conv 1), then send in conv 1 | `delivery: poison record parked in the DLQ … reason="conversation 17 has no members"`; conv 1 keeps flowing; `dlq records: 1`. Add a member (`insert into conv_members values (17,'bob')`), `bin/zalo kafka dlq redrive` → `redrove 1 record(s)`, bob gets it; a second redrive → `redrove 0 record(s)`. To run it again, first `delete from conv_members where conv_id = 17` (poison refuses a conversation with members) | Poison vs outage: one bad record must not stop a partition |
| 8 | `burst 1 200` a few times, watch `conv.stats` p1 | 602 records stay until one more write rolls the active segment (`segment.ms` 60s); then the cleaner runs and p1 drops to 3 records, offsets not renumbered | Compaction keeps the newest value per key, in closed segments only |
| 9 | `scripts/demo.sh stop stats`; `docker compose exec kafka-1 /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --group zalo-stats --reset-offsets --to-earliest --topic msg.committed --execute`; `start stats` | No new stats line: totals stay at 1212 after re-reading 1561 records; the next message makes it 1213 | Restore + the `seq <= last_seq` skip absorb a full replay. The counter is only as complete as the log (7-day retention) |

## Operating it (ZL-M6)

Every core serves, on its own port (8001, 8002, 8003), and every CS on its `--admin` port (demo: 9101, 9102):

| Endpoint | Answers | Use it for |
|---|---|---|
| `GET /healthz` | 200 while the process runs | Liveness: restart the process if this fails |
| `GET /readyz` | 200, or 503 with the failing dependency: `{"ok":false,"postgres":"ok","redis":"dial tcp …"}` | Readiness: send traffic only when 200. Core: Postgres, Redis (+ Kafka in kafka mode). CS: Redis and its delivery subscription |
| `GET /debug/vars` | JSON counters (`internal/metrics`) | `sends` by result, `fanout_inflight`, `fanout_ms_sum`/`fanout_count`, `fanout_spilled`, `partitions_owned`, `outbox_size`, `sync_pages_cut`, `pump_retries`, `delivery_retries`, `cs_sessions`, `cs_outbox_full`, `cs_maxconns_rejects`, `cs_resubscribes`, `breaker_open`, `rate_limited` |
| `/debug/pprof/` | The Go profiler | `go tool pprof http://127.0.0.1:8001/debug/pprof/profile` |
| ZL-M7 vars | `ack_ms` (CS) and `send_ms` (core) histograms with `le`, `p50_ms`, `p99_ms`; `pg_pool`; `runtime`; `members_loads`; `retry_budget_exhausted` | `bin/zalo slo --url http://127.0.0.1:9101 --window 30s` → SLI, burn rate, PAGE/TICKET/ok |

`scripts/demo.sh status` prints each node's `/readyz`. Try `docker compose pause redis`, then `status`: every node is
up but not ready, and the body names Redis. `docker compose unpause redis` and they recover. Every log line carries
`node=` and `role=`.

## Security (ZL-M7)

ZL-M7 applied the security chapter of the CS-fundamentals handbook (`SRC/learning/zalo/HANDBOOK-CHECKLIST.md`). Three
independent layers, each off by default so the demos and DeskFlow behave exactly as before:

**1. Authentication** (`internal/auth`). Set `ZALO_AUTH_SECRET` on every core and CS. Then:

```bash
export ZALO_AUTH_SECRET=change-me-32-bytes-of-randomness!
scripts/demo.sh up
bin/zalo cli --user alice --device phone --token "$(bin/zalo token --user alice --device phone)"
bin/zalo cli --user bob --device pc                       # no token: "bad HELLO", socket closed
curl -H 'X-Zalo-User: alice' -H 'X-Zalo-Device: x' 127.0.0.1:8001/media/<id>   # 401: the header is ignored
```

The CS verifies the device token (an HS256 JWT: alg pinned, signature, exp, iss, aud, then user AND device must match
HELLO) and signs every core call (`X-Zalo-Sig`, HMAC over identity + method + path + time, 30s window); the core refuses
unsigned calls, a forwarding core re-signs. `/media` and `/keys` take the identity from `Authorization: Bearer <token>`.

**2. End-to-end encryption** (`internal/e2ee`, `internal/keys`, `internal/cli/crypto.go`; design: `SRC/learning/zalo/E2EE.md`).

```bash
# alice:  e2ee 1               → conv 1 is end-to-end encrypted from the next seq on
# alice:  send 1 only bob can read this
# bob sees: [conv 1 #5] alice@phone: 🔒 only bob can read this
psql postgres://zalo:zalo@localhost:55432/zalo -c "SELECT seq, body, length(sealed) FROM messages WHERE conv_id=1"
# alice:  verify bob           → a 60-digit safety number; compare out of band, then `verify bob ok`
# DeskFlow (protocol v1) in conv 1 sees "(encrypted message: update your app to read it)" at the right seq
```

X3DH + Double Ratchet between devices carry Sender Keys; content is encrypted once per message with the sender's sender
key, so the Log still stores each message once. Files are encrypted before upload (64 KiB STREAM segments); the key, real
name and type travel inside the sealed message. The server keeps routing, ordering, dedupe, receipts and recall, and
can read none of the content (`TestServerNeverSeesPlaintext` scans Postgres, Redis and the pub/sub payload for a canary).

**TLS on the client socket** (ZL-M8, `internal/tlsx`): `bin/zalo cert` writes a self-signed certificate; start a CS with
`--tls-cert .run/tls/cert.pem --tls-key .run/tls/key.pem` and zcli with `--tls-ca .run/tls/cert.pem`. TLS 1.3 only; a
plain client is refused; the frames are unchanged because framing sits above the transport. TLS protects the network
hop (metadata, tokens, receipts too); E2EE protects content from the server.

**3. Tamper-evident audit log** (`internal/store/audit.go`). Every recall and every media read (refusals included) is
appended to `audit_log`, hash-chained (`hash = sha256(prev_hash ‖ record)`) and append-only by trigger.

```bash
bin/zalo audit tail            # who did what to which object, never content
bin/zalo audit verify          # ok: N rows, head <hash>   (copy the head somewhere the DB admin can't write)
```

Also from the handbook, outside security: SIGTERM now fails `/readyz` for `--drain-delay` (1s) before shutting down;
`--pg-max-conns` and `pg_pool` / `runtime` / `members_loads` on `/debug/vars`; single-flight on the membership cache;
the core directory scored by Redis' clock. Each has a test named in the reading order below (rows 30–37).

## Distributed-systems lab (ZL-M8)

Four larger pieces from the handbook, each opt-in and each with a test that pins its failure scenario:

```bash
docker compose --profile replica up -d --wait     # a read replica of Postgres, applying WAL 2s late
bin/zalo core ... --pg-replica postgres://zalo:zalo@localhost:55433/zalo   # SYNC pages from it
docker compose --profile etcd up -d --wait        # etcd (Raft) for partition leases
bin/zalo core ... --lease etcd                    # epochs = 2^40 + etcd revision
scripts/k8s.sh up && scripts/k8s.sh drill && scripts/k8s.sh down   # kind: rolling restarts under load
```

- **Media saga** (`store/jobs.go`, `media/process.go`): `complete` starts a job in the same transaction; every core's
  worker runs scan → preview → done, each step committed with the next. A file carrying the EICAR test string fails
  the scan for good and is **compensated**: preview deleted, original quarantined (`state = rejected`, never served or
  attachable), audit row. A crash between a step's effect and its commit just reruns the step (idempotent).
- **Read replica + read-your-writes** (`router.syncRange`): pages come from the replica; when a short page stops
  below the primary's last seq (the replica is behind), that page is re-read from the primary, so a client always
  finds the message it was just ACKed for. `sync_from_replica` / `sync_primary_fallback` on `/debug/vars`.
- **etcd leases** (`sequencer/etcd.go`): the same fair-share and fencing logic over a Raft store. The epoch is the
  key's create revision (linearizable, never resets), offset by 2^40 so it is above every Redis-era epoch. A frozen
  core's etcd lease expires, its keys vanish, a peer takes over with a higher epoch, and Postgres fences the zombie
  (`TestEtcdPausedOwnerIsFenced`).
- **Kubernetes** (`deploy/k8s/zalo.yaml`, `scripts/k8s.sh`): cores as a StatefulSet (stable names for `--node` and
  forwarding), CS as a Deployment, readiness on `/readyz`, liveness on `/healthz`, PDBs, `terminationGracePeriodSeconds`
  above the drain. The drill rolling-restarts every core and CS under `zalo load`: 3,600 sent, 3,600 ACKed, **0 lost**,
  5 repaired by SYNC, 11 reconnects. A private kubeconfig in `.run/`, never yours.

## Load and stress test

The demos and drills are the **functional** tests: does each feature do the right thing, including under failure. `zalo
load` is the **non-functional** one: how fast, how much, and whether it stays correct while busy.

```bash
scripts/demo.sh up                                   # or --bus=kafka
bin/zalo load                                        # steps 50,100,200,400,800,1600 msg/s, 20s each, stop at the first failure
bin/zalo load --steps 300,500,700,900 --keep-going   # measure every step even after one fails
bin/zalo load --conv-size 5                          # groups of 5: each message is delivered 4 times
```

Each simulated user is a real v2 socket on a CS (HELLO, PINGs, reconnects, zcli's own backoff on `retry`). The run
seeds fresh conversations (ids from 1,000,000,000 up, in the demo database), ramps the target rate step by step, and
judges each step against an SLO: ACK p99 ≤ 500ms, DELIVER p99 ≤ 1s, ≤ 1% errors, no backlog. The **knee** is the
highest step that passed. Then it checks correctness: every ACKed message must reach every other member (live, or by
SYNC like a real client repairs a gap) and be in the Postgres Log. The report is printed and saved to `.run/load-*.json`.

Three things in `internal/load` matter more than the numbers:

- **Open loop.** Sends are scheduled at the target rate whether or not the server keeps up, and latency counts from
  when a send was *due*. A tester that waits for each ACK before sending the next slows down with the server and never
  sees its stalls ("coordinated omission").
- **The tester must back off like a client.** The first version resent 50ms after every `retry`. Once the cluster
  slowed down, 640 devices turned each refused send into twenty more and hit their own rate limit 320,000 times in one
  step: it measured its own retry storm. With zcli's 1s, 2s, 4s… jittered backoff the same step had 0 errors.
- **Speed that loses messages is not a pass.** A step can meet the SLO and the run still fails if anything ACKed is
  missing afterwards.

**What one laptop does** (8-core Mac, 16 GB, Docker VM 8 CPU / 7.7 GB; 2 cores, 2 CS; 1-1 chats; load generator on the
same machine):

| Mode | Knee (3 runs) | What gives first | Correctness |
|---|---|---|---|
| `--bus=direct` | 800, 700, 400 msg/s | Tail latency, not throughput: most steps ACK the full target up to 700-800/s, but p99 jumps run to run | 198,000 messages, 0 lost |
| `--bus=kafka` | none (300 msg/s already fails on delivery) | Delivery p99 10s at 300/s (outbox → pump → Kafka → consumer lags); above ~500/s ACK throughput *falls* (582 → 356 → 89 → 0/s) | 104,000 in the Log, 0 lost; 86 still unACKed after a 60s drain |

Why, as far as measured (`pg_stat_activity` and `pg_locks` sampled during the runs):

- **Earlier direct mode serialized every commit on one lock.** `store.Append` sent a `pg_notify` per message so the sweeper
  woke up early. Every notifying transaction takes Postgres' single notification-queue lock (`AccessExclusiveLock` on
  `object pg_database 0`) at commit and holds it through its WAL flush, so commits on all 16 partitions take turns.
  It was the top wait by far: 1,310 samples, against 301 for `WalSync`. Running cores now skip it
  (`SkipNotify`) and direct recovery uses a 100ms poll with a 500ms row-age threshold. The store
  retains the transactional-notification path for the teaching lab; fast fan-out and durable outbox
  writes remain unchanged. Fresh measurements are in `docs/qa/QA-RECOVERY-2026-10-24.md`.
- **Kafka mode collapses under overload.** At 700 msg/s, `INSERT INTO outbox` waited on a *table* lock, and many
  transactions sat open waiting on the app (`ClientRead`) while holding their partition's `partition_epoch` row.
  The outbox gets heavy insert/delete churn (19 autovacuums, 12,839 dead rows against 84 live ones in one session). An
  autovacuum truncating the table is a likely holder of that table lock; that is a guess the samples didn't prove.

Exercises: compare the optional notification path with polling (commit contention versus recovery latency); count the round
trips one `Append` makes while it holds the `partition_epoch` row lock; set `autovacuum_vacuum_truncate = off` on
`outbox` and rerun kafka mode.

Direct cores also batch successful fast-path outbox cleanup: in steady state, flush at 128 hints
or every 10ms, with a 1,024-hint queue and synchronous overflow fallback. This reduces extra cleanup
commits; a failed batch leaves durable rows for the sweeper. Shutdown drains all remaining accepted
hints in one delete, so its final batch can exceed the steady-state limit of 128.
The SEND transaction and commit-before-ACK are unchanged.

The load report records wall/monotonic drift. A discrepancy over one second (for example host
sleep while encoded delivery timestamps keep aging) invalidates the timing window, clears the
reported knee, and exits nonzero. Keep the saved report as diagnostic evidence, not a capacity pass.

Laptop numbers are noisy: the same step passed in one run and failed in the next. Compare runs, not single numbers,
and pause what you don't use (`docker compose pause kafka-1 kafka-2 kafka-3 kafka-ui` for a direct-mode run; Kafka's own
background work took up to 2 CPUs while idle).

## A day in the life (`zalo sim`)

`zalo load` asks how fast the cluster can go. `zalo sim` asks whether it is a good app for 1000 people. Each simulated
person is a real v2 socket with the client state a chat app keeps (a cursor per conversation, gap detection that
SYNCs, dedupe, zcli's resend backoff). They live in a social graph rather than one conversation each: 3 000 1-1 chats,
100 small groups, 10 work groups of 20-50, and one group of 200. Twenty of them can be real DeskFlow chat runtimes.

```bash
scripts/demo.sh up && docker compose pause kafka-1 kafka-2 kafka-3 kafka-ui   # direct mode; idle Kafka costs CPUs
bin/zalo sim --users 1000 --deskflow 20                                        # ~6 min; report in .run/sim-*.json
bin/zalo sim --chaos "8s:kill cs-2,16s:start cs-2,30s:kill core-1,40s:start core-1"   # failures mid-peak
scripts/qa.sh                                                                  # every stage of docs/qa/QA-PLAN.md
```

The day runs as follows:
1. A 20s login storm.
2. Two minutes of steady traffic, one message per 20s per online person.
3. A one-minute peak at one per 5s. Halfway through it, 30% of all sockets drop at once.
4. A 30s cooldown.

Throughout, 5% of people per minute go offline for 5-40s and catch up through INBOX and SYNC. 60% read what arrives,
so the sender gets a RECEIPT; 1% recall a message; 1% send a 256 KiB file, and a fifth of its recipients open it with a
Range GET. The SLOs are on what a person feels. ACK p99 must be ≤ 300ms normally (500ms at peak) and a message must be
on an online screen within 500ms (1s at peak). Catch-up must be ≤ 2s and "seen" ≤ 1s, availability ≥ 99.9%. With no
budget at all: no ACK missing from the Log, no device missing a message after the drain, and no ERROR, panic or race
in any node's log.

What the first runs found, on one laptop (2 cores and 2 CS, 1000 users including 20 DeskFlow runtimes, direct mode):

| Run | Change | ACK p99 normal / peak | On screen p99 normal / peak | "Seen" p99 | Availability, lost |
|---|---|---|---|---|---|
| 1 | (as built) | 73s / 122s | 71s / 119s | 114s | 54%, 41 lost to every SYNC |
| 2 | receipts get their own bulkhead | 600ms / 529ms | 853ms / 550ms | 3.1s | 100%, 0 |
| 3 | core Postgres pool 8 → 24 | 27ms / 68ms | 29ms / 87ms | 87ms | 100%, 0 (every SLO passes) |

- **Receipts starved messages (run 1).** In a 200-member group one message brings back about 320 DELIVERED and READ.
  Each was a receipt job doing a `SendersIn` query, in the same 256-slot bulkhead and the same 8-connection pool as
  fan-out. SENDs waited for a connection past the CS's 5s timeout, the CS failed over, the breakers opened, and the
  outbox sweeper re-delivered whatever fan-out hadn't finished: a metastable collapse at only 180 messages/s.
- **The pool, not Postgres, was the limit (run 2).** A third of all acquires waited for one of pgx's default 8
  connections while Postgres sat at 34% CPU (`pg_pool` on `/debug/vars`). Cores now default to 24 (`corePoolDefault`).
- Two more fixes went in after run 3, each pinned by a test:
  - A socket's DELIVERED and READ no longer sit in front of its SENDs. The CS coalesces them per conversation and sends
    them from a per-socket flusher (`cs.queueCursor`).
  - The 320 receipt lookups for one group message are one query (`router.senderCache`).

## How to read the source

Read in **the order a message travels**. Each step is one small file, and every function has a
comment explaining what it does, why, and which artifact node or edge (①–⑭) it is.

| Step | File | Read it for | Ask yourself |
|---|---|---|---|
| 0 | `migrations/001_init.sql` | The 3 tables. `PRIMARY KEY (conv_id, seq)`, the dedupe index on `(sender_user, sender_device, client_msg_id)`, `partition_epoch` | Why is the message stored once, not once per member? |
| 1 | `internal/contract/proto/frame.go`, `messages.go`, `envelope.go` | How bytes on a TCP stream become messages; every frame type; the core → CS envelope and identity headers (moved here in ZL-M6, so the CS no longer links the store or pgx) | What happens if `MaxFrame` is removed? |
| 2 | `internal/cs/cs.go` → `handle`, `dispatch`, `call` (+ `internal/breaker`), `deliverLoop` | The socket lifecycle: HELLO → HELLO_OK queued → register → read loop → cleanup; a re-subscribed delivery channel closes every socket (ZL-M6) | Why is retrying `/send` on another core safe? Why must HELLO_OK be queued before `add`? Why does a silent Redis reconnect lose messages without that close? |
| 3 | `internal/cs/session.go` | The outbox: one writer per socket, never block, cut slow clients | Why not just make `enqueue` block? |
| 4 | `internal/registry/registry.go` | Who is on which CS: a hash with a TTL, plus compare-and-delete; HELLO `Register` claims, PING `Refresh` only keeps alive (ZL-M6) | Why must `Unregister` compare the node? What did a late PING from a dead socket do before `Refresh`? |
| 5 | `internal/router/router.go` → `handleSend`, `sequence`, `forward` | authorize → find the owner → local or forward → ACK → fan-out | Why ACK first and fan out in the background? |
| 6 | `internal/sequencer/sequencer.go` | seq in memory per conv, loaded from the Log, reset on error | Why is the cache "only a speed-up"? |
| 7 | `internal/sequencer/lease.go`, `peers.go` | Lua acquire/renew/release, epochs that only grow; the live-core directory `seq:cores` and fair-share `Tick` (shed above ceil, fill to floor, then one at a time), `TryAcquireWithinShare` (ZL-M6) | What if a core freezes for 5s and wakes up? Why is handing a partition over safe without any lock? What did the router's on-demand acquire do to a hand-off before it respected the share? |
| 8 | `internal/store/store.go` → `Append` | dedupe → fencing UPDATE → INSERT → COMMIT, in that order | Swap steps 1 and 2: what breaks? Why is `sender_user` in the dedupe key? |
| 9 | `internal/fanout/fanout.go` | members → one pipeline (every inbox pointer + every registry lookup + the sender's cursor) → group by CS node (`targetsByNode`) → one pipeline of PUBLISHes (ZL-M6) | 200 members on 3 CS nodes: how many PUBLISHes, and how many Redis round trips (before ZL-M6: ~600)? Why must a script inside a pipeline use EVAL, not EVALSHA? |
| 9b | `internal/store/store.go` → `ClaimStale`, `Listen`, then `internal/relay/relay.go` | Transactional outbox + bounded polling; optional NOTIFY lab (ZL-M2/M2b) | Why must the outbox row be in the SAME transaction as the message? Why keep polling if NOTIFY works? |
| 10 | `internal/inbox/inbox.go` | Pointers and cursors; the Lua `max` that is the read-receipt "CRDT" | Why doesn't a late READ 5 undo READ 10? |
| 11 | `internal/cli/state.go`, `cli.go` | Next/Duplicate/Gap, saved outbox, `send` → `pump` → `finish` window, `onSendFailed` → `goBack`, `requestSync` / `onSyncResult` | Why is the outbox saved *before* the socket write? Why can the client pipeline only because the server checks `dev_seq`? |
| 11b | `internal/cli/lag.go` | A latency simulator that keeps frame order | Why would a reordering simulator be useless? |
| 12 | `cmd/zalo/main.go`, `ops.go`; `internal/metrics` | Wiring and shutdown order; health, readiness and expvar counters (ZL-M6) | Why release leases *after* the HTTP server stops? Why must the lease loop NOT use the signal's context? Why are liveness and readiness two endpoints? |
| 13 | `internal/store/media.go` | Media rows: `CreateMedia` (content addressing), `MarkChunk`, `CanReadMedia`, `AttachmentFor` (ZL-M3) | Why is the sha256 index per owner, not global? Why must the sender be able to READ a file to attach it? |
| 14 | `internal/media/media.go` | The HTTP media service: chunk PUT (temp → fsync → rename → mark), status bitmap, `complete`, Range GET and its safety headers | Swap "rename" and "mark" in `handlePutChunk`: what does a crash do now? Why serve `text/html` as `application/octet-stream`? |
| 15 | `internal/cli/upload.go` | The client half: hash → POST → status → PUT only the missing chunks → complete; transient failures can use explicitly configured fallback cores | Why does running `Upload` again after any failure resume instead of restarting? |
| 16 | `internal/store/recall.go` + `store.Append` step 2b | Recall rules under a row lock (`lockRecallable`), then blanking the original in the same transaction (`blankRecalled`) (ZL-M4) | A recall's ACK is lost and it's retried: why does it get a duplicate ACK instead of `not_allowed`? |
| 17 | `internal/router/router.go` → `validSend`, `forward` | A recall carries no text or file; the owner's `not_allowed` survives forwarding | What would the client do if a forwarded refusal came back as `retry`? |
| 18 | `internal/cs/compat.go` + `cs.handle` / `deliverLoop` / `relay` | Protocol v1 and v2 on one CS: per-socket version, recall rewritten as text for v1, no RECEIPT for v1 | Why does the rewrite live in the CS and not in the core? |
| 19 | `internal/inbox/receipts.go`, `store.SendersIn` | Receipt cursors in `rcpt:{conv}` (Lua max that returns the old value) and "who sent (old, new]?" | Why is the receipt hash keyed by conversation when every other inbox key is keyed by user? |
| 20 | `internal/router/router.go` → `cursorRequest`, `moveReceipts`, `notifyReceipt`, `handleSync`; `fanout.DeliverReceipt` | Clamp → merge → 204 → background RECEIPT to senders only; snapshot on the final SYNC page | 500 members, carol reads: how many RECEIPT frames, to whom? |
| 20c | `migrations/001_init.sql` (trigger) → `internal/members/members.go` | Membership through a cache, invalidated by NOTIFY, backstopped by a TTL (ZL-M6) | Why drop the WHOLE cache on reconnect? Why must a load that overlapped an invalidation not be stored? |
| 20b | `internal/router/router.go` → `pageByBytes`; `internal/cs/sync_test.go` | A SYNC page is cut by encoded bytes as well as rows, measured with the encoder the CS writes with (ZL-M6) | 200 bodies of 4000 `"`: why did this lock every member out of the conversation, and why must a page never be empty? |
| 21 | `internal/cli/cli.go` → `render`, `scheduleDelivered`, `command` "recall" | The client side: debounced DELIVERED, recall display, receipt lines | Why one DELIVERED per burst, carrying the cursor at fire time? |
| 22 | `internal/bus/topics.go`, `read.go` | Topic names + prefix, the 8-byte key, `Record`/`Decode` (every decode failure is a `PoisonError`), `Init`; `Bounds` and `ReadTo` (ZL-M5) | Why does `ReadTo` fail after 2s of silence instead of returning what it read, and why can compaction never remove the record at `to-1`? |
| 23 | `internal/bus/pump.go` → `Once`, `Run` | One partition's outbox → one Kafka transaction → DELETE; retry the same rows, never skip | Why would skipping one failed row reorder a conversation? |
| 24 | `internal/bus/producer.go` → `Publish`, `resetAfterFailure` | Transactional id `zalo-relay-p{p}`, `acks=all`; cleanup on its own context; a fence found during cleanup stops the pump | Why must a fenced producer never rebuild its client? |
| 25 | `internal/bus/pumps.go` → `Tick`, `wasFenced` | One pump per partition this core holds the lease for; fenced cool-down of 4s | What goes wrong if the "fenced under this epoch" rule never expires? |
| 26 | `internal/bus/delivery.go` → `handle`, `try`, `DeadLetter` | Per-record handling: skip repeats, outage = retry forever, poison = DLQ with four headers | Why is "conversation has no members" poison while "Postgres is down" is an outage? |
| 27 | `internal/bus/consumer.go` → `work`, `dispatch`, `revoked`; `redrive.go` | The `zalo-delivery` group: one worker per partition, mark after `Deliver`, commit on revoke/close, drop batches polled before a reassign | Why is an offset marked only after `handle` returns nil? |
| 28 | `internal/stats/stats.go`, `run.go`, `restore.go` | The exactly-once counter: `GroupTransactSession`, restore from compacted `conv.stats`, wait for the LSO first | Why does restore wait until the last stable offset reaches the high watermark? |
| 28b | `internal/bus/replay.go` | Replay one conversation by offset or time with no group | Why must a replay tool not join a consumer group? |
| 29 | `internal/load/load.go`, `device.go`, `check.go` | The stress test: open-loop schedule, per-step SLO verdict, a device that resends like zcli, the after-run accounting of every ACKed message | Why measure latency from the due time and not the send time? What would a 50ms fixed retry do to the numbers? |
| 30 | `internal/cli/state.go` → `Save`, `saveDurably` | temp → fsync → rename → fsync dir (ZL-M7 A1) | What does `rename` alone survive, and what does it not? Why must a failed fsync stop before the rename? |
| 31 | `cmd/zalo/ops.go` → `drainAfter` | SIGTERM fails `/readyz` first, serves for `--drain-delay`, then shuts down (A2) | What does a load balancer do with requests it routed during its probe interval if you shut down at once? |
| 32 | `internal/members/members.go` → `Members` (singleflight) | One Postgres load per cold miss, whatever the concurrency; the key carries the invalidation generation (A3) | Why would a key without `gen` hand a stale list to a caller that arrived after the invalidation? |
| 33 | `internal/store/isolation_test.go`, `pool_test.go` | READ COMMITTED + UNIQUE backstops vs SERIALIZABLE 40001; EXPLAIN-pinned index plans; pool exhaustion made visible (A4, A6) | Which line of `Append` depends on READ COMMITTED re-reading a row after a lock wait? |
| 34 | `internal/store/audit.go` | Hash chain, advisory lock, append-only trigger, `VerifyAudit` (A8) | Why are database permissions alone not enough, and what does the chain add? |
| 35 | `internal/auth/auth.go` | JWT validation order, signed core calls (A9) | Why is `alg` pinned instead of read from the token? What does the 30s window allow, and why is it harmless for SEND? |
| 36 | `internal/sequencer/peers.go` | The core directory on Redis `TIME` (A20) | A core's clock is an hour behind: what did fair share do before, and now? |
| 37 | `internal/e2ee/*`, `internal/keys`, `internal/cli/crypto.go`, `cs/compat.go` → `forPreV3` | X3DH, Double Ratchet, Sender Keys, STREAM files, the key directory and mailbox, v3 negotiation (A10) | Why one ciphertext per message and not one per device? Why must a v1 socket get a placeholder instead of nothing? |
| 38 | `internal/ring/ring.go`; `cli.dialOrder` | Consistent hashing with virtual nodes; zcli `--cs-pick ring` (A11) | 4→5 nodes: why does the ring move ~20% of users and `% n` ~80%? Why do the 16 partitions stay `% 16`? |
| 39 | `internal/metrics/histogram.go`; `cmd/zalo/slo.go` | Bucketed ACK/SEND latency, `zalo slo` burn rate (A13) | Why does a 2% slow tail barely move the mean but page you at 99.9%? What does a burn rate of 14.4 mean? |
| 40 | `internal/cs/retrybudget.go` → `call` | Failover retries capped at ~10% of calls (A14) | All cores answer 503: how many calls per request without the budget, with it? Why is dropping the retry safe? |
| 41 | `internal/trace`; `router.withTrace`, `forward`, `startFanout`; `cs.relay`, `deliverLoop` | A W3C traceparent from the CS to the delivering CS; `ZALO_LOG=debug` (A19) | Why does the fan-out's detached context need the trace put back? Why is a trace id a log field and never a metric label? |
| 42 | `internal/store/jobs.go` → `RunJob`; `internal/media/process.go` | The media saga: claim with SKIP LOCKED, one step per transaction, compensation (ZL-M8) | Why no transaction around the whole workflow? What makes rerunning a step after a crash safe? Why quarantine instead of delete? |
| 43 | `internal/router/router.go` → `syncRange` | Replica reads with a read-your-writes check (ZL-M8) | Why is a FULL page safe from a stale replica but a short one not? What does a replica outage cost? |
| 44 | `internal/sequencer/etcd.go`, `lease.go` → `leaseBackend` | Leases over etcd's JSON gateway; the one interface in the repo, because two implementations exist (ZL-M8) | Why does etcd's `fenced` have nothing to repair? Why the 2^40 base? What happens with 2 of 3 etcd members down? |
| 45 | `deploy/k8s/zalo.yaml`, `scripts/k8s.sh` | StatefulSet vs Deployment, probes, PDB, grace period, NodePort through a rolling restart (ZL-M8) | Why must the cores be a StatefulSet? Why would `kubectl port-forward` break the drill? |
| 46 | `deploy/pg_hba.conf`, `docker-compose.yml` (`replica`, `etcd`, `app` profiles) | The infrastructure behind 42–45 | Why does the replica need its own `pg_hba` line? |
| 47 | `internal/sim` (`user.go`, `sim.go`, `observe.go`) | A day in the life of 1000 people: the client state machine, phases, churn, the storm, the SLO judge, the log audit | Why does a receipt count only when it newly covers one of your own messages? Why copy the ACKs before reading the Log? |
| 48 | `router.receiptJob`, `router/senders.go`; `cs.queueCursor` | Receipts in their own bulkhead with a shared sender lookup; cursor updates off the SEND path | Why can a cached sender list never go stale? Why is it safe to drop the DELIVERED values in between? |

For a single-page picture of every component, data store, frame and flow (with Mermaid diagrams to redraw), see `learning/zalo/SYSTEM-MAP.md`.

After that, read `learning/zalo/ZL-M1.md` §3: 8 bugs a reviewer found in this code, each with its failing test. Good practice: read the bug, find it in `git log -p`, and predict the fix before reading it.

Then read the tests as **specifications**: each test comment names the failure scenario it pins
(for example `store_test.go` TestAppendFencesOldEpoch = "old owner wakes up after a GC pause").

### Map to the artifact's edges

| Edge | Where |
|---|---|
| ① socket | `cli.session` ⇄ `cs.handle` |
| ③ register / heartbeat | `cs.handle` + `dispatch(Ping)` → `registry.Register` |
| ④ CS → Router | `cs.call` |
| ⑤ Router → Sequencer owner | `router.sequence` / `forward` |
| ⑥ ⑦ append + dedupe | `store.Append` (one transaction) |
| ⑨ ACK | `router.handleSend` → `cs.relay` → client |
| ⑩ registry lookup | `fanout.Deliver` → `registry.Lookup` |
| ⑪ DELIVER batch per node | `fanout.Deliver` PUBLISH → `cs.deliverLoop` |
| ⑫ inbox pointer | `inbox.Bump` |
| ⑭ SYNC / INBOX | `router.handleSync` / `handleInbox` |
| ⑮ media | `media.Service` (`/media/*` on every core sharing storage) ← `cli.UploadWithToken` (optional configured fallbacks); messages carry only `attachment` (ZL-M3) |
| recall (on ⑥⑦ ⑪) | `store.Append` (`lockRecallable`, `blankRecalled`) → normal fan-out; v1 rewrite in `cs.deliverLoop` / `relay` (ZL-M4) |
| receipts (on ③-style cursors + ⑪) | DELIVERED/READ → `router.moveReceipts` → `inbox.MoveReceipts` (`rcpt:{conv}`) → `notifyReceipt` → `fanout.DeliverReceipt` → `cs.deliverLoop` (ZL-M4) |
| ⑧ event bus (`--bus=kafka`) | `store.Append` outbox row → `router.deliver` wakes `bus.Pumps` → `Pump.Once` → `msg.committed` → `bus.Delivery` → `fanout.Deliver`; `stats.Run` → `conv.stats` (ZL-M5) |
| ③ device credential (ZL-M7) | HELLO `token` → `cs.authenticated` (`auth.Verify`); `/media` and `/keys` via `auth.Caller` |
| ④ ⑤ signed identity (ZL-M7) | `cs.call` / `router.forward` → `auth.SignRequest`; `router.requireSigned` |
| E2EE key directory (ZL-M7) | `keys.Service` (`/keys/*` on every core) ← `cli.Crypto`; sealed bytes ride ⑥⑦ ⑪ ⑭ unchanged |
| ② ⑬ ⑯ | Not built: no HTTP API gateway, push or control plane |

## Design patterns in this code

Most patterns here are **distributed-systems patterns**: they solve "the network and processes
fail" problems. A few are classic code-level (GoF) patterns. Each row names the exact place.

### Distributed-systems patterns

| Pattern | Problem it solves | Where |
|---|---|---|
| **Idempotency key / Idempotent receiver** | A retry must not create a second message | `client_msg_id` made in `cli.command`; dedupe in `store.Append` (unique index on user+device+id) |
| **Outbox (client side)** | A message the user typed must survive a crash or quit | `cli/state.go` `Outbox` + `Save` *before* `pump` writes to the socket |
| **Per-key serial queue** | Retries must not reorder messages | `cli.pump` / `finish`: one in-flight message per conversation |
| **Leader lease + fencing token** | Exactly one owner per partition, even when an old owner wakes up | `sequencer/lease.go` (lease, epoch) + `partition_epoch` check in `store.Append` |
| **Fair-share rebalancing (graceful handoff)** | A restarted or added core must get work, not just forward | `Leases.Tick` + `seq:cores` heartbeats: target `floor..ceil(16/n)`, surplus `handOff` highest first; safe *because of* fencing, "graceful" only removes retries (ZL-M6) |
| **Membership by heartbeat (TTL directory)** | Know how many peers are alive without a coordinator | `seq:cores` sorted set, score = expiry; `Heartbeat` prunes, `LivePeers` reads (ZL-M6) |
| **Partitioning by key / Single writer** | Ordering without a distributed lock | `PartitionOf(conv)`; one Sequencer owner per partition; per-conv mutex in `sequencer.Append` |
| **Request forwarding (smart routing)** | Any node can take a request, only the owner may execute it | `router.sequence` → `forward` |
| **Publish–subscribe** | Fan-out without knowing socket details | `fanout.Deliver` PUBLISH `cs:<node>` → `cs.deliverLoop` |
| **Fan-out on write (pointers) + fan-out on read (payload)** | Large groups without copying bodies | `inbox.Bump` (pointer per member) vs `store.Range` (one copy, read on SYNC) |
| **CRDT: max-register** | Read receipts that converge in any order | `inbox.maxScript`, `hashMaxScript` |
| **Compare-and-set / compare-and-delete** | Don't delete what you no longer own | `registry.unregisterScript` and `refreshScript`, lease `renewScript` / `releaseScript`, `Leases.drop(p, epoch)` (ZL-M6) |
| **Anti-entropy (gap detection + sync)** | Repair whatever push delivery missed | `State.Apply` (Next/Duplicate/Gap) → SYNC; INBOX on connect; a re-subscribe on the CS forces every client through it (`cs.deliverLoop`, ZL-M6) |
| **Circuit breaker** | A hung peer must cost its callers nothing after the first few timeouts | `internal/breaker` (closed → open after 3 transport failures → one probe after 2s), one per core in `cs.call` and per owner in `router.forward` (ZL-M6) |
| **Retry with exponential backoff + jitter** | Recover without a thundering herd | `cli.backoff`, `connectLoop`, `scheduleRetry` |
| **Bounded queue / Backpressure / Load shedding** | One slow client can't sink the node | `cs/session.go` outbox (256) that closes the socket when full, now logged and counted (`cs_outbox_full`, ZL-M6) |
| **Bulkhead (spill to the durable path)** | Limit how much any one thing can consume | Fan-out: `router.background` holds at most `MaxFanouts` (256) jobs; when full the message is left to the outbox sweeper and receipts are dropped (the SYNC snapshot repairs them) (ZL-M6). On the CS, `MaxConns`, `maxHelloFrame` and the per-session queue are admission limits rather than compartments: chat and media still share one server and one pgx pool |
| **Pipelining (batch round trips)** | Pay network latency once per batch, not once per item | `fanout.Deliver`: two Redis pipelines per message whatever the group size (ZL-M6) |
| **Cache-aside + invalidation (with a TTL backstop)** | Stop asking Postgres "is X a member?" on every request and message, without serving stale access for long | `internal/members`: read-through cache; a `conv_members` trigger NOTIFYs `members` on commit → `Invalidate`; a reconnect drops everything; 30s TTL for lost notifications; a load that raced an invalidation is not stored (ZL-M6) |
| **Transactional outbox + relay** | "Saved" and "will be delivered" must be one atomic fact | `outbox` row inserted in `store.Append`'s transaction; `relay.Sweeper` delivers rows whose core died |
| **Wake-up signal + polling fallback** | React in ms without trusting a lossy signal | The optional lab uses transactional `pg_notify` → `relay.Sweeper.Listen` / `wake`. Running cores use `Run`: 100ms polls, rows aged at least 500ms; no global notification lock on SEND commits |
| **Competing consumers (`SKIP LOCKED`)** | Several sweepers share one backlog without double work | `store.ClaimStale` `FOR UPDATE OF o SKIP LOCKED` |
| **Rate limiting (token bucket)** | One device can't flood the cores; a burst still goes through | `cs/ratelimit.go` per-session bucket checked before any core call; `rate_limited` + `retry_after_ms`, rewritten to `retry` for v1 (ZL-M6) |
| **Sliding window + go-back-N** | Pipeline sends, recover from one failure in order | `cli.pump` (window), `onSendFailed` → `goBack` |
| **Sequence numbers / per-sender ordering** | The server can refuse a message whose predecessor hasn't landed | `dev_seq` check in `store.Append` → `OutOfOrderError{Expect}`; partial UNIQUE index as backstop |
| **Epoch / incarnation id** | A client that lost its counter must not collide with its old numbers | `State.Inc` (`startIncarnation`); `dev_seq` counted per (user, device, inc, conv) |
| **Per-item retry backoff** | Poison rows can't starve a retry queue | `outbox.attempts` / `next_try` in `store.ClaimStale` |
| **Request coalescing (one in flight)** | 50 gaps must not become 50 SYNCs | `cli.requestSync`; cleared by the answer **or** by an `ERROR{conv_id}` (`cli.onSyncFailed`, ZL-M6) |
| **Claim-check (reference, not payload)** | A 200 MiB video must not block the chat pipe | `proto.Attachment` in `SendMsg`/`Message`; bytes go to `/media/*` over HTTP (ZL-M3) |
| **Resumable upload / checkpointing** | A crash or lost network must not restart a 200 MiB upload | `media_chunks` rows → `handleStatus` bitmap → `cli.Upload` sends only missing chunks. `UploadWithToken` can retry each idempotent HTTP request once per configured fallback core on transport/temporary-service failure; permanent refusals stay final |
| **Content addressing** | The same file must map to the same upload, so a re-upload is free and a lost id is recoverable | `UNIQUE (owner, sha256)` + `store.CreateMedia` `ON CONFLICT … RETURNING` |
| **Idempotent PUT** | A retried chunk must not corrupt or double-count | `handlePutChunk`: same index → same file path, `MarkChunk` `ON CONFLICT DO NOTHING` |
| **Write-then-publish (temp + fsync + atomic rename)** | Never record or serve bytes that aren't fully on disk | `handlePutChunk` and `assemble`: temp file → `Sync` → `Rename` → only then the DB row |
| **End-to-end checksum** | Catch corruption a hop-by-hop check misses | `X-Chunk-Sha256` per chunk + whole-file sha256 in `handleComplete` |
| **Bounded response size (paging by bytes)** | One answer must fit the wire, whatever the data looks like | `router.pageByBytes`: rows **and** encoded bytes, at least one row, `more` flag (ZL-M6) |
| **Bounded request size** | One request can't make the server reserve or hash unbounded data | `MaxSize` (413) checked in `handleCreate`; `LimitReader(expect+1)` per chunk; `maxMeta`; every chat endpoint through `httpx.DecodeBody` (≤ 1 frame), ids ≤ `maxClientID` (ZL-M6); server header/idle timeouts (`newServer`) |
| **HTTP Range (partial content)** | Seek a video without downloading all of it | `http.ServeContent` in `handleGet` (206, 416, `If-Range` on the `ETag`) |
| **Command as event (soft delete + tombstone)** | Withdraw content from devices that saw it and from ones that will SYNC later | Recall row (`kind='recall'`) + blanked original in one transaction (`store.Append`) (ZL-M4) |
| **Pessimistic row lock** | Two devices recalling one message at once | `lockRecallable` `SELECT … FOR UPDATE` + `messages_recall_once` partial UNIQUE index as backstop |
| **Targeted notification (interest set)** | Avoid O(n²) receipt traffic in groups | `store.SendersIn` → `fanout.DeliverReceipt`: only senders of newly covered messages |
| **Debounce** | 50 deliveries must not become 50 DELIVERED frames | `cli.scheduleDelivered` (one timer per conversation, cursor read at fire time) |
| **Snapshot repair (state over events)** | Best-effort notifications can be lost | Receipt snapshot on the final SYNC page (`router.handleSync`) |
| **Tolerant reader / version negotiation** | New features without cutting off old clients | `HELLO.v` 1–2 stored per session; `cs/compat.go` `forV1` |
| **Health check (liveness vs readiness)** | Restart what is dead, route around what is only unready | `/healthz` vs `/readyz` with the failing dependency named (`cmd/zalo/ops.go`, ZL-M6) |
| **RED metrics** | See rate, errors and duration without a log search | `internal/metrics` (expvar): `sends` by result, `fanout_ms_sum`/`count`, gauges for in-flight work and backlog (ZL-M6) |
| **Graceful drain** | Shutdown without losing in-flight work | `cmd/zalo/main.go` `runCore`: HTTP Shutdown → sweeper/pumps → fan-outs (`rt.Wait`, which also closes the bulkhead) → lease loop → `Release` (2s deadline). The lease loop runs on its own context so it keeps renewing through the drain (ZL-M6; `TestCoreDrainKeepsLeases`); `cs.Serve` waits for every socket's registry cleanup before returning |
| **Single publisher per partition** | A partitioned log is only ordered if one writer feeds each partition | `bus.Pumps.Tick`: a pump only for partitions this core holds the sequencer lease for (ZL-M5) |
| **Transactional producer + epoch fencing** | A batch is all-or-nothing, and a zombie owner can't commit after a new owner took over | `bus.KafkaProducer` (`zalo-relay-p{p}`); `bus.IsFenced` stops the pump; `Pumps.wasFenced` cool-down |
| **Consumer group** | Share partitions across cores and move them on failure | `bus.Delivery` (`zalo-delivery`, cooperative-sticky, one worker per partition) |
| **Dead-letter queue + redrive** | One record that can never succeed must not block its partition | `delivery.handle` → `DeadLetter` (headers `error`, `src.partition`, `src.offset`, `attempts`) → `bus.Redrive` |
| **Compacted state topic** | Restore state from the latest value per key instead of the full history | `conv.stats` (`cleanup.policy=compact`) read by `stats.restore` |
| **Exactly-once read-process-write** | Count each input once even across crashes and rebalances | `stats.Run`: `kgo.GroupTransactSession` commits `conv.stats` records and input offsets together |

### Security patterns (ZL-M7)

| Pattern | Problem it solves | Where |
|---|---|---|
| **Bearer token, validated in a fixed order** | Identity must come from something the client can't forge | `auth.Verify`: shape → alg pinned → constant-time signature → exp/iat → iss/aud → sub+dev |
| **Request signing (HMAC + timestamp)** | "Only the CS can reach the core" was an assumption | `auth.SignRequest` / `VerifyRequest`, `router.requireSigned` |
| **Hash-chained, append-only log** | Detect edits and deletions, even by a database admin | `store.appendAudit` (advisory lock = one writer), trigger `audit_log_append_only`, `VerifyAudit` |
| **Fail closed on the audit path** | An access without its record is what audit exists to rule out | `media.handleGet`: no audit row → 503, no bytes |
| **X3DH + Double Ratchet** | Agree a key with an offline device; forward secrecy + post-compromise security | `e2ee.StartSession` / `AcceptSession`, `Session.Encrypt/Decrypt` |
| **Sender Keys** | One ciphertext per message, so the Log stores it once | `e2ee.SenderKey`; distributed via `/keys/mail` before first use; rotated when a device leaves (`Crypto.Seal`) |
| **Encrypt exactly once, save key state before use** | A retry must resend the same bytes, never reuse a message key | `cli.sealIfE2EE` (before `Enqueue`/`Save`), `Crypto.saveLocked` before returning ciphertext |
| **Competing consumers for one-time keys** | Two initiators must never get the same one-time prekey | `store.Bundles`: `DELETE … FOR UPDATE SKIP LOCKED RETURNING` |
| **Envelope (per-file key inside the message)** | Encrypt a 200 MiB file once, share its key in a few bytes | `cli.encryptFile` + `sealedFile.Key`; `e2ee.EncryptStream` (STREAM, truncation-proof) |
| **Graceful degradation for old clients** | v1 can't decrypt but must not see a seq hole | `cs.forPreV3` placeholder at the same seq |

### Scale and operability patterns (ZL-M7)

| Pattern | Problem it solves | Where |
|---|---|---|
| **Consistent hashing + virtual nodes** | Membership changes must move ~1/N keys, and load must be even | `internal/ring`; zcli `--cs-pick ring` (measured: 18% vs 80% moved; max/min load 1.24 vs 13.7) |
| **Single-flight** | A cold or just-invalidated key must not stampede the database | `members.Members` (`singleflight`, key = conv@gen) |
| **Retry budget** | Failover must not multiply load when every backend is struggling | `cs.retryBudget` (1.11 vs 3.0 calls per request with all cores busy) |
| **Histogram + burn-rate alerting** | Averages hide tails; CPU is not what users feel | `metrics.Histogram` (`ack_ms`, `send_ms`), `zalo slo` |
| **Context propagation (trace id)** | Follow one request across processes | `internal/trace`, `traceparent` header, `Envelope.Trace` |
| **Readiness drain** | Deploys must not reset in-flight requests | `drainAfter` (+ `stop_grace_period` in the `app` compose profile) |
| **Saga (orchestrated) + compensation** | A multi-step workflow without a distributed transaction | `store.RunJob` + `media.Processor`: one local transaction per step, compensation on permanent failure (ZL-M8) |
| **Quarantine instead of delete** | A rejected original is still evidence | `media.state = rejected`: never served or attachable, kept on disk |
| **Read replica + read-your-writes** | Scale reads without showing a writer stale data | `router.syncRange`: replica page, primary fallback when it stops below the primary's last seq |
| **Consensus-backed lease (etcd)** | A fencing epoch that can't be lost or reset | `sequencer.etcdBackend`: create revision as epoch, etcd lease TTL for liveness |
| **StatefulSet for identity, Deployment for interchangeable pods** | Stable node names where peers address each other | `deploy/k8s/zalo.yaml` |
| **Bulkhead per workload** | Best-effort work (receipts) must not take the slots or connections messages need | `router.receipts` vs `router.slots`; `maxSenderLoads` caps receipts' Postgres connections |
| **Coalescing (last value wins)** | A burst of idempotent updates must cost one call, not fifty | `cs.queueCursor`: DELIVERED/READ max-merged per conversation |
| **Cache of immutable facts** | Hundreds of readers ask the same question about the same committed range | `router.senderCache` (+ single-flight) |
| **Namespaced pub/sub** | Pub/sub ignores the Redis DB: two environments on one server must not hear each other | `proto.ChannelIn(db, node)` |

### Code-level (GoF and friends)

| Pattern | Where | Note |
|---|---|---|
| **Adapter** | `cs.dispatch` / `relay` | Translates the frame protocol to the core's HTTP API and back |
| **Facade** | `router.Router` | Four endpoints hide Sequencer, Leases, Store, Fan-out and Inbox |
| **Producer–consumer** | `session.enqueue` / `writeLoop` | Many producers, a single socket writer |
| **Observer (callback)** | `NewLeases(..., onLost)` → `Sequencer.Forget` | Leases notifies the Sequencer without importing it |
| **Dependency injection (constructor)** | `router.Config`, `cs.Config`, every `New(...)` | Wired once in `main.go`; tests swap in real-but-isolated infra |
| **Monitor object** | `cli.State`, `sequencer.convState` | Data + its mutex together; callers never lock by hand |

**Deliberately not used:** a Repository interface per store (there is one implementation, and
the tests use real Postgres) and Singletons (dependencies are passed in). The event bus is built
since ZL-M5 (`--bus=kafka`).

## Known limits (good exercises)

- **Commits serialise per partition, across conversations** (ZL-M6 finding L1). Every `Append` updates its
  partition's single `partition_epoch` row and holds that row lock through the INSERT, the outbox insert and
  COMMIT (fsync included). Write throughput is therefore about 16 ÷ commit latency for the whole cluster, however
  many cores run. That is the real price of fencing in Postgres; a real system fences per conversation range or
  in the log store itself.
- **`pg_notify` serialises notifying commits** (L2): Postgres takes a global lock on its notification queue at
  commit. Direct mode pays it for the ~0.5s crash recovery; kafka mode no longer does (`store.SkipNotify`).
- **In direct mode the outbox is not a stream.** LISTEN/NOTIFY wakes sweepers (crash recovery ≈ 0.5s), but other consumers can't replay history from it. Kafka mode (ZL-M5) fixes that with `msg.committed`.
- **Kafka down pauses live delivery** (kafka mode). Senders still get ACKs; recipients see nothing until Kafka returns or they reconnect and SYNC (inbox pointers are bumped by the consumer, so they lag too).
- **Kafka's partition count is fixed at 16.** Changing it breaks the sequencer ↔ Kafka mapping and per-conversation order.
- **One producer client per owned partition** (up to 16 per core): fine here, wasteful at scale.
- **`lastSeq` is in memory**, so after a rebalance a few repeats reach `Deliver` (harmless: `Bump` is a max-merge and clients drop known seqs).
- **A crashed core holds its consumer-group partitions for one session timeout (~45s)** before they move. A graceful stop hands them over at once.
- **Group lag never reaches 0 on `msg.committed`**: each transaction ends with a commit marker that consumers never see but `kadm.Lag` counts.
- **The counter counts what is in the log, not what is in Postgres.** It counted the drill-7 poison record, and it can only be rebuilt as far back as the 7-day retention reaches.
- **No schema registry** (JSON + a `v` header) and **no TLS/SASL** on Kafka. A single `zalo stats` is the norm; a second one works (its own transactional id) and shares the partitions.
- **`zalo stats --instance` defaults to the pid.** Two containerised instances are both pid 1, so they share a transactional id and fence each other. Pass a distinct `--instance` to each.
- **`zalo-delivery` starts at the oldest record when it has no committed offsets.** If the group stays empty longer than the brokers' offsets retention (7 days by default), its offsets expire and the next start re-delivers the whole retained topic. That's harmless (clients drop seqs they already have), but it's a flood.
- **A redriven record keeps its original seq.** If a later seq of that conversation was already delivered in the current assignment, the consumer's `lastSeq` check skips it silently, though `redrive` reports it as moved.
- **Receipts and typing indicators stay off Kafka.**
- **Membership is cached for up to 30s when a notification is lost** (ZL-M6). Normally a change reaches every core
  in milliseconds through the trigger's NOTIFY; if a core's listener was reconnecting at that moment, a removed
  member may still SYNC and receive the conversation until the entry's TTL ends.
- **The fan-out bulkhead trades latency for memory** (ZL-M6). When 256 fan-outs are already running (Redis is slow),
  new messages wait for the sweeper: normally ~0.5–0.6s by poll, longer if Redis or Postgres remains slow. `fanout_spilled` on `/debug/vars` counts them.
- **The CS handles one socket's requests one at a time**, so pipelining hides network latency but not server time. That's fine: per-device order needs it anyway.
- **The registry TTL covers the whole hash**, so an active phone keeps a dead laptop's entry alive. The cost is a wasted PUBLISH, not a lost message.
- **Everything binds 127.0.0.1** (ZL-M6). The core, the CS and every container port listen on loopback only, because
  auth is off unless `ZALO_AUTH_SECRET` is set (ZL-M7), Postgres is `zalo/zalo` and Redis has no password. To demo across machines on purpose, pass
  `--listen 0.0.0.0:8001 --advertise http://<your-ip>:8001` (and `--listen 0.0.0.0:7001` for a CS) and drop the
  `127.0.0.1:` prefix from the `ports:` you need in `docker-compose.yml`. Do that only on a network you trust.
- **`[::1]` no longer reaches the demo** (ZL-M6). The CS listens on 127.0.0.1 only, so a client that dials the IPv6
  loopback (DeskFlow with server `[::1]:7001`) is refused; `localhost:7001` and `127.0.0.1:7001` work. Pass
  `--listen [::1]:7001` for an IPv6-only demo.
- **The read replica check costs one primary query per SYNC page** (`MAX(seq)`, index-only), and a replica that is
  down turns every SYNC into two attempts (the primary answers). Replica lag is 2s by design in the demo profile.
- **etcd mode keeps the live-core directory in Redis.** Fair share still needs Redis; lease safety does not. One etcd
  member in the compose profile: Raft needs three to survive a failure. Switching from etcd back to Redis works
  (Redis' `fenced` repair raises its counter above the 2^40 epochs, after one refused write per partition).
- **The media saga polls every 500ms** and runs only on cores; a rejected file stays on disk (quarantine), and there
  is no real antivirus, only the EICAR test string. Uploads completed before ZL-M8 count as `ready`.
- **The Kubernetes manifest is a lab**: Postgres and Redis without persistence, media in an `emptyDir` per core (a
  file uploaded through core-0 can't be downloaded from core-1; real deployments use object storage).
- **Auth is opt-in** (ZL-M7). Without `ZALO_AUTH_SECRET` the CS trusts `user` in HELLO and the core trusts `X-Zalo-User`,
  as before. With it, tokens are HS256: whoever verifies can also mint, which is fine while one operator runs the login
  service, CS and core; a third-party verifier would need RS256/EdDSA. `zalo token` mints without any password (it stands
  in for a login service). There is no revocation list: a stolen token works until it expires (1h by default).
- **A signed core call can be replayed within 30s.** Dedupe makes a replayed SEND harmless; a replayed READ moves a
  cursor that only moves forward anyway. A nonce store would close it.
- **E2EE trusts the server for the device list.** A server (or, without auth, anyone) can publish a "ghost" device for a
  user and receive the sender keys of every conversation that user is in. Safety numbers (`verify`) detect it; there is
  no key transparency log. E2EE metadata stays visible: members, senders, timing, sizes, receipts.
- **E2EE: 1:1 messages use Sender Keys too**, so they get forward secrecy per message but post-compromise security only
  when the sender key rotates (when a device leaves). WhatsApp encrypts 1:1 pairwise; here one-row-per-message won.
- **E2EE: a new device can't read history** (by design) and there is no history transfer. A retried encrypted upload
  restarts with a new key instead of resuming. Server-side search, previews and dedupe of encrypted media are gone.
- **The E2EE mode cache**: for up to 2s after `e2ee <conv>`, another core may still accept a plaintext SEND into it.
  Clients that switched never send one; `since` marks the line.
- **The audit log serialises its writers** on one advisory lock (including recalls, inside their partition's transaction).
  Fine for recalls and downloads; a busy system would chain per partition or per batch and anchor batch heads.
  Range requests write one audit row each.
- **Unfinished uploads are never cleaned up** and there's no per-user quota, so a client can fill the disk with 200 MiB uploads it never completes. A real service expires them after a day.
- **Media bytes live in `.run/media`**, shared by both cores because they run on one machine. Across machines this would be object storage.
- **A recall bumps the inbox**, so it adds 1 to the unread count. Skipping the bump would leave offline devices unaware of the recall until they happen to open the conversation.
- **Recall is a courtesy, not a deletion guarantee.** The original's content may survive in Postgres WAL, backups and any client that stored it before the event arrived (real Zalo has the same property).
- **The receipt sender query scans `(old, new]`**, so a device returning after a very long absence moves its cursor across a large range in one query. A real system bounds it or keeps a per-sender index.
- **The SYNC receipt snapshot lists every member.** Fine for the seed groups; a 1,000-member community would send "seen by N" counts instead. Since ZL-M6 a snapshot that would push the final page past the 1 MiB frame is dropped (live RECEIPTs and the next SYNC still carry the cursors).
- **Startup guards are check-then-act** (ZL-M6). Two cores started at the same instant under one name, or in different
  bus modes, both pass the `seq:cores` check before either heartbeats. Start nodes one at a time.
- **The core directory used to score entries with each core's wall clock** (fixed in ZL-M7, A20): it now uses Redis
  `TIME` in the heartbeat and live-peers scripts, like the lease TTLs. Clock skew between cores no longer changes who
  counts as alive (`TestDirectoryIgnoresWallClockSkew`). Wall clocks still time purely local things (the hand-off cool-down).
- **Recall needs an ACKed message.** The client doesn't know the seq of a message that hasn't been ACKed yet.
- **Direct mode serializes commits on Postgres' NOTIFY lock.** One `pg_notify` per message makes every commit take the
  global notification-queue lock, so on a laptop the knee is ~400-800 msg/s whatever the partition count (see Load
  and stress test).
- **Kafka mode collapses under overload** instead of leveling off: above ~500 msg/s on a laptop, ACKs per second fall
  as the offered load rises, and delivery lags seconds behind the ACK even below that.

## Tests

```bash
docker compose --profile kafka up -d --wait     # plain `docker compose up -d --wait` starts only Postgres + Redis
export ZALO_PG=postgres://zalo:zalo@localhost:55432/zalo ZALO_REDIS=localhost:56379
export ZALO_KAFKA=localhost:59092,localhost:59093,localhost:59094
go vet ./... && go test -p 1 -race ./...
```
`govulncheck ./...` (`go install golang.org/x/vuln/cmd/govulncheck@latest`) is part of the gate since ZL-M6 and must report
no reachable vulnerability. `.github/workflows/gate.yml` runs the same gate in CI (one Kafka broker) and fails if any
test printed "did NOT run".
**End-to-end suite (ZL-M6).** `scripts/e2e.sh` runs every demo above and every Kafka drill against real processes
(the binary built from this tree, real cores, CSes, the counter, zcli typed into through stdin), in the background:
`scripts/e2e.sh status` shows progress, `.run/e2e.log` has everything. It uses its own database (`zalo_e2e`), Redis DB 2,
`e2e-*` node names and ports 17xxx-19xxx, so demo data is safe, but some drills kill brokers or pause Redis/Postgres: don't
run a demo at the same time. It takes ~15 minutes (drill 6 waits for a 45s session timeout, drill 8 for a segment roll).
The load test is not in the gate (it needs minutes and a quiet machine); `internal/load`'s own tests run a small load
against an in-process core and CS.
`TestDeskFlowLive` also runs DeskFlow's live lab (`SRC/deskflow/tests/lab/zalo-live.lab.ts`) against the same stack:
DeskFlow's real chat runtime, protocol v1, end to end.
`-p 1` is required because the tests share one database. Without the env vars, the integration tests skip.
Without `ZALO_KAFKA` every Kafka test skips with "ZALO_KAFKA not set: this Kafka test did NOT run". Each
Kafka test uses its own topic prefix (`test.<n>.`) and deletes its topics and consumer groups at the end, so it
never touches demo data. Its transactional ids can't be deleted; the brokers expire them after
`transactional.id.expiration.ms` (7 days by default).
