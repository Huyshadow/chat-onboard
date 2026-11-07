> **Partly superseded 2026-11-06:** The read replica (A18) and the etcd lease backend (A16) were removed from the backend; see [etcd-replica-removal-results.md](../../qa/etcd-replica-removal-results.md). The saga (A15) and Kubernetes (A17) packages stand. This document is kept as history.

# ZL-M8 "distributed-systems lab": saga, read replica, etcd leases, Kubernetes

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

**Date:** 2026-10-24 · **Branch:** `zl-m7-handbook` (continues ZL-M7) · **Checklist:** `SRC/learning/chat/HANDBOOK-CHECKLIST.md`
items A15, A16, A17, A18.

## Work packages

| Id | Handbook | What | Pinned by |
|---|---|---|---|
| A15 | ch11 §11.6 saga, drill 1 | Media processing saga: `media_jobs` started in `CompleteMedia`'s tx; `store.RunJob` claims (SKIP LOCKED) and commits one step with the next; scan → preview → done; permanent failure → compensation (delete preview, `media.state = rejected`, audit); quarantined files never served/attachable; worker on every core | `TestSagaHappyPath`, `TestSagaCompensatesOnScanFailure`, `TestSagaResumesAfterCrash`, `TestScannerFindsSignatureAcrossReads` (mutation-checked: a non-permanent scan failure fails the compensation test) |
| A18 | ch09 replication, RYW | Compose profile `replica` (pg_basebackup -R, `recovery_min_apply_delay=2s`, own `pg_hba.conf`); `--pg-replica`; `router.syncRange` serves pages from the replica and re-reads a short page that stops below the primary's `MAX(seq)` | `TestSyncReadsYourWrites`, `TestSyncServedByReplicaWhenFresh` (wait on WAL LSN, not row counts) |
| A16 | ch10 consensus, fencing | `leaseBackend` interface (redis = previous Lua scripts unchanged; etcd = v3 JSON gateway, no new dependency); epoch = 2^40 + create revision; one etcd lease per core kept alive per tick; `--lease etcd`; compose profile `etcd` | `TestEtcdEpochsOnlyGrow` (mutation-checked: dropping the compare fails it), `TestEtcdPausedOwnerIsFenced`, `TestEtcdFairShare`; every existing lease test unchanged on Redis; live two-core run |
| A17 | ch14 | `deploy/k8s/chat.yaml` (core StatefulSet, CS Deployment, probes, PDBs, grace periods, NodePorts), `deploy/k8s/kind.yaml`, `scripts/k8s.sh up/drill/status/down` with a private kubeconfig | Drill: rolling restart of all cores then all CS under `chat load` → 3,600/3,600 ACKed, 0 lost, 0 duplicates |

## Decisions

| # | Decision | Why |
|---|---|---|
| M1 | Saga = orchestration in Postgres, one local transaction per step; no outbox/Kafka hop | The job row is the saga log; SKIP LOCKED gives competing workers; the state is queryable |
| M2 | Compensation quarantines, never deletes, the original | Handbook ch05 §5.3: originals are evidence; derivatives are rebuildable |
| M3 | Saga steps run while the job row is locked | Steps are seconds at most; holding the lock is what makes "effect, then record next step" one decision |
| M4 | RYW by comparing with the primary's `MAX(seq)` per page, not by LSN waits | One index-only query; no session state; a replica outage degrades to the primary |
| M5 | One interface (`leaseBackend`) despite the repo's no-interfaces rule | Two real implementations; the safety argument (Postgres fencing) is shared |
| M6 | etcd via its JSON gateway, not the Go client | No new dependency tree (grpc); the gateway calls are readable as the protocol |
| M7 | etcd epochs offset by 2^40 | Never below a Redis-era epoch already in `partition_epoch` |
| M8 | Cores as a StatefulSet | `--node` must be unique and stable; owners are addressed as `core-N.core` |
| M9 | NodePort + kind port mapping instead of `kubectl port-forward` for the drill | A port-forward pins one pod and dies with it during a rolling restart |
| M10 | Postgres gets a mounted `pg_hba.conf` | Replication from another container needs an hba line; the file keeps the image's defaults verbatim |

## Found while building

- The quarantine check came after the audit decision, so a refused download of a rejected file was recorded as
  `allow`. Fixed: the audit outcome is computed after every refusal rule (`TestSagaCompensatesOnScanFailure`).
- The first replica test waited for "0 rows on the replica", which a 2s-delayed replica can show *before* applying
  the previous test's insert. Waiting on WAL position (`pg_last_wal_replay_lsn() >= pg_current_wal_lsn()`) is the
  only honest "caught up".
- `kind load` cannot load the official multi-platform `postgres`/`redis` images; the node pulls them itself.
- **TLS on the client socket** (handbook ch07, the one chapter with no code until then): `internal/tlsx`
  (TLS 1.3 server/client configs, self-signed P-256 certificates), `chat cert`, CS `--tls-cert/--tls-key`, zcli
  `--tls-ca`. Pinned by `TestTLSRoundTrip`, `TestTLSRefusesAnUntrustedServer`, `TestSendAckOverTLS`; checked live (a
  plain client is refused, a TLS client's message commits).
- **ZL-M7's A1 fsync made the client slow**: every Save fsynced twice (F_FULLFSYNC on macOS), including cursor moves
  and ACK removals, so a 100-message burst trickled below the 50/s rate limit (`TestRateLimitedKeepsOrder` failed under
  -race) and spanned a whole freeze in drill 5. Now only adding to the outbox fsyncs (`Save`), everything else is
  atomic without fsync (`SaveLazy`), and `burst` enqueues all messages under one fsync (group commit,
  `sendBatch`), the handbook's own WAL lesson. `TestSaveLazySkipsFsync`.
