## R9b — client engine, TCP adapter and terminal

Branch / commit: refactor/backend-units-R9b, stacked on refactor/backend-units-R9a; commit containing this report.

**Gate status: NOT RUN.** Same situation as R8 and R9a: Go 1.24.7, no Go 1.26.10, no Postgres/Redis/etcd and no third-party modules in the cloud box. The Mac run is the authoritative one. What was run instead is listed under "Evidence".

Changed: `internal/cli` is deleted. Its code moved, with bodies and teaching comments kept:

- `client/application/engine.go` (`Engine`, `NewEngine`, `Handle`, `EngineOptions`, `convFlight`, `flight`, `setOnline` (was `setConn`), `resetFlight`, `onSendFailed`, `goBack`, `finish`, `pump`, `pumpAll`, `scheduleDelivered`, `Stop` (was `stopDelivered`), `accept`, `noteSeen`, `RequestSync` (was `requestSync`), `onSyncResult`, `onSyncFailed`, `send`, `sendBatch`, `Backoff`, `MaxSendRetries`, `DefaultWindow`, `DeliveredEvery`), `events.go` (the events and the `Commands` and `Output` ports) and `seal.go` (`sealIfE2EE`, `SendText`, `flagPlaintext`, `openSealed`, `SealedContent`, `SealedFile`).
- `client/adapters/tcp`: `conn.go` (`Conn`, `Run` (was `connectLoop`), `session`, `pingLoop`, `setConn`, `write`, `dialOrder`, `PingEvery`), `frames.go` (`onFrame` turns each frame into an event; `Send`, `SendBatch`, `Sync`, `Delivered`, `Read`, `Inbox` turn commands into frames; the wire mappings) and `lag.go` (`lagWriter`, from `cli/lag.go`).
- `client/adapters/terminal`: `render.go` (`Terminal` is the `Output`; `render`, `describe`, the receipt line), `repl.go` (`Repl.Run` was `readStdin`; `command`; `e2eeCommand`) and `files.go` (`Files.Send` was `sendFile`; `sendSealed`; `encryptFile`).
- `cmd/chat/clientwire` (new): `Run(ctx, Options)` composes state store, engine, TCP adapter, terminal and the crypto session, and `startCrypto`. `cmd/chat/cli.go` calls it.
- Consumers migrated: `internal/load` and `internal/sim` (`cli.PingEvery` is `tcp.PingEvery`, `cli.Backoff` is `application.Backoff`, `cli.Upload*` is `client/adapters/http`), `internal/cs/adapters/tcp/ratelimit_test.go` (`cli.Run` is `clientwire.Run`).
- Allowance rows removed: 2 (`internal/load -> internal/cli` and `internal/sim -> internal/cli`, code 115); no code-113 or code-114 row is left (`grep -cE '"task": 11[34]' internal/architecture/legacy.json` prints 0); `legacy-ceiling.json` mirrors `legacy.json`; remaining: 5 (all code 115).
- `internal/testenv/e2estack` (new): the real-core stack (chat API, /keys, /media) that the terminal and clientwire tests share (`Start`, `Device`, `Post`, `Sync`, `AsChat`).
- Fixed here: `client/application/state_test.go` from R9a was not gofmt-clean (alignment of two one-line methods); `gofmt -l cmd internal` printed it. It is formatted now.

Tests moved by name (no name changed, none deleted; the 31 tests of `internal/cli` all have a new home):

- to `client/application`: `TestSendBatchOfflineSavesAll`, `TestOpenSealedRendersTextFileAndFailures`, `TestSendSurvivesADeadKeyDirectory`;
- to `client/adapters/tcp`: `TestLagWriterDoesNotBlockAfterDeath`, `TestDialOrderRing`;
- to `client/adapters/terminal`: `TestPrintReceiptFormat`, `TestRender`, `TestE2EECommand`, `TestSendFileGuards`, `TestSendFilePlainReferencesUpload`, `TestSendSealedFileHidesNameAndBytes`, `TestSendSealedFileReportsUnreadableSource`;
- to `client/adapters/filesystem`: `TestLegacyStateIsNumbered`;
- to `client/adapters/cryptosession`: `TestEnableAndModeRoundTrip`;
- to `cmd/chat/clientwire` (they drive the whole client against a scripted CS, so the composition root is their natural home, and `tcp` cannot import it without a cycle): `TestWindowLimitsInFlight`, `TestDevSeqNumbersPerConv`, `TestGoBackN`, `TestRenumberAfterStateLoss`, `TestRejectedHeadIsDropped`, `TestLagKeepsOrder`, `TestPendingSurvivesRestart`, `TestSyncSkipsLogHole`, `TestOneSyncInFlight`, `TestIncarnationOnEverySend`, `TestNeverGivesUpForGood`, `TestSyncFollowsMore`, `TestSyncErrorUnsticks`, `TestRecallCommand`, `TestNotAllowedIsDropped`, `TestDeliveredDebounced`, `TestBurstCommandWritesWholeWindow`, `TestStartCryptoLoadsKeysOrReportsWhy`.

