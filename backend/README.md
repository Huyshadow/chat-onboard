# backend

New here? Start with the [onboarding and code map](docs/ONBOARDING.md), then run the demos below.

A small Go distributed chat backend for learning by reading the architecture and running local
failure scenarios. Auth and end-to-end encryption (ZL-M7) and TLS (ZL-M8) are opt-in.
DeskFlow is the desktop client for this backend.

Project configuration uses `CHAT_*` environment variables, `X-Chat-*` HTTP headers,
`cmd/chat` / `bin/chat`, and the `chat` database account. Demo, integration, and E2E
databases are `chat`, `chat_test`, and `chat_e2e`; UI checks use `chat_ui_test`.
Update frontend and backend together: previous environment names and identity headers
are no longer accepted. The E2EE domain strings also use the neutral name, so existing
encrypted sessions and ciphertext from before the rename require the previous client;
new clients must establish fresh E2EE sessions. Existing database rows are preserved.
Replace all running processes together: JWT issuer/audience, signed-request domains,
and the audit advisory-lock key also changed. Reissue device
tokens after the restart.

```
zcli / DeskFlow ══TCP frames══▶ cs (Connection Server) ──HTTP──▶ core (Router → Sequencer → Postgres)
        ▲                          ▲                                      │
        └─────── MSG_BATCH ────────┴── Redis pub/sub "cs:<node>" ◀── Fan-out ──▶ Redis inbox / cursors
        └──── HTTP GET /difference, /history (catch-up) ──────────────▶ core
```

## Run it (2 minutes)

```bash
scripts/demo.sh up        # Docker Postgres:55432 + Redis:56379, then core-1 core-2 cs-1 cs-2
bin/chat cli --user alice --device phone --cs 127.0.0.1:7001
bin/chat cli --user bob   --device pc    --cs 127.0.0.1:7002,127.0.0.1:7001
# in alice:  send 1 hello bob
scripts/demo.sh status    # nodes + which core owns each of the 16 partitions
scripts/demo.sh down      # keeps data; `docker compose down -v` wipes it
```

Users and conversations are seeded: **conv 1** = alice, bob · **conv 2** = alice, bob, carol.
CLI commands: `send <conv> <text>`, `file <conv> <path> [caption]`, `recall <conv> <seq>`, `burst <conv> <n>`, `resend`, `read <conv>`, `sync <conv>`, `inbox`, `e2ee <conv>`, `verify <user> [ok]`, `quit`.
CLI flags: `--batch N` (messages per SEND_BATCH, one batch in flight per conversation, default 12) and `--lag 60ms` (simulated mobile latency).
Every role reads `CHAT_PG`, `CHAT_REDIS` and `CHAT_REDIS_DB` (default 0; tests use 1, the e2e suite 2).
Each device's sync cursors **and unsent outbox** are saved in `~/.backend/<user>-<device>.json` (fsynced, mode 0600
since ZL-M7), its E2EE keys in `<user>-<device>.keys.json`. Delete both to act as a brand-new device.

## Three demos ("break it")

| # | Do this | You should see | Idea it proves |
|---|---|---|---|
| 1 | alice: `send 1 hi`, then `resend` | Both ACKs show the **same** `#seq`. bob shows it once (the retry re-runs fan-out, and his client drops the duplicate seq) | Idempotency key + durable dedupe + idempotent fan-out |
| 2 | bob on cs-2 (`--cs 127.0.0.1:7002,127.0.0.1:7001`). `scripts/demo.sh kill cs-2`, alice sends 3 messages | bob: "disconnected … retry", "connected to cs-1", then the 3 messages arrive through getDifference | The registry is only a hint; the Log is the truth; getDifference repairs gaps |
| 3 | `scripts/demo.sh status`, then `kill` the core that owns partition 2, and send in conv 2 straight away | `! error retry`, an automatic retry, then `✓ sent`. `status` shows the other core holding it with a **higher epoch** | Single owner per partition, lease + fencing, safe retries |

**Demo 4, quit mid-failover:** kill the owner of conv 2, then `send 2 A`, `send 2 B`, `quit` at once. Start the same user/device again: both messages are sent from the saved outbox and commit as A then B.

**Demo 5, crash between ACK and fan-out (server outbox):** `scripts/demo.sh chaos core-1` and
`chaos core-2` restart both cores in a mode that ACKs but never fans out. alice gets ✓, and bob
still gets the message about **0.5–0.6s** later: each core polls the durable outbox every
100ms and delivers rows at least 500ms old. The age threshold gives the fast path time to finish.
The optional LISTEN/NOTIFY lab remains, but running cores skip per-message notifications because
Postgres serializes notifying commits on a global lock. `grep sweeper .run/core-*.log` shows it. Run `stop` then `start` on both cores to go
back to normal.

**Demo 6, batching (v6):** `bin/chat cli --user alice --device phone --cs 127.0.0.1:7001 --lag 60ms --batch 1`,
then `burst 1 20`. Do the same with `--batch 12`. To check the order, run
`docker compose exec postgres psql -U chat -c "select server_id, body from messages where conv_id=1 order by server_id"`.
The bodies read `burst 1/20`, `burst 2/20`, … in order, even if you `kill` the owner core mid-burst:
one SEND_BATCH in flight per conversation keeps the order (there is no `dev_seq` since v6).

**Demo 7, files go around the socket (ZL-M3):** in alice, `file 1 ~/some-video.mp4 look`. bob sees
`📎 some-video.mp4 (… bytes, video/mp4) media_id=…`. The chat frame only carried that reference; the bytes
went over HTTP in 512 KiB chunks. Fetch a slice the way a video player seeks:
`curl -D - -H 'X-Chat-User: bob' -H 'X-Chat-Device: pc' -H 'Range: bytes=0-99' http://127.0.0.1:8001/media/<id>`
→ `206` and `Content-Range: bytes 0-99/…`, from either core. As `carol` (not in conv 1) it's `404`. Run
`file` again with the same path: no chunk is re-sent (same sha256 → same upload, already complete). A local
upload is too fast to interrupt by hand, so the "crash mid-upload, resume" case is pinned by
`TestUploadResumes` in `internal/client/adapters/http/upload_test.go` instead.

**Demo 8, recall (ZL-M4):** alice `send 1 oops`; bob sees it. alice `recall 1 <seq>` (the seq from her ✓). bob sees
`[conv 1 #N] alice@phone: ↩ recalled #<seq>`. Start a fresh bob device (`--device tablet`) and `sync 1`: the original shows
as `(message recalled)` and the text is never sent to it, because the owner core blanks the row in the same transaction as the recall.
zcli always speaks protocol v2; to see the v1 path (the CS rewrites a recall as text for an old client) run
`go test -p 1 -run V1Sees -v ./internal/cs/adapters/tcp`.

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
`docker compose exec postgres psql -U chat -c "insert into conv_members values (1,'carol')"`: her next `sync 1` works
and she receives conv 1's next message at once. The cores cache membership, and a trigger's `pg_notify` told them.
`delete from conv_members where conv_id=1 and user_id='carol'` stops her deliveries the same way.

**Demo 13, rate limit (ZL-M6):** in alice, `burst 1 200`. The first 40 go at once, then the CS answers
`! error rate_limited` and zcli goes back and resends after exactly the `retry_after_ms` it was given. All 200 commit,
in order (check the bodies with the psql query from demo 6), at about 20 per second. `rate_limited` on cs-1's
`/debug/vars` counts the refusals. If nothing is refused, your cores are slower than 50ms per send: the CS takes a
device's SENDs one at a time, core call included, so it can't take tokens faster than the core answers. Restart the CS
with a lower limit (`--send-rate 5 --send-burst 5`) to see it.

**Demo 10, fair share (ZL-M6):** after demo 3, `scripts/demo.sh start` the core you killed and run `status`: within a
second or two "partitions per core" is back to **8 / 8** (until ZL-M6 the restarted core owned nothing until the other
one died). `scripts/demo.sh start core-3` → **6 / 5 / 5**, each moved partition with a higher epoch. `stop core-3` →
8 / 8 again at once (a graceful stop leaves the directory); `kill core-3` → 8 / 8 after the 3s TTL.

### Protocol v5 (v1/1): pts, MSG_BATCH, SYNC_NEEDED, getDifference

Since v1/1 the CS speaks **v5 only** (the v1-v4 compatibility layer, `cs/compat.go`, is gone). Every user has one
update log numbered by **pts** (Telegram-style); each message lands at a different pts in each member's log.

