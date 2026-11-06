## R3a — the SEND use case out of the router

Branch / commit: refactor/backend-units-R3a, stacked on refactor/backend-units-R2; commit containing this report.

Changed: new `core/application/chat` `SendService` (`send.go`), the on/off encryption-mode cache (`modes.go`, `offTTL` unchanged), `errors.go` (`ErrForbidden`, `ErrBadRequest`, `ErrRetry`, `ErrAttachmentUnusable`) and seven ports in `ports.go` (`Membership`, `EncryptionModes`, `Attachments`, `Ownership`, `PartitionEpochs`, `Forwarder`, `DeliveryScheduler`). New `domain/conversation.Owner`; `sequencer.Owner` is now an alias of it. `router.handleSend` decodes, maps with `httpchat.SendToDomain` and calls `SendService.Execute`; `sequence`, `modeAllows`, `isE2EE` and the attachment check left the router, and `router/e2ee.go` is deleted. `forward`, the attachment check and the fan-out start stay in the router as `routerForwarder`, `routerAttachments` and `routerScheduler` (`router/send_adapters.go`), which implement the ports. `statusFor` now matches the `appchat` and domain errors; `errRetry` and `errBadRequest` are aliases of `appchat.ErrRetry` and `appchat.ErrBadRequest` so the existing router tests keep their names and assertions.

Handoff correction: `Owner.String()` is replaced by a private `encodeOwner(Owner)` in `sequencer`, same "node|addr|epoch" encoding and same comment; the three Redis script callers use it. `parseOwner` stays; R4 moves both codec functions.

New tests: TestForwardedRequestNeverForwardsAgain, TestCancelledRequestStillDelivers, TestSendOrderOfChecks (12 subtests), TestFencedHealsAndRetries, TestSendStampsCallerAndServerAttachment (`core/application/chat`); TestMessageMappingRoundTrip (6 subtests, `core/adapters/http/chat`). No existing test was changed or moved.

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, `-p 1`):

- `go test -p 1 -race -count=1 ./internal/router`: ok. The tests are untouched, so the pass list of Step 1 is the same one; the gate compares names against the baseline.
- `go test -count=1 ./internal/core/application/chat` and `./internal/core/adapters/http/chat`: ok.
- `scripts/ca-gate.sh R3a ./internal/core/... ./internal/router ./internal/sequencer ./cmd/chat`: `GATE R3a OK pass=147`.
- The author ran these in a cloud sandbox with local Postgres 16, Redis and etcd, not the Mac's Docker services. The Mac run is authoritative. The task gate was run, not the full gate (R3a is not a milestone).

Allowance rows removed: 0 (code 103 had none); `grep -c '"task": 103' internal/architecture/legacy.json` prints 0; the ceiling is unchanged.

Behaviour notes:

- Order of checks, error mapping and ACK fields follow the old `handleSend`/`sequence` exactly. A forwarded request to a non-owner returns `ErrRetry` without a second hop. The `appended` debug log (which carries the trace id) moved to `routerScheduler`, because application packages cannot import the trace package; the `fenced` warning stayed in `Execute`.
- A forwarded answer that is neither 200 nor 400/409 still becomes a retry; a 403 from the owner (a stale membership cache there) therefore reaches the client as 503 retry, as before.
- `sequencer.Sequencer.Core()` is a temporary bridge so the use case can append through the application `Sequencer`; R4 removes the package.

Findings: none. Untracked handoff files are preserved separately.
