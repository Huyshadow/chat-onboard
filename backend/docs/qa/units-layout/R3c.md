## R3c — receipts

Branch / commit: refactor/backend-units-R3c, stacked on refactor/backend-units-R3b; commit containing this report.

Changed: new `core/application/chat` `ReceiptService` (`Read`, `Delivered`) in `receipts.go`; `router/senders.go` moved to `core/application/chat/senders.go` (the singleflight range cache, `maxSenderLoads = 4` and its comment, TTL and size cap unchanged). New ports in `ports.go`: `Cursors`, `Senders`, `ReceiptPublisher`, `ReceiptRunner`, `ReceiptMetrics`, plus `CursorMove` with `Moved()` and `Range()` copied from `inbox.CursorMove`. The router's `cursorRequest`, `handleRead` and `handleDelivered` decode and call the service; `moveReceipts`, `notifyReceipt` and the sender cache left the router. Adapters in `router/send_adapters.go`: `routerInbox` also implements `Cursors` (struct conversion from `inbox.CursorMove`), `routerReceipts` wraps `fanout.DeliverReceipt`, `routerReceiptRunner` puts jobs in the existing receipt bulkhead (`Router.receiptJob`), and `receiptMetrics` counts under the same metric names. `DefaultMaxReceipts` and its comment stay in the router until R3d moves the bulkhead.

Tests: no existing test changed. New in `core/application/chat`: TestReadIsClampedAndOwnReceiptExcluded (a READ of 999 with last seq 5 marks 5; the receipt goes to the senders but not the reader; DELIVERED moves only the delivered cursor and does not mark; an unmoved cursor notifies nobody), TestReceiptShedCounts, TestReceiptErrors. TestReadIsClamped and TestReceiptsHaveTheirOwnBulkhead in the router still pass.

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, `-p 1`):

- `scripts/ca-gate.sh R3c ./internal/core/... ./internal/router ./cmd/chat`: `GATE R3c OK pass=142`, no skips.
- The author ran it in a cloud sandbox with local Postgres 16, Redis and etcd, not the Mac's Docker services. The Mac run is authoritative. The task gate was run, not the full gate.

Allowance rows removed: 0 (code 105 had none); `grep -c '"task": 105' internal/architecture/legacy.json` prints 0; the ceiling is unchanged.

Deviations and rulings:

- `ReceiptMetrics` also has `SenderLoad()`. The sender cache counted `receipt_sender_loads` through the metrics package, which application packages may not import, so the count goes through the port. The metric name is unchanged.
- One timing difference, harmless by design: the service schedules the notification job before the handler writes 204, where the old handler wrote 204 first. The job runs on its own goroutine in the bulkhead either way, and 204 still means "cursors stored", because the store call completes before the job is scheduled.
- Error mapping is unchanged: bad body 400 without a ref; non-member 403; any store, clamp or cursor error 503 retry; success 204.

Findings: none.
