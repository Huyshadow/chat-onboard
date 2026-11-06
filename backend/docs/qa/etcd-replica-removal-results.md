# etcd + read replica removal: results

The Postgres read replica (ZL-M8 A18) and the etcd lease backend (ZL-M8 A16) were removed so the
data plane is the two containers the compose file says it is: `postgres` and `redis`. The media
saga (A15) and the Kubernetes lab (A17) stay. History: [ZL-M8 spec](../superpowers/specs/2026-10-24-zl-m8-distsys-lab.md).

Branch `refactor/backend-remove-etcd-replica`, from `main` at `22ea4cc`.

## What was removed

| Area | Removed |
|---|---|
| Compose | `postgres-replica` and `etcd` services (profiles `replica`, `etcd`); the custom `pg_hba.conf` mount and `deploy/pg_hba.conf` (it only added the replication line, the image default covers the rest); the stale "two containers" header now matches reality |
| Scripts | `qa.sh` gate no longer starts profiles or exports `CHAT_PG_REPLICA` / `CHAT_ETCD`; frontend `test-live.sh` (`up`, `down`, `ui`) and `tests/live/docker-compose.override.yml` drop the replica and etcd ports |
| Core flags | `--lease`, `--etcd` (`CHAT_ETCD`), `--pg-replica` (`CHAT_PG_REPLICA`) |
| Code | `internal/sequencer/etcd.go`; `Config.Replica` and the replica branch of `router.syncRange` (it now reads the primary); the `sync_from_replica` and `sync_primary_fallback` counters; `testenv.ReplicaURL` / `EtcdURL`; the `CHAT_PG_REPLICA=` override and `TestEnvDoesNotUseDemoReplica` in the e2e harness |
| Tests | `etcd_test.go`, `router/replica_test.go`, `TestNewEtcdLeasesUsesEtcdEpochs`, `TestEtcdFencedDropsOurKey` |
| Docs | README (lab section, reading-order rows 43/44/46, concept table, known limits), CLAUDE.md, ONBOARDING, chat-backend skill references, QA-PLAN, the clean-architecture plan and design. Older specs and QA reports carry a note and are otherwise left as history |

One design choice: the `leaseBackend` interface existed only because two implementations existed
(its own comment said so). With one left, `Leases.backend` is now the concrete `redisBackend`, the
interface and `newLeases` are gone, and the method calls inside `lease.go` did not change.

Behavior is otherwise unchanged: leases, fencing epochs and the Redis `fenced` repair are as before.
SYNC pages come from the primary, which is what every run without `--pg-replica` already did.

## Verification status

Done:

- `gofmt -l` on the whole backend module: no output.
- Manual import and reference audit of every edited Go file; no remaining references to the
  removed identifiers (`grep -rniE 'etcd|replica|leaseBackend|newLeases' --include=*.go`).
- `docker-compose.yml` parses and defines `postgres`, `redis` and the `app` profile services only.
- `bash -n` on `qa.sh` and `test-live.sh`.

Run by Huy on 2026-11-06 against Postgres and Redis only (`docker compose up -d --wait`):
`go vet ./...` and `go test -p 1 -race -v ./...` passed on every package, with no etcd or
replica containers running. The session that wrote the change could not compile it (the sandbox
could not fetch the Go 1.26.10 toolchain), so this run is the build and test evidence.

Commands, for repeating it:

```bash
cd backend
docker compose up -d --wait
export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379
go vet ./... && go test -p 1 -race -v ./... 2>&1 | grep -E '^(FAIL|--- SKIP)|SKIP:'
docker compose config --services    # expect: postgres, redis, migrate-app, core-app, cs-app
```
