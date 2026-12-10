# Chat Clone: start here

A Go learning sandbox for distributed chat. Start two clients, send a message, then follow that
message through the code. [README.md](../README.md) contains the demos, milestone details and limits;
[CLAUDE.md](../CLAUDE.md) contains the working rules for agents.

## Run and explore

Use Go **1.26.10** (see `go.mod`), Docker and Docker Compose. The Go module uses pgx for
Postgres and go-redis for Redis. CI lives in `.github/workflows/gate.yml`.

```bash
scripts/demo.sh up
bin/chat cli --user alice --device phone --cs 127.0.0.1:7001
# In a second terminal:
bin/chat cli --user bob --device pc --cs 127.0.0.1:7002
# In alice's terminal: send 1 hello bob
scripts/demo.sh status
scripts/demo.sh down
```

Conversation 1 contains alice and bob; conversation 2 adds carol. The demo keeps data when stopped.
Local ports: Postgres 55432, Redis 56379, cores 8001/8002, CS sockets 7001/7002.
Logs and reports live in gitignored `.run/`.

## Code map

One Go module builds one `chat` binary. Roles run as separate processes; packages follow the
architecture's responsibilities. Tests sit beside implementation as `*_test.go`.

| Area | Responsibility and starting point |
| --- | --- |
| `cmd/chat/main.go` | Command dispatch and signal handling |
| `cmd/chat/core.go`, `cs.go` | Core and Connection Server wiring; core shutdown order |
| `cmd/chat/config.go`, `migrate.go`, `ops.go` | Shared connection/logging configuration, schema setup, health/readiness/drain |
| `cmd/chat/cli.go`, `load.go`, `sim.go` | Interactive client, load runner and simulation setup |
| `internal/contract/proto` | Length-prefixed TCP frames, JSON payloads, identity headers and delivery envelopes |
| `internal/cs` | The connection server: `application/session` (core pick order, retry budget, rate limit, cursor coalescing) and `adapters/{tcp,redis,corehttp}` (TCP sessions and the per-socket push queue in `session.go`, presence and delivery channel, calls to the cores) |
| `internal/core/application` | Core rules: `chat` (send, getDifference and history, receipts and the cursor flusher, sequencer, ownership), `conversation` (membership cache), `delivery` (fan-out, scheduler, outbox sweeper), `media`, `identity`, `audit` |
| `internal/core/adapters` | Core I/O: `http/{chat,media,keys}` (handlers, authorization, forwarding to the owner), `postgres` (message log, dedupe, fencing, outbox, media jobs, keys, audit, receipt cursors, reacts; ZL-M9 tables `users`, `devices`, `auth_sessions`, `conversations`, `conv_event_counter`, `reacts`, `message_reactions`, `observation_events`; the outbox is keyed by `event_seq` and leased), `redis` (leases, peers, inbox, presence, publisher), `filesystem` (media bytes) |
| `internal/client` | The terminal client: `application` (engine, durable state, seal decisions) and `adapters/{tcp,http,filesystem,e2ee,cryptosession,terminal}` |
| `internal/domain`, `internal/contract` | Plain values shared by units (`chat`, `conversation`, `identity`) and what units agree on (`proto` frames, `presence` registry schema) |
| `internal/platform` | `auth`, `tlsx`, `breaker`, `ring`, `httpx`, `machine` and `observability/{metrics,trace}` |
| `internal/tools/{load,sim}` | Stress tests and simulated user workflows |
| `internal/architecture` | The import-graph test that enforces the layer rules in [`architecture.md`](architecture.md) |
| `internal/testenv`, `e2e` | Real-service test fixtures and live system scenarios |
| `migrations/001_init.sql` | Single embedded, idempotent schema plus demo seed |
| `docker-compose.yml`, `deploy`, `scripts` | Local services, kind manifests and demo/QA/E2E operations |
| `docs/superpowers/specs`, `plans`, `docs/qa` | Milestone intent, implementation plans and historical QA evidence |

## Follow one SEND

```text
CLI saves pending message → TCP SEND → CS → HTTP /send on any core
  → Router checks identity/membership and finds partition owner
  → local Sequencer (or HTTP forward to owner)
  → store.Append: register → dedupe → epoch fence → message → message_created event → outbox → commit
  → ACK to sender
  → fanout: bump Redis inbox pointers → publish cs:<node> (each target at its user's pts) → MSG_BATCH to devices
  (catch-up: the client calls GET /difference?pts= and GET /history on the core over HTTP)
```

The Postgres log is authoritative. A lease chooses an owner; Postgres epoch fencing prevents an old
owner from committing. All 16 partitions use `conv_id % 16`. Client retries reuse their message ID,
so an ambiguous ACK does not create another message.

The fast path can fail after commit. Direct-mode cores poll the durable outbox through `relay`;
running cores disable per-message outbox NOTIFY to avoid Postgres notification-lock contention.
Recipients detect sequence gaps and request SYNC pages from the Postgres log. Redis stores pointers,
not message bodies; per-device catch-up cursors live in the client state file.

Delivery follows `commit → fast fan-out`, with the outbox sweeper (`relay`) as the durable backstop.
ACK means committed in Postgres.

## Choose a reading path

| I want to change… | Read together |
| --- | --- |
| A frame or error | `proto` and its compatibility fixtures; the CS speaks v5 only, frame numbers are append-only |
| SEND, SYNC, recall or receipts | Matching README demo, `router`, `sequencer`, `store` and package tests |
| Ownership or recovery | `sequencer`, `store.Append` or `relay`; preserve fencing and outbox guarantees |
| Files | `media`, `internal/core/adapters/postgres/media.go`, `jobs.go`, `internal/client/adapters/http/upload.go` |
| Security | `auth`, `keys`, `internal/client/adapters/cryptosession/session.go`, `internal/client/adapters/e2ee/doc.go`; server code treats ciphertext as opaque |
| Startup or shutdown | The role file in `cmd/chat`, `ops.go`, role and drain tests |
| A milestone | Matching spec in `docs/superpowers/specs`; plans/QA reports are historical evidence |

Keep existing packages as the responsibility boundaries. Shared role setup belongs in `cmd/chat`;
wire shapes belong in `contract/proto`; persistence belongs in `store`. Functions explain
what they do, why and the relevant architecture node/edge; test comments name the failure scenario.
Append guarded schema changes to the existing SQL file. Use the real-service fixtures instead of
adding repository mocks. Update README learning material when behavior changes.

## Verify a change

Build with `go build -o bin/chat ./cmd/chat`. Run focused tests first, then the full gate documented
in [CLAUDE.md](../CLAUDE.md). Use `-p 1`: packages reset the same test database. Fixtures default to
`chat_test` and Redis DB 1, with `CHAT_TEST_DB` / `CHAT_TEST_REDIS_DB` overrides. Never override them
to demo DB `chat` or Redis DB 0; tests TRUNCATE/FLUSHDB.

Integration tests skip when their service variables are absent. A passing unit-only run does not
prove Postgres or Redis behavior. Do not overlap chaos suites with demos or
DeskFlow live E2E because they pause shared containers. Use [docs/agent-output.md](agent-output.md)
for completion evidence and handoffs. Optional CodeGraph setup/search examples are in
[docs/codegraph.md](codegraph.md).
