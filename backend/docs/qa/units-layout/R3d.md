## R3d — the router becomes `core/adapters/http/chat`

Branch / commit: refactor/backend-units-R3d, stacked on refactor/backend-units-R3c; commit containing this report.

Changed: `internal/router` is deleted. Its code now lives in `core/adapters/http/chat`: `handler.go` (`Handler`, `Config`, routes, `withTrace`, `requireSigned`, the five handlers, `validSend`, `pageByBytes`, `statusRecorder`, the `Header*` constants, `ValidFileName`), `errors.go` (`statusFor`, `errorFromOwner`, `errRetry`, `errBadRequest`), `forward.go` (`Forwarder`, `forwardTimeout = 3s`, breakers, re-signing), `bulkhead.go` (`Bulkheads`, `Wait`, `DefaultMaxFanouts`, `DefaultMaxReceipts`) and `scheduler.go` (`Bulkheads.Scheduler`, the old `startFanout`). The package imports only `core/application/chat`, the domain, the contract and platform packages, so the five code-106 allowance rows (router to fanout, inbox, sequencer, store, singleflight) are gone from `legacy.json` and from the ceiling file.

The wiring of the legacy stores to the use cases moved to a new composition root, `cmd/chat/corewire` (`Config`, `New`, and the bridges `attachments`, `inboxBridge`, `receiptsBridge`, `syncMetrics`, `receiptMetrics`). `cmd/chat/core.go` calls `corewire.New` where it called `router.New`; flags and the shutdown order are unchanged (`srv.Shutdown`, background and saga waits, `Core.Wait`, then `leases.Release`). `CLAUDE.md` has the new trace path and layout lines.

Consumers migrated in this task, per the rule that a legacy package is not deleted while anything imports it: `internal/cs/cs_test.go`, `internal/load/load_test.go`, `internal/sim/sim_test.go` and `internal/cli/crypto_test.go` now build their core with `corewire.New(corewire.Config{...})`; `internal/media/media_test.go` and `internal/cli/upload_test.go` use `proto.HeaderUser` and `proto.HeaderDevice`. No assertion changed.

Tests: all 14 router test files moved by `git mv` into `core/adapters/http/chat`, name for name. They are now in the external package `chat_test`, because legacy packages already import the mapping package in `chat` (an in-package test importing store would be an import cycle). Private rules they pin are exposed through `export_test.go` (`StatusFor`, `ErrorFromOwner`, `PageByBytes`, `ValidSend`, `MaxClientID`, `MaxSealed`). The test constructors go through `corewire`, and the three calls that used router internals use `Core.Bulkheads()`. Name check: every test passed in `internal/router` at R3c (34 names) passes in the new package (43, including the mapping tests); `comm`-style difference is empty.

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, `-p 1`):

- `scripts/ca-gate.sh R3d ./internal/core/... ./cmd/chat`: `GATE R3d OK pass=142`, no skips.
- `scripts/ca-gate.sh R3d-extra ./internal/cs ./internal/load ./internal/sim ./internal/cli ./internal/media` (the migrated consumers; run beyond the plan's gate packages): `GATE R3d-extra OK pass=165`.
- The author ran both in a cloud sandbox with local Postgres 16, Redis and etcd, not the Mac's Docker services. The Mac run is authoritative. The task gate was run, not the full gate.

Allowance rows removed: 5 (all code 106); `grep -c '"task": 106' internal/architecture/legacy.json` prints 0; the ceiling file has the same rows as `legacy.json`; remaining total: 30.

Signature deviations and rulings (the plan's listed `Config` and `Scheduler` could not be built as written):

- The plan has `httpchat.Config` hold the built use cases and `Handler.Scheduler(...)` supply the scheduler the SEND use case needs. That is a construction cycle: the handler needs the services, and the SEND and receipt services need the bulkheads. The bulkheads are therefore a separate value, `httpchat.NewBulkheads(maxFanouts, maxReceipts)`; it is passed to `Config.Bulkheads`, `Bulkheads.Scheduler(deliver, done, skipFanout)` has the plan's arguments and result, and `Bulkheads` itself is the `appchat.ReceiptRunner`. The bulkhead, its sizes, its detached 10 s context and its metrics are unchanged.
- `httpchat.Config` has no `Node`, `Addr`, `MaxFanouts` or `MaxReceipts`: the node name belongs to the use case and the `Forwarder` (`NewForwarder(node, secret)`), `Addr` was never read by the router, and the sizes go to `NewBulkheads`.
- The explicit composition in `cmd/chat/core.go` the plan asks for lives in `cmd/chat/corewire` instead. Reason: six other test packages also build a real core, and the architecture matrix lets only `cmd` code import the legacy stores, so one shared composition root avoids two copies. `cmd/chat/core.go` stays a thin caller.
- `Handler.Fanout()` is gone: the fan-out is wired in `corewire`, and `Core.Fanout()` keeps the accessor `cmd/chat` and the sweeper tests use.

Findings: none.
