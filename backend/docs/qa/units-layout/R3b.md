## R3b — SYNC and INBOX

Branch / commit: refactor/backend-units-R3b, stacked on refactor/backend-units-R3a; commit containing this report.

Changed: new `core/application/chat` `SyncService` (`Range`, `Receipts`) and `InboxService` (`List`, limit 50), with the ports `MessageReader`, `SeqReader`, `InboxReader` and `SyncMetrics`. The replica read-your-writes rule moved from `router.syncRange` into `SyncService.Range`, comment and logic unchanged. New `core/adapters/postgres/reads.go`: `Messages.Range` and `Messages.SendersIn` (SQL unchanged, `Range` now returns `[]chat.Message`). `store.Range` and `store.SendersIn` delegate (`Range` maps back to wire messages for its legacy callers). New `domain/chat.InboxItem` and `ReceiptState`, with the matching mappers in `httpchat/mapping.go`. The router's `handleSync` and `handleInbox` call the services; `syncRange` is deleted; `pageByBytes` and the `MaxFrame` receipt trim stay in the router because they are wire-byte rules. `routerInbox` and `syncMetrics` (in `router/send_adapters.go`) adapt the Redis inbox and the metric counters.

Tests: TestSendersIn moved by name from `store` to `core/adapters/postgres` (assertions unchanged, helper types adapted). New in `core/application/chat`: TestReplicaReadYourWrites (5 subtests: stale short page, full page, short page that reaches the primary's last seq, empty page, replica error), TestSyncWithoutReplicaReadsPrimary, TestSyncChecksMembershipFirst, TestSyncReceiptsExcludeCaller (also pins the limit of 50).

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, replica and etcd profiles on, `-p 1`):

- `scripts/ca-gate.sh R3b ./internal/core/... ./internal/router ./internal/store ./cmd/chat`: `GATE R3b OK pass=179`. TestPageByBytes, TestSyncReadsYourWrites, TestSyncServedByReplicaWhenFresh, TestSendersIn and TestReplicaReadYourWrites are among the passes; no skips.
- The author ran the gate in a cloud sandbox with local Postgres 16 (with a 2 s delayed replica), Redis and etcd, not the Mac's Docker services. The Mac run is authoritative. The task gate was run, not the full gate.

Allowance rows removed: 0 (code 104 had none); `grep -c '"task": 104' internal/architecture/legacy.json` prints 0; the ceiling is unchanged.

Behaviour notes: the wire result is unchanged. Nil versus empty is kept on purpose: an empty INBOX still encodes `"items":null` (the mappers keep a nil list nil), the receipt snapshot stays omitted when empty, and a page with no rows encodes `"messages":[]`. `SyncService.Receipts` does not repeat the membership check; `Range` authorized the same request. The inbox endpoint still checks nothing but identity, as before. `Store.Messages()` is built once when the router starts, which is safe because reads never look at `SkipNotify`.

Findings: none.