New tests: `TestEngineRetriesOutOfOrderFromExpect`, `TestEnginePumpsWithinWindow`, `TestEngineDoesNotSendBeforeDurableEnqueue` (fake `Commands`; the last one blocks `StateStore.Save` and sees no `Send` until it returns), `TestEngineConstantsMatchTheContract` (the engine repeats `SyncPageSize`, `KindRecall` and three error codes because an application package cannot import the contract; the test pins them against `contract/proto`).

Assertion changes (the only ones): `TestOpenSealedRendersTextFileAndFailures` now feeds the engine a fake `Crypto.Open` (fixed plaintext or error) and asserts the same four strings; the real decrypt path is covered by the cryptosession tests. `TestSendSealedFileHidesNameAndBytes` checked the printed line `🔒 đọc đi 📎 plan.txt (N bytes, text/plain…`; it now decrypts the message with bob's keys and asserts the same text, name, size and type on the decoded `SealedContent`. The retry waits that tests shrank through package variables (`retryBackoff`, `slowRetry`) are `EngineOptions` fields now (`RetryBackoff`, `SlowRetry`).

Rulings and deviations from the plan:

- The composition is `cmd/chat/clientwire`, not code inside `cmd/chat/cli.go`: `cmd/chat` is `package main` and the `cs` test needs to start a real client.
- `lagWriter` is in `client/adapters/tcp`, not `terminal`: the connection uses it, and `tcp` importing `terminal` would be a dependency from the wire to the UI.
- `Commands` also has `Inbox() error` (the REPL's `inbox` command and the connect-time INBOX are frames the engine has to be able to ask for). `pump` sends one message with `Send` and several with `SendBatch`; the adapter writes them in order and stops at the first error, exactly like the old loop.
- Events: besides the plan's list there is `InboxResult` (the old `onFrame` printed and acted on it); `SendFailed` carries `Message` and `RetryAfterMs` (both are read today), `SyncFailed` carries `Message`. The engine prints the `! error …` line and decides retry versus drop; the adapter only chooses `SendFailed` (ERROR with a ref) or `SyncFailed` (without).
- `EngineOptions` has `User`, `Device`, `Window`, `Lag` (shown only in the burst timing line), `RetryBackoff` and `SlowRetry`; there is no `Quiet` option in the old code.
- The engine exposes the commands the REPL needs as methods: `SendText`, `SendFile`, `SendSealedFile` (new: the sealed branch of the old `sendSealedFile`), `Burst`, `Recall`, `Resend`, `MarkRead`, `RequestSync`, `RequestInbox`, `SetCrypto`, `Crypto`, `Stop`.
- The upload and file-encryption orchestration (`sendFile`, `sendSealedFile`, `encryptFile`) is `terminal/files.go`: it touches disk and HTTP, which the engine may not.
- `uuid` stays in `client/application` (`newPending`, `startIncarnation`), allowed by the matrix.

Findings: none.

Evidence (cloud box, Go 1.24.7, scratch copy with the `go` line lowered, uuid stubbed):

- `go test -race` of `client/application` (all 12 tests), `client/adapters/tcp` (3), `client/adapters/filesystem` (all state tests, the four round-trip cases, `TestLegacyStateIsNumbered`): PASS.
- `go test -race` of the 17 end-to-end tests in `cmd/chat/clientwire` against the scripted CS (`fakeCS`): PASS, in a copy where `crypto_test.go` was removed and `testenv.Eventually` replaced by a local loop (the real one pulls in pgx).
- `go build` of every `internal/client/...` package and `cmd/chat/clientwire`: OK. `go test ./internal/architecture`: PASS.
- Tolerant `go/types` check of `terminal`, `clientwire`, `e2estack`, `cryptosession`, `cs/adapters/tcp`, `load`, `sim` and `cmd/chat`, tests included: no error other than missing third-party modules and Go 1.25 `WaitGroup.Go`.
- Not run: the terminal tests and `TestStartCryptoLoadsKeysOrReportsWhy` (they need the Postgres-backed `e2estack`), the cs `TestRateLimitedKeepsOrder`, `load` and `sim` tests, `go vet ./...`, the task and full gates, and the DeskFlow check.

What the Mac run must do: `scripts/ca-gate.sh R9b ./internal/client/... ./cmd/chat/... ./internal/load ./internal/sim ./internal/cs/adapters/tcp ./internal/testenv/...` (the plan's list plus the packages that gained code or tests here), then `go test -p 1 -race -count=1 ./internal/client/... ./cmd/chat/...`.