| Type | Name | Direction | Payload |
|---|---|---|---|
| 1 | `HELLO` | client → CS | adds `pts`: how far this device applied its log |
| 2 | `HELLO_OK` | CS → client | adds `server_ts` (unix ms) and `last_client_msg_id` (this device's highest accepted id, spec F3) |
| 6 | `ACK` | CS → client | adds `pts`, `pts_count`: the sender's own update (the sending device gets no push of its own message) |
| 25 | `MSG_BATCH` | CS → client | `{updates: [{pts, pts_count, kind, conv_id, server_id, message}]}` in pts order |
| 26 | `SYNC_NEEDED` | CS → client | `{pts}`: the CS dropped pushes it could not write; call getDifference |

Frames 7 (`DELIVER`), 9 (`SYNC`), 10 (`SYNC_RESULT`), 11 (`INBOX`) and 12 (`INBOX_RESULT`) keep their numbers
(reserved, never reused) and are answered with `ERROR bad_request`. New final code: `id_reused` (a client_msg_id
already used for another conversation or other content).

- **Push:** fan-out gives every target its own user's pts. The CS queues pushes per socket, holds an update past a
  missing pts up to **200 ms** for the missing one (two cores publish in either order), drops a pts it already wrote,
  and merges what is ready into one `MSG_BATCH`. When **20 updates have each stayed unwritten for over 1 s** (the
  client stopped reading) they are dropped for one `SYNC_NEEDED`; ACK, ERROR and RECEIPT are never dropped
  (`cs/adapters/tcp/session.go`).
- **Catch-up is HTTP**, on the core's public port next to `/media`: `GET /difference?pts=` returns the log after pts
  (≤ 1000 updates or 512 KB, `more` → call again with `X-Difference-Continue: 1`), or a **too_far** snapshot (pts 0,
  pts below retention, or pts ahead of the server) with every conversation's head; `GET /history?conv_id=&before=`
  pages a conversation newest first (50).
- **Redelivery:** the outbox sweeper claims a dead core's row after 200 ms and re-reads each member's pts from
  `user_updates`, so a duplicate is dropped by pts (CS and client).
- zcli: `sync` calls getDifference, `history <conv>` loads the newest page; a pts gap open for 500 ms, a reconnect
  or `SYNC_NEEDED` calls getDifference.

The ZL-M4/ZL-M6 frame notes below are history: DELIVER, SYNC, INBOX and the v1 rewrites no longer exist.

### Frames added in ZL-M4

| Type | Name | Direction | Payload |
|---|---|---|---|
| 14 | `DELIVERED` | client → CS | `{conv_id, up_to_seq}`, no reply |
| 15 | `RECEIPT` | CS → client | `{conv_id, user, delivered_seq, read_seq}` |

`ERROR` gains the final code `not_allowed`. HELLO `v` is now 2; the CS accepts 1 and 2.

### Frame changes in ZL-M6

All additive: a field old clients don't know is ignored, and no v1 socket (DeskFlow) ever sees a new code.

| Frame | Field | Meaning |
|---|---|---|
| `ERROR` | code `rate_limited` + `retry_after_ms` | This device sends faster than its per-device limit (20/s, burst 40); nothing was committed, resend after the wait. (Until v5 a v1 socket got plain `retry` instead.) |

## Operating it (ZL-M6)

Every core serves, on its own port (8001, 8002, 8003), and every CS on its `--admin` port (demo: 9101, 9102):

| Endpoint | Answers | Use it for |
|---|---|---|
| `GET /healthz` | 200 while the process runs | Liveness: restart the process if this fails |
| `GET /readyz` | 200, or 503 with the failing dependency: `{"ok":false,"postgres":"ok","redis":"dial tcp …"}` | Readiness: send traffic only when 200. Core: Postgres, Redis. CS: Redis and its delivery subscription |
| `GET /metrics` | The same counters in the Prometheus text format (`metrics.Handler`, stdlib only: Int → gauge, Map → `name{key="…"}`, histogram → `_bucket{le}`/`_sum`/`_count`) | Scraping by the local stack in [Observe](#observe-reactions-in-grafana-test-and-dev-only) |
| `GET /debug/vars` | JSON counters (`internal/platform/observability/metrics`) | `sends` by result, `fanout_inflight`, `fanout_ms_sum`/`fanout_count`, `fanout_spilled`, `partitions_owned`, `outbox_size`, `sync_pages_cut`, `cs_sessions`, `cs_outbox_full`, `cs_maxconns_rejects`, `cs_resubscribes`, `breaker_open`, `rate_limited` |
| `/debug/pprof/` | The Go profiler | `go tool pprof http://127.0.0.1:8001/debug/pprof/profile` |
| REACT vars (v11) | CS: `react_acks` by status (`OK`/`RATE_LIMITED`/`RETRY`/`error`), `react_rate_limited` by who limited (`device`/`account`/`core`; `rate_limited` still counts them too), `react_signals_sent`/`_merged`/`_dropped`, `react_ack_ms` histogram. Core: `react_pulls` by status (`OK`/`RESYNC_REQUIRED`/`FORBIDDEN`/`bad_request`/error code), `react_pull_bytes`, `react_pull_ms` histogram (the counters of the pull keep their names; they now count `GET /reacts/log`); `react_held_reads`, `react_held_rows` (the add rows the held-count read went through: all of the actor's adds on the message, those before a clear included, so `react_held_rows / react_held_reads` grows with taps on one message) and the `react_held_ms` histogram; `pg_oldest_xact_ms`, how long the oldest transaction holding an xid has been open in the cluster (a log read returns nothing past it, so a high value means reactions are ACKed but not pulled; -1 when the query failed). On the wire, an OK REACT_ACK_BATCH carries `server_ts` and each REACT_SIGNAL item `commit_ms` (the core's clock after the commit, Unix ms) as optional observability fields | `curl :9101/debug/vars` |
| REACT log lines (v11) | One summary line per REACT batch and per pull, keyed by `trace_id` (CS `react.batch`: `trace_id, conv, ops, batch_n, status, bucket, retry_after_ms, core_ms, total_ms`; CS `react.signal_coalesced` (DEBUG, when multiple incoming signals share a throttled frame): `conv, signals, msgs`; core `react.applied`: `trace_id, conv, batch_n, status, msgs` as `msg:seq` pairs (each message that really changed, with the highest seq written to it; a replay lists none), `rejected, signals_enqueued, server_ts, db_ms, replayed` (the ops answered from an earlier commit, cut at 20 then `+N`: a resend answers the seq of its first commit and writes nothing); core `react.logged` (DEBUG, one line per `react_ops` row written, after the commit: `conv, msg, seq, op, amount, user_hash`; debug because a hot message would make the log the cost); core `react.held_scan` (INFO, when one held-count read went through at least 1000 add rows: `conv, msg, user_hash, rows, ms`) and `react.clear_mismatch` (WARN: a clear's amount hint differs from what the server counted; the server uses its own count); core `react.pull` (one per `GET /reacts/log`): `trace_id, user_hash, conv, since, rows, more, bytes, status, ms`; core `react.resync_required` (INFO): `trace_id, user_hash, conv, since, log_start_seq, last_seq`; core `react.pull_held_by_xmin` (DEBUG): `conv, since, held`, written when rows after `since` were visible but held back by the txid filter; core `react_log.retention` (INFO): `pruned, chats, max_pruned_seq, retention`, written by the hourly prune when it deleted rows; `chats` is how many chats' `react_pruned_seq` the run moved, `max_pruned_seq` the highest it set). The CS sends its trace id in the `traceparent` header and the core restores it, so one grep joins both hops. INFO when the status is not `OK`, DEBUG when it is (`CHAT_LOG=debug`; the live harness sets it). `ops` lists `client_react_id`s cut at 20 then `+N`; users appear only as `user_hash` (first 12 hex of sha256), never message text | `grep <trace-id> .run/live/*.log` |
| ZL-M7 vars | `ack_ms` (CS) and `send_ms` (core) histograms with `le`, `p50_ms`, `p99_ms`; `pg_pool`; `runtime`; `members_loads`; `retry_budget_exhausted` | `bin/chat slo --url http://127.0.0.1:9101 --window 30s` → SLI, burn rate, PAGE/TICKET/ok |

`scripts/demo.sh status` prints each node's `/readyz`. Try `docker compose pause redis`, then `status`: every node is
up but not ready, and the body names Redis. `docker compose unpause redis` and they recover. Every log line carries
`node=` and `role=`.

Startup guards (ZL-M6): a second core or CS with a `--node` name already live elsewhere refuses to start (cores check
`seq:cores`, a CS checks `PUBSUB NUMSUB cs:<node>`), and a core refuses a database whose `partition_epoch` row count
differs from `conversation.Partitions`. Running cores skip the per-message outbox `pg_notify` and poll the durable rows
every 100ms; membership invalidations still use NOTIFY.

## Observe: reactions in Grafana (test and dev only)

Every tap of a reaction leaves numbers (counters and histograms on `/metrics`), log lines keyed by `trace_id`
(`react.batch` on the CS, `react.applied` and `react.pull` on the core) and, when the client runs with
`CHAT_OBSERVE=1` / `?observe=1`, client events and gauges from the collector (`pnpm observe` in `frontend/`, port 7090).
`deploy/observe/` shows them all in one place. It is its own compose project (`chat-observe`, containers named
`chat-observe-*`), so the Postgres/Redis compose, `scripts/demo.sh down` and the chaos suites never start or stop it.
It is for a laptop: Grafana lets anyone open it as admin, and everything binds 127.0.0.1.

```bash
scripts/demo.sh up && scripts/demo.sh observe up    # Grafana :3000, Prometheus :9090, Loki :3100, Alloy :12345
pnpm --dir ../frontend observe                       # optional: client events and gauges (collector :7090)
scripts/demo.sh observe down
```

| Piece | What it does |
|---|---|
| Prometheus (`prometheus.yml`) | Scrapes `/metrics` of the cores (8001-8003), the CS admin ports (9101, 9102), the live harness (18001, 19101) and the collector (7090) every 5 s. A node that is not running shows as down |
| Alloy (`alloy.river`) | Tails `backend/.run/*.log`, `frontend/.run/live/*.log` and `frontend/.run/observe/runs/*.ndjson` into Loki. Labels stay low-cardinality (`job`, `node`, `role`, `level`, `run_id`, `event`); `trace_id` stays in the line |
| Grafana (`grafana/`) | Provisions both data sources and the **Reactions** dashboard: ack p50/p99, rate limited by bucket, signals sent/merged/dropped, pull ms and bytes, client FPS and CPU per device, tap-to-paint p95, and a table of `react.batch` lines you filter with the `trace_id` box |

What to read from it: the counters (`react_acks`, `react_rate_limited`, `react_signals_*`, `react_pulls`) are cumulative, so the
panels show their `rate()`. The latency histograms keep the fixed buckets of `metrics.bounds` (1 ms ... 5 s), so a p99 is an upper
bucket bound, not an exact time (see `histogram_quantile`). The `/metrics` text has no client library behind it: `prom.go` walks
`expvar.Do`, so a new `expvar` var shows up without touching the exporter, but anything that is not a number, a map of numbers or
a histogram is skipped. Live harness runs set `CHAT_LOG=debug`; without it the OK lines of `react.batch` are not written, and the
table only shows the lines whose status is not OK.

## Security (ZL-M7)

ZL-M7 applied the security chapter of the CS-fundamentals handbook (`SRC/learning/chat/HANDBOOK-CHECKLIST.md`). Three
independent layers, each off by default so the demos and DeskFlow behave exactly as before:

**1. Authentication** (`internal/platform/auth`). Set `CHAT_AUTH_SECRET` on every core and CS. Then:

```bash
export CHAT_AUTH_SECRET=change-me-32-bytes-of-randomness!
scripts/demo.sh up
bin/chat cli --user alice --device phone --token "$(bin/chat token --user alice --device phone)"
bin/chat cli --user bob --device pc                       # no token: "bad HELLO", socket closed
curl -H 'X-Chat-User: alice' -H 'X-Chat-Device: x' 127.0.0.1:8001/media/<id>   # 401: the header is ignored
```

The CS verifies the device token (an HS256 JWT: alg pinned, signature, exp, iss, aud, then user AND device must match
HELLO) and signs every core call (`X-Chat-Sig`, HMAC over identity + method + path + time, 30s window); the core refuses
unsigned calls, a forwarding core re-signs. `/media` and `/keys` take the identity from `Authorization: Bearer <token>`.

**2. End-to-end encryption** (`internal/client/adapters/e2ee`, `internal/core/application/identity`, `internal/client/adapters/cryptosession`; design: `SRC/learning/chat/E2EE.md`).

```bash
# alice:  e2ee 1               → conv 1 is end-to-end encrypted from the next seq on
# alice:  send 1 only bob can read this
# bob sees: [conv 1 #5] alice@phone: 🔒 only bob can read this
psql postgres://chat:chat@localhost:55432/chat -c "SELECT seq, body, length(sealed) FROM messages WHERE conv_id=1"
# alice:  verify bob           → a 60-digit safety number; compare out of band, then `verify bob ok`
# DeskFlow (protocol v1) in conv 1 sees "(encrypted message: update your app to read it)" at the right seq
```

X3DH + Double Ratchet between devices carry Sender Keys; content is encrypted once per message with the sender's sender
key, so the Log still stores each message once. Files are encrypted before upload (64 KiB STREAM segments); the key, real
name and type travel inside the sealed message. The server keeps routing, ordering, dedupe, receipts and recall, and
can read none of the content (`TestServerNeverSeesPlaintext` scans Postgres, Redis and the pub/sub payload for a canary).

**TLS on the client socket** (ZL-M8, `internal/platform/tlsx`): `bin/chat cert` writes a self-signed certificate; start a CS with
`--tls-cert .run/tls/cert.pem --tls-key .run/tls/key.pem` and zcli with `--tls-ca .run/tls/cert.pem`. TLS 1.3 only; a
plain client is refused; the frames are unchanged because framing sits above the transport. TLS protects the network
hop (metadata, tokens, receipts too); E2EE protects content from the server.

**3. Tamper-evident audit log** (`internal/core/adapters/postgres/audit.go`). Every recall and every media read (refusals included) is
appended to `audit_log`, hash-chained (`hash = sha256(prev_hash ‖ record)`) and append-only by trigger.

```bash
bin/chat audit tail            # who did what to which object, never content
bin/chat audit verify          # ok: N rows, head <hash>   (copy the head somewhere the DB admin can't write)
```

Also from the handbook, outside security: SIGTERM now fails `/readyz` for `--drain-delay` (1s) before shutting down;
`--pg-max-conns` and `pg_pool` / `runtime` / `members_loads` on `/debug/vars`; single-flight on the membership cache;
the core directory scored by Redis' clock. Each has a test named in the reading order below (rows 30–37).

## Schema gaps (ZL-M9)

One guarded section at the end of `migrations/001_init.sql` closes the schema gaps the protocol work needs, plus the
store, relay and router code that keeps them consistent: identity (`users`, `devices`, `auth_sessions`, registered on
first send), `conversations` with member fields and a 1,000-member cap, durable receipt cursors flushed from Redis, the
`reacts` catalogue and `message_reactions`, the `observation_events` log with a `message_created` event on every append,
and the outbox re-keyed by `event_seq` with a leased relay (a slow fan-out no longer holds a transaction; an expired
lease is claimed again, and a late sweeper's token-checked delete cannot undo a newer claim). The migration is safe to
run twice and keeps outbox rows that were pending at upgrade. **Restart every core together**: a core still on the old
binary inserts outbox rows without `event_seq` and fails, so rolling mixed-version deploys are not supported for this step.

## Reaction synchronization (protocol v11)

Clients batch outgoing taps for 500 ms. An open chat reads the log in response to a `REACT_SIGNAL`, with one request in flight and at least 100 ms between request starts. Failed reads retain the cursor and retry with backoff.

The reads of the reaction log are described under "Reading the log" below (`GET /reacts/log`, react-log step 3). Reaction writes reuse their client reaction IDs across retries. The server records the ID in the same transaction as the mutation and keeps it for seven days.

### REACT write path: an append-only log (react-log, step 2)

A tap is one `INSERT` into `react_ops`, the log; its `id` is the tap's **seq**, made as `txid * 4096 + ordinal` (see "Reading the log"). `Frames.ApplyMessage` takes no lock on the message row and writes no `message_reactions` row and no `messages.reaction_revision` (nothing is summed on the server). Each message's ops run in one short transaction: take `pg_advisory_xact_lock(hashtextextended(user ':' conv ':' message, 0))` first (before the transaction has an xid), read membership and the message without locking, then dedupe on `(user, device, client_react_id)` and append one row per op. An add writes amount 1. A clear writes the amount the **server** counted (this user's adds of that emoji since their last clear of it); a clear of everything writes one row per emoji held, the last one under the op's own id so a resend finds it, and a clear with nothing to remove still writes a row of amount 0 so the resend replays. The advisory lock is per user per message on purpose: it orders only the same user's devices (an add on the laptop and a clear on the phone), so a clear can never miss an add, while twenty members tapping one hot message never wait for each other (`TestCrowdNoMessageLock`, `TestClearRacesAddSameUser`). The CS accepts HELLO version 11. An OK `REACT_ACK_BATCH` returns the batch's `ids`, `seqs` for applied ops as `{client_react_id, seq}` pairs, and `rejected` with final codes. A replay returns the seq of its first commit. A clear can include an `amount` hint. Other devices receive a `REACT_SIGNAL {conv, seq}`: the chat's log seq after the batch, no message ids (plus `effects`, the long-pressed messages, since the big effect is not in the log). A device whose cursor is already at `seq` does nothing; one behind it reads the log from its cursor. In large chats the CS coalesces signals per socket and conversation within its existing 500 ms window, keeping the highest seq and every long press. Clients read the log to update reaction counts. Migration 006 removes the legacy totals and revisions. History and getDifference send message data, and clients obtain reactions through the log. The `chat events` command displays the reaction log row ID.

### Reading the log: `GET /reacts/log` (react-log, step 3)

`GET /reacts/log?conv=&since=&limit=` replaces `POST /reacts/pull` (and its snapshot, `max_bytes` paging and `LOG_EXPIRED`). A client no longer asks "the counts as of revision N"; it asks "the rows of this chat after seq N" and sums them itself. The answer is `{status, rows:[{seq, msg, user, key, op, amount, at}], last_seq, log_start_seq, more}` with status `OK`, `RESYNC_REQUIRED` or `FORBIDDEN` (a non-member). `since` defaults to 0, `limit` to 500 and is capped at 500; a malformed `conv`, `since` or `limit` is a 400. A rejected op is a `react_ops` row (it keeps its dedupe answer) but never part of the log. Rows from the requesting account and device carry `client_react_id` when the row ID fits the client ID limit. This lets the sender reconcile an optimistic ADD or CLEAR if the pull arrives before the ACK. For a multi-row CLEAR, the original client ID is on the final row.

Why a plain `id > since` would lose rows, and what makes the cursor exact. A row becomes visible at COMMIT, not when it is written, so a transaction that wrote earlier can commit after one that wrote later. A reader that returned the later row and moved its cursor past the earlier one would never see it. The read therefore only returns rows whose `txid` (the writing transaction, stored by migration 004) is below `pg_snapshot_xmin(pg_current_snapshot())`, the oldest transaction still running: nothing from a transaction below that horizon can still appear. A row at or above it is held back until the horizon moves on, a few milliseconds for a tap, and `last_seq` follows the rule that makes this safe: it is the seq of the last row returned, and with no rows returned it stays at `since`, never past a row that was held back (`TestLogHoldsBackOpenTx` opens a real second transaction and leaves it open). `react.pull_held_by_xmin` (DEBUG) names the rows held back, so a slow transaction shows up in the logs.

That filter is exact only if seq order equals xid order, which a sequence does not give: a transaction that took the ids 51..62 can have a lower xid than one holding id 55, commit first, and the cursor would pass 55 for good. So a new row's id is **`txid * 4096 + ordinal`**, the ordinal being the row's place (0, 1, 2, ...) in its transaction (`opWriter`: the transaction reads its `xid * 4096` once, so every id is known before its INSERT and a message's rows go to Postgres in one batch, one round trip however many ops; a message's ops in one batch are one transaction, so more than 4096 on one message is a `bad_request`). Seq order is now the order transactions started writing, and a row that shows up later always has a higher seq than everything already returned (`TestLogNoLossWhenLowerXidCommitsFirst`: two real connections, the transaction with the lower xid commits first). The numbers stay below 2^53 (exact in JavaScript) while the txid is below 2^41. The sequence default of `react_ops.id` stays for rows written before this. One consequence: a clear counts "my adds since my last clear" in id order, and the advisory lock that orders one user's ops on one message must be taken before the transaction has an xid, so `ApplyMessage` takes it first (before it registers the device); otherwise a transaction could get the lower xid but the later turn (`TestApplyMessageTakesLockBeforeXid`). Two costs to watch, both measured rather than designed away: the held-count read goes through all of the actor's adds on the message (`react_held_rows`, `react.held_scan`; `BenchmarkHeldCounts` in `internal/core/adapters/postgres`), and any transaction left open in the cluster holds every log read back (`pg_oldest_xact_ms`).

How the read works (`postgres.Frames.Log`): one read-only transaction at REPEATABLE READ so the start, the end and the page are all as of one snapshot; membership first (`FORBIDDEN`), together with the chat's prune watermark. The page asks for `limit + 1` rows, and the extra one only tells `more` (no second query). Retention (`ReactLogPrune`, hourly, 7 days, logged as `react_log.retention`) deletes from the old end of the log and, in the same statement as the delete, raises `conversations.react_pruned_seq` (migration 005) to the newest id it removed for each chat. A `since` below a nonzero watermark has lost rows: the answer is `RESYNC_REQUIRED` with no rows, `log_start_seq = watermark + 1` and the newest `last_seq`, and the client marks the chat's older counts stale and reads again from `log_start_seq - 1`. A chat that was never pruned has watermark 0, so a client that has read nothing (`since = 0`) just gets its rows; its `log_start_seq` is the chat's first row (or `last_seq + 1` when it has none). Seqs of one chat have holes (the numbers jump between transactions).

## Distributed-systems lab (ZL-M8)

Two larger pieces from the handbook, each opt-in and each with a test that pins its failure scenario. (The read
replica and the etcd lease backend were also part of this lab; both were removed, see
`docs/qa/etcd-replica-removal-results.md`. Postgres is one container and leases live in Redis.)

```bash
scripts/k8s.sh up && scripts/k8s.sh drill && scripts/k8s.sh down   # kind: rolling restarts under load
```

- **Media saga** (`core/adapters/postgres/jobs.go`, `core/application/media/processor.go`): `complete` starts a job in the same transaction; every core's
  worker runs scan → preview → done, each step committed with the next. A file carrying the EICAR test string fails
  the scan for good and is **compensated**: preview deleted, original quarantined (`state = rejected`, never served or
  attachable), audit row. A crash between a step's effect and its commit just reruns the step (idempotent).
- **Kubernetes** (`deploy/k8s/chat.yaml`, `scripts/k8s.sh`): cores as a StatefulSet (stable names for `--node` and
  forwarding), CS as a Deployment, readiness on `/readyz`, liveness on `/healthz`, PDBs, `terminationGracePeriodSeconds`
  above the drain. The drill rolling-restarts every core and CS under `chat load`: 3,600 sent, 3,600 ACKed, **0 lost**,
  5 repaired by SYNC, 11 reconnects. A private kubeconfig in `.run/`, never yours.

## Load and stress test

The demos and drills are the **functional** tests: does each feature do the right thing, including under failure. `chat
load` is the **non-functional** one: how fast, how much, and whether it stays correct while busy.

```bash
scripts/demo.sh up
bin/chat load                                        # steps 50,100,200,400,800,1600 msg/s, 20s each, stop at the first failure
bin/chat load --steps 300,500,700,900 --keep-going   # measure every step even after one fails
bin/chat load --conv-size 5                          # groups of 5: each message is delivered 4 times
```

Each simulated user is a real v2 socket on a CS (HELLO, PINGs, reconnects, zcli's own backoff on `retry`). The run
seeds fresh conversations (ids from 1,000,000,000 up, in the demo database), ramps the target rate step by step, and
judges each step against an SLO: ACK p99 ≤ 500ms, DELIVER p99 ≤ 1s, ≤ 1% errors, no backlog. The **knee** is the
highest step that passed. Then it checks correctness: every ACKed message must reach every other member (live, or by
history like a real client repairs a gap) and be in the Postgres Log. The report is printed and saved to `.run/load-*.json`.

Three things in `internal/tools/load` matter more than the numbers:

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

| Delivery | Knee (3 runs) | What gives first | Correctness |
|---|---|---|---|
| direct (fast fan-out + outbox sweeper) | 800, 700, 400 msg/s | Tail latency, not throughput: most steps ACK the full target up to 700-800/s, but p99 jumps run to run | 198,000 messages, 0 lost |

Why, as far as measured (`pg_stat_activity` and `pg_locks` sampled during the runs):

- **Earlier direct mode serialized every commit on one lock.** `postgres.Messages.Append` sent a `pg_notify` per message so the sweeper
  woke up early. Every notifying transaction takes Postgres' single notification-queue lock (`AccessExclusiveLock` on
  `object pg_database 0`) at commit and holds it through its WAL flush, so commits on all 16 partitions take turns.
  It was the top wait by far: 1,310 samples, against 301 for `WalSync`. Running cores now skip it
  (`SkipNotify`) and direct recovery uses a 100ms poll with a 500ms row-age threshold. The store
  retains the transactional-notification path for the teaching lab; fast fan-out and durable outbox
  writes remain unchanged. Fresh measurements are in `docs/qa/QA-RECOVERY-2026-10-24.md`.

Exercises: compare the optional notification path with polling (commit contention versus recovery latency); count the round
trips one `Append` makes while it holds the `partition_epoch` row lock; set `autovacuum_vacuum_truncate = off` on
`outbox` and rerun the load test.

Direct cores also batch successful fast-path outbox cleanup: in steady state, flush at 128 hints
or every 10ms, with a 1,024-hint queue and synchronous overflow fallback. This reduces extra cleanup
commits; a failed batch leaves durable rows for the sweeper. Shutdown drains all remaining accepted
hints in one delete, so its final batch can exceed the steady-state limit of 128.
The SEND transaction and commit-before-ACK are unchanged.

The load report records wall/monotonic drift. A discrepancy over one second (for example host
sleep while encoded delivery timestamps keep aging) invalidates the timing window, clears the
reported knee, and exits nonzero. Keep the saved report as diagnostic evidence, not a capacity pass.

Laptop numbers are noisy: the same step passed in one run and failed in the next. Compare runs, not single numbers,
and stop what you don't use.

## A day in the life (`chat sim`)

`chat load` asks how fast the cluster can go. `chat sim` asks whether it is a good app for 1000 people. Each simulated
person is a real v2 socket with the client state a chat app keeps (a cursor per conversation, gap detection that
SYNCs, dedupe, zcli's resend backoff). They live in a social graph rather than one conversation each: 3 000 1-1 chats,
100 small groups, 10 work groups of 20-50, and one group of 50 (the v1 member cap). Twenty of them can be real DeskFlow chat runtimes.

```bash
scripts/demo.sh up
bin/chat sim --users 1000 --deskflow 20                                        # ~6 min; report in .run/sim-*.json
bin/chat sim --chaos "8s:kill cs-2,16s:start cs-2,30s:kill core-1,40s:start core-1"   # failures mid-peak
scripts/qa.sh                                                                  # every stage of docs/qa/QA-PLAN.md
```

The day runs as follows:
1. A 20s login storm.
2. Two minutes of steady traffic, one message per 20s per online person.
3. A one-minute peak at one per 5s. Halfway through it, 30% of all sockets drop at once.
4. A 30s cooldown.

Throughout, 5% of people per minute go offline for 5-40s and catch up through getDifference and history. 60% read what arrives,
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
    them from a per-socket flusher (`Server.queueCursor`).
  - The 320 receipt lookups for one group message are one query (`chat.senderCache`).

## How to read the source

Read in **the order a message travels**. Each step is one small file, and every function has a
comment explaining what it does, why, and which artifact node or edge (①–⑭) it is.

| Step | File | Read it for | Ask yourself |
|---|---|---|---|
| 0 | `migrations/001_init.sql` | The 3 tables. `PRIMARY KEY (conv_id, seq)`, the dedupe index on `(sender_user, sender_device, client_msg_id)`, `partition_epoch` | Why is the message stored once, not once per member? |
| 1 | `internal/contract/proto/frame.go`, `messages.go`, `envelope.go` | How bytes on a TCP stream become messages; every frame type; the core → CS envelope and identity headers (moved here in ZL-M6, so the CS no longer links the store or pgx) | What happens if `MaxFrame` is removed? |
| 2 | `internal/cs/adapters/tcp/server.go` → `handle`, `dispatch`, `relay`, `deliver`; `internal/cs/adapters/corehttp/client.go` → `Call` (+ `internal/platform/breaker`); `internal/cs/adapters/redis/subscriber.go` | The socket lifecycle: HELLO → HELLO_OK queued → register → read loop → cleanup; a re-subscribed delivery channel closes every socket (ZL-M6) | Why is retrying `/send` on another core safe? Why must HELLO_OK be queued before `add`? Why does a silent Redis reconnect lose messages without that close? |
| 3 | `internal/cs/adapters/tcp/session.go` | The outbox: one writer per socket, never block, cut slow clients | Why not just make `enqueue` block? |
| 4 | `internal/contract/presence/presence.go`, `internal/cs/adapters/redis/presence.go` | Who is on which CS: a hash with a TTL, plus compare-and-delete; HELLO `Register` claims, PING `Refresh` only keeps alive (ZL-M6) | Why must `Unregister` compare the node? What did a late PING from a dead socket do before `Refresh`? |
| 5 | `internal/core/adapters/http/chat/handler.go` → `handleSend`; `internal/core/application/chat/send.go` → `SendService.Execute`; `internal/core/adapters/http/chat/forward.go` → `Forwarder.Send` | authorize → find the owner → local or forward → ACK → fan-out | Why ACK first and fan out in the background? |
| 6 | `internal/core/application/chat/sequencer.go` | seq in memory per conv, loaded from the Log, reset on error | Why is the cache "only a speed-up"? |
| 7 | `internal/core/application/chat/ownership.go` → `Tick`, `TryAcquireWithinShare`; `internal/core/adapters/redis/leases.go`, `peers.go` | Lua acquire/renew/release, epochs that only grow; the live-core directory `seq:cores` and fair-share `Tick` (shed above ceil, fill to floor, then one at a time), `TryAcquireWithinShare` (ZL-M6) | What if a core freezes for 5s and wakes up? Why is handing a partition over safe without any lock? What did the router's on-demand acquire do to a hand-off before it respected the share? |
| 8 | `internal/core/adapters/postgres/messages.go` → `Append` | dedupe → fencing UPDATE → INSERT → COMMIT, in that order | Swap steps 1 and 2: what breaks? Why is `sender_user` in the dedupe key? |
| 9 | `internal/core/application/delivery/fanout.go` (`groupByNode`); `internal/core/adapters/redis/recipients.go`, `publisher.go` | members → one pipeline (every inbox pointer + every registry lookup + the sender's cursor) → group by CS node (`targetsByNode`) → one pipeline of PUBLISHes (ZL-M6) | 200 members on 3 CS nodes: how many PUBLISHes, and how many Redis round trips (before ZL-M6: ~600)? Why must a script inside a pipeline use EVAL, not EVALSHA? |
| 9b | `internal/core/adapters/postgres/outbox.go` → `ClaimStale`, `listen.go` → `Listen`, then `internal/core/application/delivery/sweeper.go` | Transactional outbox + bounded polling; optional NOTIFY lab (ZL-M2/M2b) | Why must the outbox row be in the SAME transaction as the message? Why keep polling if NOTIFY works? |
| 10 | `internal/core/adapters/redis/inbox.go` | Pointers and cursors; the Lua `max` that is the read-receipt "CRDT" | Why doesn't a late READ 5 undo READ 10? |
| 11 | `internal/client/application/state.go`, `engine.go` | Next/Duplicate/Gap, saved outbox, `send` → `pump` (one SEND_BATCH in flight per conversation) → `onAckBatch` → `resendLater`, `requestSync` / `onSyncResult` | Why is the outbox saved *before* the socket write? Why does one batch in flight per conversation keep the order without `dev_seq`? |
| 11b | `internal/client/adapters/tcp/lag.go` | A latency simulator that keeps frame order | Why would a reordering simulator be useless? |
| 12 | `cmd/chat/main.go`, `ops.go`; `internal/platform/observability/metrics` | Wiring and shutdown order; health, readiness and expvar counters (ZL-M6) | Why release leases *after* the HTTP server stops? Why must the lease loop NOT use the signal's context? Why are liveness and readiness two endpoints? |
| 13 | `internal/core/adapters/postgres/media.go` | Media rows: `CreateMedia` (content addressing), `MarkChunk`, `CanReadMedia`, `AttachmentFor` (ZL-M3) | Why is the sha256 index per owner, not global? Why must the sender be able to READ a file to attach it? |
| 14 | `internal/core/adapters/http/media/handler.go`, `internal/core/application/media/upload.go` | The HTTP media service: chunk PUT (temp → fsync → rename → mark), status bitmap, `complete`, Range GET and its safety headers | Swap "rename" and "mark" in `handlePutChunk`: what does a crash do now? Why serve `text/html` as `application/octet-stream`? |
| 15 | `internal/client/adapters/http/upload.go` | The client half: hash → POST → status → PUT only the missing chunks → complete; transient failures can use explicitly configured fallback cores | Why does running `Upload` again after any failure resume instead of restarting? |
| 16 | `internal/core/adapters/postgres/recall.go` + `messages.go` `Append` step 2b | Recall rules under a row lock (`lockRecallable`), then blanking the original in the same transaction (`blankRecalled`) (ZL-M4) | A recall's ACK is lost and it's retried: why does it get a duplicate ACK instead of `not_allowed`? |
| 17 | `internal/core/adapters/http/chat/handler.go` → `validSend`; `forward.go` | A recall carries no text or file; the owner's `not_allowed` survives forwarding | What would the client do if a forwarded refusal came back as `retry`? |
| 18 | `internal/cs/adapters/tcp/session.go` + `server.go` `handle` / `deliver` / `relay` | v5 push: per-socket update queue, 200 ms reorder buffer, pts dedupe, MSG_BATCH, SYNC_NEEDED; HELLO pts clamped to the server's | Why must a late update below the highest written pts still go out, and a second copy not? |
| 19 | `internal/core/adapters/redis/receipts.go`, `internal/core/adapters/postgres/reads.go` → `SendersIn` | Receipt cursors in `rcpt:{conv}` (Lua max that returns the old value) and "who sent (old, new]?" | Why is the receipt hash keyed by conversation when every other inbox key is keyed by user? |
| 20 | `internal/core/application/chat/receipts.go` → `cursorRequest`, `moveReceipts`, `notifyReceipt`; `internal/core/application/chat/difference.go` → `receiptsOf`; `internal/core/application/delivery/receipts.go` → `DeliverReceipt` | Clamp → merge → 204 → background RECEIPT to senders only; snapshot in getDifference and history | 500 members, carol reads: how many RECEIPT frames, to whom? |
| 20c | `migrations/001_init.sql` (trigger) → `internal/core/application/conversation/cache.go`, `internal/core/adapters/postgres/membership.go` | Membership through a cache, invalidated by NOTIFY, backstopped by a TTL (ZL-M6) | Why drop the WHOLE cache on reconnect? Why must a load that overlapped an invalidation not be stored? |
| 20b | `internal/core/application/chat/difference.go` → `cutByBytes`; `internal/core/adapters/http/chat/difference.go` → `UpdateSize` | A getDifference page is cut by encoded bytes as well as updates, receipts included (ZL-M6 for SYNC, v1/1 for getDifference) | 200 bodies of 4000 `"`: why did this lock every member out of the conversation, and why must a page never be empty? |
| 21 | `internal/client/application/engine.go` → `scheduleDelivered`, `Recall`; `internal/client/adapters/terminal/render.go`, `repl.go` | The client side: debounced DELIVERED, recall display, receipt lines | Why one DELIVERED per burst, carrying the cursor at fire time? |
| 29 | `internal/tools/load/load.go`, `device.go`, `check.go` | The stress test: open-loop schedule, per-step SLO verdict, a device that resends like zcli, the after-run accounting of every ACKed message | Why measure latency from the due time and not the send time? What would a 50ms fixed retry do to the numbers? |
| 30 | `internal/client/application/state.go` → `Save`; `internal/client/adapters/filesystem/state.go` → `saveDurably` | temp → fsync → rename → fsync dir (ZL-M7 A1) | What does `rename` alone survive, and what does it not? Why must a failed fsync stop before the rename? |
| 31 | `cmd/chat/ops.go` → `drainAfter` | SIGTERM fails `/readyz` first, serves for `--drain-delay`, then shuts down (A2) | What does a load balancer do with requests it routed during its probe interval if you shut down at once? |
| 32 | `internal/core/application/conversation/cache.go` → `Members` (singleflight) | One Postgres load per cold miss, whatever the concurrency; the key carries the invalidation generation (A3) | Why would a key without `gen` hand a stale list to a caller that arrived after the invalidation? |
| 33 | `internal/core/adapters/postgres/outbox_test.go`, `pool_test.go` | READ COMMITTED + UNIQUE backstops vs SERIALIZABLE 40001; EXPLAIN-pinned index plans; pool exhaustion made visible (A4, A6) | Which line of `Append` depends on READ COMMITTED re-reading a row after a lock wait? |
| 34 | `internal/core/adapters/postgres/audit.go` | Hash chain, advisory lock, append-only trigger, `VerifyAudit` (A8) | Why are database permissions alone not enough, and what does the chain add? |
| 35 | `internal/platform/auth/auth.go` | JWT validation order, signed core calls (A9) | Why is `alg` pinned instead of read from the token? What does the 30s window allow, and why is it harmless for SEND? |
| 36 | `internal/core/adapters/redis/peers.go` | The core directory on Redis `TIME` (A20) | A core's clock is an hour behind: what did fair share do before, and now? |
| 37 | `internal/client/adapters/e2ee/*`, `internal/core/application/identity`, `internal/core/adapters/http/keys`, `internal/client/adapters/cryptosession/session.go` | X3DH, Double Ratchet, Sender Keys, STREAM files, the key directory and mailbox | Why one ciphertext per message and not one per device? |
| 38 | `internal/platform/ring/ring.go`; `internal/client/adapters/tcp/conn.go` → `dialOrder` | Consistent hashing with virtual nodes; zcli `--cs-pick ring` (A11) | 4→5 nodes: why does the ring move ~20% of users and `% n` ~80%? Why do the 16 partitions stay `% 16`? |
| 39 | `internal/platform/observability/metrics/histogram.go`; `cmd/chat/slo.go` | Bucketed ACK/SEND latency, `chat slo` burn rate (A13) | Why does a 2% slow tail barely move the mean but page you at 99.9%? What does a burn rate of 14.4 mean? |
| 40 | `internal/cs/application/session/retry.go`; `internal/cs/adapters/tcp/server.go` → `relay` | Failover retries capped at ~10% of calls (A14) | All cores answer 503: how many calls per request without the budget, with it? Why is dropping the retry safe? |
| 41 | `internal/platform/observability/trace`; `withTrace` in `internal/core/adapters/http/chat/handler.go`; `internal/core/application/delivery/scheduler.go`; `relay`, `deliver` in `internal/cs/adapters/tcp/server.go` | A W3C traceparent from the CS to the delivering CS; `CHAT_LOG=debug` (A19) | Why does the fan-out's detached context need the trace put back? Why is a trace id a log field and never a metric label? |
| 42 | `internal/core/adapters/postgres/jobs.go` → `RunJob`; `internal/core/application/media/processor.go` | The media saga: claim with SKIP LOCKED, one step per transaction, compensation (ZL-M8) | Why no transaction around the whole workflow? What makes rerunning a step after a crash safe? Why quarantine instead of delete? |
| 45 | `deploy/k8s/chat.yaml`, `scripts/k8s.sh` | StatefulSet vs Deployment, probes, PDB, grace period, NodePort through a rolling restart (ZL-M8) | Why must the cores be a StatefulSet? Why would `kubectl port-forward` break the drill? |
| 46 | `deploy/pg_hba.conf`, `docker-compose.yml` (`app` profile) | Postgres, Redis and app containers | Why bind demo service ports to loopback only? |
| 47 | `internal/tools/sim` (`user.go`, `sim.go`, `observe.go`) | A day in the life of 1000 people: the client state machine, phases, churn, the storm, the SLO judge, the log audit | Why does a receipt count only when it newly covers one of your own messages? Why copy the ACKs before reading the Log? |
| 48 | `internal/core/application/chat/receipts.go`, `senders.go`; `delivery.Scheduler.ReceiptJob`; `internal/cs/adapters/tcp/server.go` → `queueCursor` | Receipts in their own bulkhead with a shared sender lookup; cursor updates off the SEND path | Why can a cached sender list never go stale? Why is it safe to drop the DELIVERED values in between? |

For a single-page picture of every component, data store, frame and flow (with Mermaid diagrams to redraw), see `learning/chat/SYSTEM-MAP.md`.

After that, read `learning/chat/ZL-M1.md` §3: 8 bugs a reviewer found in this code, each with its failing test. Good practice: read the bug, find it in `git log -p`, and predict the fix before reading it.

Then read the tests as **specifications**: each test comment names the failure scenario it pins
(for example `store_test.go` TestAppendFencesOldEpoch = "old owner wakes up after a GC pause").

### Map to the artifact's edges

| Edge | Where |
|---|---|
| ① socket | `tcp.Conn` ⇄ `Server.handle` |
| ③ register / heartbeat | `Server.handle` + `dispatch(Ping)` → `Presence.Register` |
| ④ CS → Router | `corehttp.Client.Call` |
| ⑤ Router → Sequencer owner | `SendService.Execute` / `Forwarder.Send` |
| ⑥ ⑦ append + dedupe | `postgres.Messages.Append` (one transaction) |
| ⑨ ACK | `handleSend` → `Server.relay` → client |
| ⑩ registry lookup | `Fanout.Deliver` → `Presence.Lookup` |
| ⑪ MSG_BATCH batch per node | `Fanout.Deliver` PUBLISH → `Server.deliver` → `session.push` |
| ⑫ inbox pointer | `Inbox.Bump` |
| ⑭ getDifference / history | `DifferenceHandler` (`GET /difference`, `GET /history`) |
| ⑮ media | `http/media` `Handler` (`/media/*` on every core sharing storage) ← `clienthttp.UploadWithToken` (optional configured fallbacks); messages carry only `attachment` (ZL-M3) |
| recall (on ⑥⑦ ⑪) | `postgres.Messages.Append` (`lockRecallable`, `blankRecalled`) → normal fan-out (the v1 rewrite of a recalled message is gone with the v1 frames) |
| receipts (on ③-style cursors + ⑪) | DELIVERED/READ → `ReceiptService.moveReceipts` → `Inbox.MoveReceipts` (`rcpt:{conv}`) → `notifyReceipt` → `Fanout.DeliverReceipt` → `Server.deliver` (ZL-M4) |
| ③ device credential (ZL-M7) | HELLO `token` → `Server.authenticated` (`auth.Verify`); `/media` and `/keys` via `auth.Caller` |
| ④ ⑤ signed identity (ZL-M7) | `corehttp.Client.Call` / `Forwarder.Send` → `auth.SignRequest`; `requireSigned` |
| E2EE key directory (ZL-M7) | `identity.KeyService` (`/keys/*` on every core) ← `cryptosession.Crypto`; sealed bytes ride ⑥⑦ ⑪ ⑭ unchanged |
| ② ⑬ ⑯ | Not built: no HTTP API gateway, push or control plane |

## Design patterns in this code

Most patterns here are **distributed-systems patterns**: they solve "the network and processes
fail" problems. A few are classic code-level (GoF) patterns. Each row names the exact place.

### Distributed-systems patterns

| Pattern | Problem it solves | Where |
|---|---|---|
| **Idempotency key / Idempotent receiver** | A retry must not create a second message | `client_msg_id` made in `Repl.command`; dedupe in `postgres.Messages.Append` (unique index on user+device+id) |
| **Outbox (client side)** | A message the user typed must survive a crash or quit | `client/application/state.go` `Outbox` + `Save` *before* `pump` writes to the socket |
| **Per-key serial queue** | Retries must not reorder messages | `Engine.pump` / `finish`: one in-flight message per conversation |
| **Leader lease + fencing token** | Exactly one owner per partition, even when an old owner wakes up | `core/adapters/redis/leases.go` (lease, epoch) + `partition_epoch` check in `postgres.Messages.Append` |
| **Fair-share rebalancing (graceful handoff)** | A restarted or added core must get work, not just forward | `OwnershipManager.Tick` + `seq:cores` heartbeats: target `floor..ceil(16/n)`, surplus `handOff` highest first; safe *because of* fencing, "graceful" only removes retries (ZL-M6) |
| **Membership by heartbeat (TTL directory)** | Know how many peers are alive without a coordinator | `seq:cores` sorted set, score = expiry; `Heartbeat` prunes, `LivePeers` reads (ZL-M6) |
| **Partitioning by key / Single writer** | Ordering without a distributed lock | `PartitionOf(conv)`; one Sequencer owner per partition; per-conv mutex in `Sequencer.Append` |
| **Request forwarding (smart routing)** | Any node can take a request, only the owner may execute it | `SendService.Execute` (`core/application/chat/send.go`) → `Forwarder.Send` (`core/adapters/http/chat/forward.go`) |
| **Publish–subscribe** | Fan-out without knowing socket details | `Fanout.Deliver` (`core/application/delivery/fanout.go`) PUBLISH `cs:<node>` → `Subscriber.Subscribe` (`cs/adapters/redis`) and `Server.deliver` (`cs/adapters/tcp`) |
| **Fan-out on write (pointers) + fan-out on read (payload)** | Large groups without copying bodies | `Inbox.Bump` (`core/adapters/redis/inbox.go`, a pointer per member) vs `Messages.Range` (`core/adapters/postgres/reads.go`, one copy, read on SYNC) |
| **CRDT: max-register** | Read receipts that converge in any order | `maxScript`, `hashMaxScript` in `core/adapters/redis/inbox.go` |
| **Compare-and-set / compare-and-delete** | Don't delete what you no longer own | `unregisterScript` and `refreshScript` in `cs/adapters/redis/presence.go`, lease `renewScript` / `releaseScript` in `core/adapters/redis/leases.go`, `OwnershipManager.drop(p, epoch)` (ZL-M6) |
| **Anti-entropy (gap detection + sync)** | Repair whatever push delivery missed | zcli's inbound queue (`client/application/inbound.go`): a pts gap open 500 ms → getDifference; getDifference on connect and on `SYNC_NEEDED`; a re-subscribe on the CS forces every client through it (`Server.resubscribed`, ZL-M6) |
| **Circuit breaker** | A hung peer must cost its callers nothing after the first few timeouts | `internal/platform/breaker` (closed → open after 3 transport failures → one probe after 2s), one per core in `corehttp.Client.Call` and per owner in `Forwarder.Send` (ZL-M6) |
| **Retry with exponential backoff + jitter** | Recover without a thundering herd | `application.Backoff`, `tcp.Conn.Run`, `Engine.goBack` |
| **Bounded queue / Backpressure / Load shedding** | One slow client can't sink the node | `cs/adapters/tcp/session.go` outbox (256) that closes the socket when full, now logged and counted (`cs_outbox_full`, ZL-M6) |
| **Bulkhead (spill to the durable path)** | Limit how much any one thing can consume | Fan-out: `delivery.Scheduler.Background` holds at most `MaxFanouts` (256) jobs; when full the message is left to the outbox sweeper and receipts are dropped (the SYNC snapshot repairs them) (ZL-M6). On the CS, `MaxConns`, `maxHelloFrame` and the per-session queue are admission limits rather than compartments: chat and media still share one server and one pgx pool |
| **Pipelining (batch round trips)** | Pay network latency once per batch, not once per item | `Fanout.Deliver`: two Redis pipelines per message whatever the group size (ZL-M6) |
| **Cache-aside + invalidation (with a TTL backstop)** | Stop asking Postgres "is X a member?" on every request and message, without serving stale access for long | `internal/core/application/conversation/cache.go`: read-through cache; a `conv_members` trigger NOTIFYs `members` on commit → `Invalidate`; a reconnect drops everything; 30s TTL for lost notifications; a load that raced an invalidation is not stored (ZL-M6) |
| **Transactional outbox + relay** | "Saved" and "will be delivered" must be one atomic fact | `outbox` row inserted in `postgres.Messages.Append`'s transaction; `delivery.Sweeper` delivers rows whose core died |
| **Wake-up signal + polling fallback** | React in ms without trusting a lossy signal | The optional lab uses transactional `pg_notify` → `delivery.Sweeper` + `Pool.Listen` / `wake`. Running cores use `Run`: 100ms polls, rows aged at least 500ms; no global notification lock on SEND commits |
| **Competing consumers (`SKIP LOCKED`)** | Several sweepers share one backlog without double work | `postgres.Pool.ClaimStale` `FOR UPDATE OF o SKIP LOCKED` |
| **Rate limiting (token bucket)** | One device can't flood the cores; a burst still goes through | `cs/application/session/rate.go` per-session bucket checked before any core call; `rate_limited` + `retry_after_ms`, rewritten to `retry` for v1 (ZL-M6) |
| **Sliding window + go-back-N** | Pipeline sends, recover from one failure in order | `Engine.pump` (window), `onSendFailed` → `goBack` |
| **Per-sender ordering** | A device's messages commit in the order it typed them | One SEND_BATCH in flight per conversation (`application.Engine.pump`); the batch commits in one tx (`postgres.Messages.AppendBatch`) |
| **Per-item retry backoff** | Poison rows can't starve a retry queue | `outbox.attempts` / `next_try` in `postgres.Pool.ClaimStale` |
| **Request coalescing (one in flight)** | 50 gaps must not become 50 SYNCs | `Engine.RequestSync`; cleared by the answer **or** by an `ERROR{conv_id}` (`Engine.onSyncFailed`, ZL-M6) |
| **Claim-check (reference, not payload)** | A 200 MiB video must not block the chat pipe | `proto.Attachment` in `SendMsg`/`Message`; bytes go to `/media/*` over HTTP (ZL-M3) |
| **Resumable upload / checkpointing** | A crash or lost network must not restart a 200 MiB upload | `media_chunks` rows → `handleStatus` bitmap → `clienthttp.Upload` sends only missing chunks. `UploadWithToken` can retry each idempotent HTTP request once per configured fallback core on transport/temporary-service failure; permanent refusals stay final |
| **Content addressing** | The same file must map to the same upload, so a re-upload is free and a lost id is recoverable | `UNIQUE (owner, sha256)` + `postgres.Pool.CreateMedia` `ON CONFLICT … RETURNING` |
| **Idempotent PUT** | A retried chunk must not corrupt or double-count | `handlePutChunk`: same index → same file path, `MarkChunk` `ON CONFLICT DO NOTHING` |
| **Write-then-publish (temp + fsync + atomic rename)** | Never record or serve bytes that aren't fully on disk | `handlePutChunk` and `assemble`: temp file → `Sync` → `Rename` → only then the DB row |
| **End-to-end checksum** | Catch corruption a hop-by-hop check misses | `X-Chunk-Sha256` per chunk + whole-file sha256 in `handleComplete` |
| **Bounded response size (paging by bytes)** | One answer must fit the wire, whatever the data looks like | `pageByBytes` (`core/adapters/http/chat`): rows **and** encoded bytes, at least one row, `more` flag (ZL-M6) |
| **Bounded request size** | One request can't make the server reserve or hash unbounded data | `MaxSize` (413) checked in `handleCreate`; `LimitReader(expect+1)` per chunk; `maxMeta`; every chat endpoint through `httpx.DecodeBody` (≤ 1 frame), ids ≤ `maxClientID` (ZL-M6); server header/idle timeouts (`newServer`) |
| **HTTP Range (partial content)** | Seek a video without downloading all of it | `http.ServeContent` in `handleGet` (206, 416, `If-Range` on the `ETag`) |
| **Command as event (soft delete + tombstone)** | Withdraw content from devices that saw it and from ones that catch up later | Recall row (`kind='recall'`) + blanked original in one transaction (`postgres.Messages.Append`) (ZL-M4) |
| **Pessimistic row lock** | Two devices recalling one message at once | `lockRecallable` `SELECT … FOR UPDATE` + `messages_recall_once` partial UNIQUE index as backstop |
| **Targeted notification (interest set)** | Avoid O(n²) receipt traffic in groups | `postgres.Messages.SendersIn` → `Fanout.DeliverReceipt`: only senders of newly covered messages |
| **Debounce** | 50 deliveries must not become 50 DELIVERED frames | `Engine.scheduleDelivered` (one timer per conversation, cursor read at fire time) |
| **Snapshot repair (state over events)** | Best-effort notifications can be lost | Receipt snapshot in getDifference and history (`receiptsOf`) |
| **Tolerant reader / version negotiation** | New features without cutting off old clients | `HELLO.v` checked at HELLO; frame numbers append-only, removed frames reserved and answered `bad_request` (v5 dropped the v1-v4 rewrites) |
| **Health check (liveness vs readiness)** | Restart what is dead, route around what is only unready | `/healthz` vs `/readyz` with the failing dependency named (`cmd/chat/ops.go`, ZL-M6) |
| **RED metrics** | See rate, errors and duration without a log search | `internal/platform/observability/metrics` (expvar): `sends` by result, `fanout_ms_sum`/`count`, gauges for in-flight work and backlog (ZL-M6) |
| **Graceful drain** | Shutdown without losing in-flight work | `cmd/chat/main.go` `runCore`: HTTP Shutdown → sweeper → fan-outs (`rt.Wait`, which also closes the bulkhead) → lease loop → `Release` (2s deadline). The lease loop runs on its own context so it keeps renewing through the drain (ZL-M6; `TestCoreDrainKeepsLeases`); `cs.Serve` waits for every socket's registry cleanup before returning |

### Security patterns (ZL-M7)

| Pattern | Problem it solves | Where |
|---|---|---|
| **Bearer token, validated in a fixed order** | Identity must come from something the client can't forge | `auth.Verify`: shape → alg pinned → constant-time signature → exp/iat → iss/aud → sub+dev |
| **Request signing (HMAC + timestamp)** | "Only the CS can reach the core" was an assumption | `auth.SignRequest` / `VerifyRequest`, `requireSigned` |
| **Hash-chained, append-only log** | Detect edits and deletions, even by a database admin | `postgres` `appendAudit` (advisory lock = one writer), trigger `audit_log_append_only`, `VerifyAudit` |
| **Fail closed on the audit path** | An access without its record is what audit exists to rule out | `handleGet` (`core/adapters/http/media`): no audit row → 503, no bytes |
| **X3DH + Double Ratchet** | Agree a key with an offline device; forward secrecy + post-compromise security | `e2ee.StartSession` / `AcceptSession`, `Session.Encrypt/Decrypt` |
| **Sender Keys** | One ciphertext per message, so the Log stores it once | `e2ee.SenderKey`; distributed via `/keys/mail` before first use; rotated when a device leaves (`Crypto.Seal`) |
| **Encrypt exactly once, save key state before use** | A retry must resend the same bytes, never reuse a message key | `Engine.sealIfE2EE` (before `Enqueue`/`Save`), `Crypto.saveLocked` before returning ciphertext |
| **Competing consumers for one-time keys** | Two initiators must never get the same one-time prekey | `postgres.Pool.Bundles`: `DELETE … FOR UPDATE SKIP LOCKED RETURNING` |
| **Envelope (per-file key inside the message)** | Encrypt a 200 MiB file once, share its key in a few bytes | `terminal.encryptFile` + `sealedFile.Key`; `e2ee.EncryptStream` (`client/adapters/e2ee`) (STREAM, truncation-proof) |
| **Graceful degradation for old clients** | v1 can't decrypt but must not see a seq hole | Was `forPreV3` (removed in v5 with the old clients) |

### Scale and operability patterns (ZL-M7)

| Pattern | Problem it solves | Where |
|---|---|---|
| **Consistent hashing + virtual nodes** | Membership changes must move ~1/N keys, and load must be even | `internal/platform/ring`; zcli `--cs-pick ring` (measured: 18% vs 80% moved; max/min load 1.24 vs 13.7) |
| **Single-flight** | A cold or just-invalidated key must not stampede the database | `conversation.MembershipCache.Members` (`singleflight`, key = conv@gen) |
| **Retry budget** | Failover must not multiply load when every backend is struggling | `session.RetryBudget` (`cs/application/session/retry.go`) (1.11 vs 3.0 calls per request with all cores busy) |
| **Histogram + burn-rate alerting** | Averages hide tails; CPU is not what users feel | `metrics.Histogram` (`ack_ms`, `send_ms`), `chat slo` |
| **Context propagation (trace id)** | Follow one request across processes | `internal/platform/observability/trace`, `traceparent` header, `Envelope.Trace` |
| **Readiness drain** | Deploys must not reset in-flight requests | `drainAfter` (+ `stop_grace_period` in the `app` compose profile) |
| **Saga (orchestrated) + compensation** | A multi-step workflow without a distributed transaction | `postgres.Pool.RunJob` + `appmedia.Processor`: one local transaction per step, compensation on permanent failure (ZL-M8) |
| **Quarantine instead of delete** | A rejected original is still evidence | `media.state = rejected`: never served or attachable, kept on disk |
| **StatefulSet for identity, Deployment for interchangeable pods** | Stable node names where peers address each other | `deploy/k8s/chat.yaml` |
| **Bulkhead per workload** | Best-effort work (receipts) must not take the slots or connections messages need | `Scheduler.receiptSlots` vs `Scheduler.slots`; `maxSenderLoads` caps receipts' Postgres connections |
| **Coalescing (last value wins)** | A burst of idempotent updates must cost one call, not fifty | `Server.queueCursor`: DELIVERED/READ max-merged per conversation |
| **Cache of immutable facts** | Hundreds of readers ask the same question about the same committed range | `chat.senderCache` (+ single-flight) |
| **Namespaced pub/sub** | Pub/sub ignores the Redis DB: two environments on one server must not hear each other | `proto.ChannelIn(db, node)` |

### Code-level (GoF and friends)

| Pattern | Where | Note |
|---|---|---|
| **Adapter** | `Server.dispatch` / `relay` | Translates the frame protocol to the core's HTTP API and back |
| **Facade** | `chat.Handler` (`core/adapters/http/chat`) | Four endpoints hide Sequencer, Leases, Store, Fan-out and Inbox |
| **Producer–consumer** | `session.enqueue` / `writeLoop` | Many producers, a single socket writer |
| **Observer (callback)** | `NewLeases(..., onLost)` → `Sequencer.Forget` | Leases notifies the Sequencer without importing it |
| **Dependency injection (constructor)** | `chat.Config`, `tcp.Config`, every `New(...)` | Wired once in `main.go`; tests swap in real-but-isolated infra |
| **Monitor object** | `application.State`, `chat.convState` | Data + its mutex together; callers never lock by hand |

**Deliberately not used:** a Repository interface per store (there is one implementation, and
the tests use real Postgres) and Singletons (dependencies are passed in).

## Known limits (good exercises)

- **Commits serialise per partition, across conversations** (ZL-M6 finding L1). Every `Append` updates its
  partition's single `partition_epoch` row and holds that row lock through the INSERT, the outbox insert and
  COMMIT (fsync included). Write throughput is therefore about 16 ÷ commit latency for the whole cluster, however
  many cores run. That is the real price of fencing in Postgres; a real system fences per conversation range or
  in the log store itself.
- **`pg_notify` serialises notifying commits** (L2): Postgres takes a global lock on its notification queue at
  commit. Running cores skip it (`postgres.Messages.SkipNotify`) and poll the outbox every 100ms instead.
- **The outbox is not a stream.** LISTEN/NOTIFY wakes sweepers (crash recovery ≈ 0.5s), but other consumers can't replay history from it. A log store would fix that; this version deliberately has none.
- **Membership is cached for up to 30s when a notification is lost** (ZL-M6). Normally a change reaches every core
  in milliseconds through the trigger's NOTIFY; if a core's listener was reconnecting at that moment, a removed
  member may still read history and receive the conversation until the entry's TTL ends.
- **The fan-out bulkhead trades latency for memory** (ZL-M6). When 256 fan-outs are already running (Redis is slow),
  new messages wait for the sweeper: normally ~0.5–0.6s by poll, longer if Redis or Postgres remains slow. `fanout_spilled` on `/debug/vars` counts them.
- **The CS handles one socket's requests one at a time**, so pipelining hides network latency but not server time. That's fine: per-device order needs it anyway.
- **The registry TTL covers the whole hash**, so an active phone keeps a dead laptop's entry alive. The cost is a wasted PUBLISH, not a lost message.
- **Everything binds 127.0.0.1** (ZL-M6). The core, the CS and every container port listen on loopback only, because
  auth is off unless `CHAT_AUTH_SECRET` is set (ZL-M7), Postgres is `chat/chat` and Redis has no password. To demo across machines on purpose, pass
  `--listen 0.0.0.0:8001 --advertise http://<your-ip>:8001` (and `--listen 0.0.0.0:7001` for a CS) and drop the
  `127.0.0.1:` prefix from the `ports:` you need in `docker-compose.yml`. Do that only on a network you trust.
- **`[::1]` no longer reaches the demo** (ZL-M6). The CS listens on 127.0.0.1 only, so a client that dials the IPv6
  loopback (DeskFlow with server `[::1]:7001`) is refused; `localhost:7001` and `127.0.0.1:7001` work. Pass
  `--listen [::1]:7001` for an IPv6-only demo.
- **The media saga polls every 500ms** and runs only on cores; a rejected file stays on disk (quarantine), and there
  is no real antivirus, only the EICAR test string. Uploads completed before ZL-M8 count as `ready`.
- **The Kubernetes manifest is a lab**: Postgres and Redis without persistence, media in an `emptyDir` per core (a
  file uploaded through core-0 can't be downloaded from core-1; real deployments use object storage).
- **Auth is opt-in** (ZL-M7). Without `CHAT_AUTH_SECRET` the CS trusts `user` in HELLO and the core trusts `X-Chat-User`,
  as before. With it, tokens are HS256: whoever verifies can also mint, which is fine while one operator runs the login
  service, CS and core; a third-party verifier would need RS256/EdDSA. `chat token` mints without any password (it stands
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
- **Recall is a courtesy, not a deletion guarantee.** The original's content may survive in Postgres WAL, backups and any client that stored it before the event arrived (real Chat has the same property).
- **The receipt sender query scans `(old, new]`**, so a device returning after a very long absence moves its cursor across a large range in one query. A real system bounds it or keeps a per-sender index.
- **The receipt snapshot lists every member.** Fine for groups (capped at 50 since v1/1); a 1,000-member community would send "seen by N" counts instead. getDifference counts receipts in its 512 KB page budget.
- **Startup guards are check-then-act** (ZL-M6). Two cores started at the same instant under one name both pass the
  `seq:cores` check before either heartbeats. Start nodes one at a time.
- **The core directory used to score entries with each core's wall clock** (fixed in ZL-M7, A20): it now uses Redis
  `TIME` in the heartbeat and live-peers scripts, like the lease TTLs. Clock skew between cores no longer changes who
  counts as alive (`TestDirectoryIgnoresWallClockSkew`). Wall clocks still time purely local things (the hand-off cool-down).
- **Recall needs an ACKed message.** The client doesn't know the seq of a message that hasn't been ACKed yet.
- **Direct mode serializes commits on Postgres' NOTIFY lock.** One `pg_notify` per message makes every commit take the
  global notification-queue lock, so on a laptop the knee is ~400-800 msg/s whatever the partition count (see Load
  and stress test).

## Tests

```bash
docker compose up -d --wait                    # Postgres + Redis
export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379
go vet ./... && go test -p 1 -race ./...
```
`govulncheck ./...` (`go install golang.org/x/vuln/cmd/govulncheck@latest`) is part of the gate since ZL-M6 and must report
no reachable vulnerability. `.github/workflows/gate.yml` runs the same gate in CI and fails if any
test printed "did NOT run".
**End-to-end suite (ZL-M6).** `scripts/e2e.sh` runs every demo above against real processes
(the binary built from this tree, real cores, CSes, zcli typed into through stdin), in the background:
`scripts/e2e.sh status` shows progress, `.run/e2e.log` has everything. It uses its own database (`chat_e2e`), Redis DB 2,
`e2e-*` node names and ports 17xxx-19xxx, so demo data is safe, but some drills pause Redis/Postgres: don't
run a demo at the same time.
The load test is not in the gate (it needs minutes and a quiet machine); `internal/tools/load`'s own tests run a small load
against an in-process core and CS.
`TestDeskFlowLive` also runs DeskFlow's live lab (`SRC/deskflow/tests/lab/chat-live.lab.ts`) against the same stack:
DeskFlow's real chat runtime, protocol v1, end to end.
`-p 1` is required because the tests share one database. Without the env vars, the integration tests skip.
