# Chat Clone (tiny) — Design

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

Date: 2026-10-04 · Owner: Huy · Source: artifact "Chat Desktop — Bản đồ hệ thống" v2
(https://claude.ai/artifact/HJhBq3nNzJXKMbkaSpPgQF)

## Goal

A **small** Go backend that makes the abstract architecture of the artifact's §2 visible and
breakable. Each artifact node is one small Go package you can read in a few minutes. It is a
learning sandbox: local only, no deploy, no real secrets.

Success = two `zcli` clients chat through the system, and three README demos show the
invariants holding when you misbehave (retry, kill a CS, run two cores).

Code style for this repo (user request, overrides the global no-comment rule here only):
**every function has a comment** explaining what it does, why, and which artifact node/edge it
maps to.

## Non-goals

Kafka/event bus, ScyllaDB, etcd, Push Gateway, media/CDN, E2EE, TLS, real auth (CS trusts the
`user_id` sent in HELLO), presence/typing, group admin APIs, web client.

## Shape

One Go module, one binary `chat` with roles, plus Postgres + Redis in docker compose.

```
cmd/chat/main.go      chat cs | core | cli
internal/proto/       frame codec
internal/cs/          Connection Server
internal/router/      authorize + route to the partition owner
internal/sequencer/   lease + epoch, seq allocation, persist-before-ACK
internal/store/       Postgres: messages, dedupe, members, fencing
internal/registry/    Redis session registry: who is connected to which CS
internal/fanout/      registry lookup, batch per CS node, inbox pointer
internal/inbox/       Redis: inbox, read cursor (max), sync cursor
internal/cli/         zcli
docker-compose.yml    postgres:17 on 55432, redis:7 on 56379 (5432/6379 already used locally)
migrations/001.sql    schema + seed
```

Processes at runtime: `chat cs --node cs-1 --listen :7001`, optionally a second `cs-2 :7002`,
`chat core --node core-1 --http :8001`, optionally `core-2 :8002`, and N `chat cli`.

## Wire protocol (client ↔ CS) — artifact §2b.2

Frame: `[4-byte big-endian length][1-byte type][JSON payload]`, length = 1 + len(payload).
Types: `HELLO, HELLO_OK, PING, PONG, SEND, ACK, DELIVER, READ, SYNC, SYNC_RESULT, INBOX, INBOX_RESULT, ERROR`.
JSON instead of protobuf to keep it readable.

- `HELLO {user, device}` → CS registers session.
- `SEND {conv_id, client_msg_id, body}` → `ACK {client_msg_id, server_msg_id, seq, ts}`.
- `DELIVER {conv_id, seq, server_msg_id, sender, body, ts}`.
- `READ {conv_id, up_to_seq}` → no reply.
- `SYNC {conv_id, from_seq}` → `SYNC_RESULT {conv_id, messages[]}` (seq > from_seq, max 200).
- `INBOX {}` → `INBOX_RESULT {items[{conv_id, last_seq, read_seq, unread}]}`.
- `PING` every 10s from the client; CS replies `PONG` and refreshes the registry TTL.

## CS ↔ core (edge ④ and ⑪)

- CS → core: HTTP JSON to any core (`POST /send`, `/read`, `/sync`, `/inbox`), with headers
  carrying the authenticated user and device. CS round-robins over the `--core` list and retries
  on another core when a request fails.
- core → CS: Redis pub/sub channel `cs:<node>`; one PUBLISH per CS node per message
  (batch of target devices = "group by CS node", edge ⑪).

## Data

Postgres:
```
conv_members(conv_id bigint, user_id text, PRIMARY KEY(conv_id,user_id))
messages(conv_id bigint, seq bigint, server_msg_id uuid, sender_user text, sender_device text,
         client_msg_id text, body text, epoch bigint, created_at timestamptz,
         PRIMARY KEY(conv_id, seq), UNIQUE(sender_device, client_msg_id))
partition_epoch(partition int PRIMARY KEY, epoch bigint)
```
Seed: conv 1 = {alice, bob}; conv 2 = {alice, bob, carol}; `partition_epoch` rows 0..15 with epoch 0.

Redis:
```
sess:{user}            HASH device -> cs_node      TTL 30s, refreshed on PING   (registry, edge ③)
seq:owner:{p}          STRING "node|http_addr|epoch"  PX 3000, renewed every 1s (lease)
seq:epoch:{p}          INCR counter, new epoch per acquisition
inbox:{user}           ZSET conv_id scored by last ts                      (edge ⑫)
inbox_last:{user}      HASH conv_id -> last_seq
read:{user}:{conv}     STRING read seq, written only via Lua max            (read cursor)
```
Sync cursor (per device) lives on the client in `~/.backend/<user>-<device>.json`; the
server does not store it in this tiny version (artifact puts it server-side; README notes the
difference).

## Message path (artifact §4 sequence)

1. CLI makes `client_msg_id` (UUID), marks it pending, sends `SEND`.
2. CS forwards to core `/send`.
3. Router: user must be in `conv_members`, else 403 → `ERROR`. Partition `p = conv_id % 16`.
   Reads `seq:owner:{p}`; if it is this node, call the local sequencer; otherwise forward the HTTP
   request to the owner's address. If there is no owner, this node tries to acquire it.
4. Sequencer, in one Postgres transaction:
   a. dedupe: `SELECT … WHERE sender_device=$ AND client_msg_id=$` → if found, return that ACK.
   b. fencing: `UPDATE partition_epoch SET epoch=$e WHERE partition=$p AND epoch <= $e`;
      0 rows → reject with `ErrFenced` (an older owner is still writing).
   c. (held under a per-conv mutex for steps a–d, so concurrent sends in one conv serialize)
      `seq = cached[conv]+1` (cache loaded from `max(seq)` on first use, cleared when lease lost).
   d. INSERT message; commit. If the commit fails, drop the cache entry.
5. ACK goes back to CS → client (persist before ACK).
6. Fan-out (hot path, after commit, same process): for each member, HGETALL `sess:{user}`, skip
   the sending device, group targets by cs_node, PUBLISH once per node; for each member ZADD
   inbox + HSET inbox_last.
7. CS receives the publish, writes `DELIVER` to each target socket it holds.
8. Client: if `seq == cursor+1` store and advance; if `seq > cursor+1` → SYNC to fill the gap;
   if `seq <= cursor` drop (duplicate delivery).

Read: `READ` → core → Lua `if new > cur then SET`. Inbox unread = last_seq − read_seq.

## Lease (Sequencer ownership)

Each core runs a loop every 1s for all 16 partitions: if it owns `p`, renew with a Lua
compare-and-PEXPIRE; if renewal fails, drop ownership and clear the seq cache for that partition.
If `p` has no owner, try `SET NX PX 3000` with a fresh epoch from `INCR seq:epoch:{p}`. Two
cores split partitions as they race; killing one moves its partitions within ~3s.

## Client (zcli)

`chat cli --user alice --device pc --cs localhost:7001`. Commands on stdin:
`send <conv> <text>`, `resend` (re-sends the last frame with the same client_msg_id),
`read <conv>`, `inbox`, `sync <conv>`, `quit`. On connect it sends HELLO, then INBOX, then SYNC
for every conv whose server last_seq > local cursor. Reconnects with exponential backoff +
jitter (1s → 16s) when the socket drops.

## Error handling

- Not a member → `ERROR {code:"forbidden"}`.
- Owner unreachable / fenced → core returns 503; CS returns `ERROR {code:"retry"}`; CLI keeps the
  message pending and the user can `resend` (dedupe makes it safe).
- Redis down → fan-out logs and skips; the message is still durable, clients recover via SYNC.

## Testing

`go test ./...` with integration tests that skip unless `CHAT_PG` and `CHAT_REDIS` are set
(compose up). One test per invariant:
- dedupe: same (device, client_msg_id) twice → one row, same seq.
- monotonic seq: 50 concurrent sends in one conv → seq 1..50, no gaps.
- fencing: writer with epoch 1 after epoch 2 wrote → `ErrFenced`.
- read cursor: set 10, then 5 → stays 10.
- proto: encode/decode round-trip.

## README demos

1. Dedupe: `send`, then `resend` → one message, same seq.
2. Gap fill: two CS nodes, bob on cs-2; kill cs-2, alice sends 3, restart cs-2 and bob → SYNC
   brings 3 messages.
3. Fencing: run core-1 and core-2; show `seq:owner:*` split; kill core-1 → core-2 takes its
   partitions within ~3s; sends keep working.

Plus a table mapping artifact edges ①–⑭ to files.

## Integration with DeskFlow (the desktop client)

Purpose: a small local demo where DeskFlow (SRC/deskflow, Electron) plays "Chat PC" against this
backend, mirroring artifact §8 (a separate core process owns socket + local DB; main only
supervises; renderer only renders).

Order:
1. **ZL-M1 (this repo):** backend + `zcli`, as specified above. The wire protocol is the contract
   DeskFlow codes against; it must not change shape without bumping a `v` field in HELLO.
2. **DeskFlow "Chat" milestone (deskflow repo, own spec):** a `utilityProcess` named
   `DeskFlow Chat` speaks the frame protocol over `node:net`, keeps a local message store and
   the per-device sync cursor, does gap-fill SYNC on reconnect with backoff + jitter, and reports
   `offline | connecting | syncing | online` to main, which forwards it to the renderer through a
   narrow preload `onChatStatus()` subscription. Renderer: conversation list (INBOX) + one chat
   pane (send / DELIVER / READ). This replaces the mock sync status planned for DeskFlow M8.

Contract details DeskFlow relies on:
- HELLO carries `{v:1, user, device}`; CS answers `HELLO_OK {node}` so the client knows which CS
  it landed on (shown in DeskFlow's status bar for the kill-a-CS demo).
- Every frame is ≤ 1 MiB; the client rejects larger lengths before allocating.
- `ts` fields are Unix milliseconds; ids are strings.

Local demo script (`scripts/demo.sh`): `docker compose up -d`, migrate, start cs-1, cs-2,
core-1, core-2 in the background with logs in `./.run/`, print the commands to attach `zcli`
or launch DeskFlow.

## ZL-M2: server outbox + pipelined sends (added 2026-10-04)

### Transactional outbox (local stand-in for the event bus)
- Table `outbox(conv_id, seq, created_at, PK(conv_id, seq))`, row inserted by `store.Append` in the
  SAME transaction as the message.
- Fast path unchanged: after COMMIT the core fans out, then deletes the row (`store.DoneOutbox`).
- Sweeper (`internal/relay`), in every core, every 1s: claim rows older than 2s with
  `FOR UPDATE OF o SKIP LOCKED LIMIT 100`, fan out each, delete it, commit. Two cores split the
  leftovers; a row is never processed by two sweepers at once. Delivery stays at-least-once.
- Debug flag `chat core --chaos-skip-fanout` skips the fast path, simulating "crashed between
  ACK and fan-out", so the sweeper's recovery is visible (demo 5).

### Pipelined sends with a per-device sequence
- `SEND` gains optional `dev_seq` (1, 2, 3… per user+device+conv). `0` = legacy, unchecked. Protocol
  stays `v:1` because the field is optional.
- `messages.dev_seq bigint NOT NULL DEFAULT 0`. `store.Append` order of checks: dedupe →
  dev_seq (`must equal last+1` for that user/device/conv, else `OutOfOrderError{Expect}`) →
  fencing → insert. Dedupe first, so a retry of a committed message is a dup, not "out of order".
  The Sequencer's per-conv mutex makes the check race-free.
- HTTP 409 + `ERROR {code:"out_of_order", ref, expect}`; the CS passes `expect` through.
- Client: window W (default 8, `--window`) of in-flight messages per conversation. On `retry` or
  `out_of_order`, go-back-N: after backoff, resend from the oldest unACKed message. If the HEAD
  message itself is out of order with `expect` ≠ its dev_seq (device lost its counter), renumber the
  conversation's pending messages from `expect`.
- `zcli --lag 60ms` delays outgoing frames (FIFO, order kept) to simulate mobile latency;
  `burst <conv> <n>` sends n messages and prints the time until the last ACK (demo 6).

### ZL-M2b: LISTEN/NOTIFY wake-up for the sweeper
- `store.Append` runs `pg_notify('outbox', '<conv>:<seq>')` in the message's transaction
  (Postgres delivers it only on COMMIT).
- `store.Listen(ctx, channel, fn)` holds one pooled connection in `LISTEN` and calls fn per
  notification; it returns on error so the caller can reconnect with backoff.
- `relay.Sweeper.Listen(ctx)`: on a notification, if no sweep is pending, schedule one after
  `Grace` (500ms) that claims rows older than `Grace`. Notifications are coalesced. The 1s/2s
  poll stays as the fallback for notifications missed while a listener reconnects.
- Target: crash-before-fan-out recovery ≈ Grace + one sweep (~0.5–0.7s), down from 2–3s.

## ZL-M4: recall + receipts (added 2026-10-04)

Spec: `docs/superpowers/specs/2026-10-04-zl-m4-recall-receipts.md`. Summary: recall is a SEND
with `kind: "recall"` that blanks the original in the owner's transaction; receipts are per-user
cursors in `rcpt:{conv}`, sent as RECEIPT only to the senders of newly covered messages, with a
snapshot on the final SYNC page. Protocol v2; the CS still accepts v1 and rewrites recalls as text.
New frames: `DELIVERED = 14`, `RECEIPT = 15`.
