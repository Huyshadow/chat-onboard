## R9a — client state and crypto

Branch / commit: refactor/backend-units-R9a, stacked on refactor/backend-units-R8; commit containing this report.

**Gate status: NOT RUN.** Same situation as R8: the cloud box has Go 1.24.7, no Go 1.26.10, no Postgres/Redis/etcd and no third-party modules. `scripts/ca-gate.sh R9a ./internal/client/... ./internal/cli ./internal/load ./internal/sim ./cmd/chat` has not been run anywhere; the Mac run is the authoritative one.

Changed:

- `internal/client/application` (stdlib, `domain/chat` and uuid only): `records.go` (`PendingMessage`, `StateSnapshot`), `ports.go` (`StateStore`, `Crypto`), `state.go` (`Verdict`, `State` with `Cursor`, `Apply`, `SkipTo`, `Enqueue`, `Pending`, `Renumber`, `Ack`, `Head`, `Find`, `PendingConvs`, `startIncarnation`, `Save`, `SaveLazy`, and `LoadState(StateStore)`). The rules and teaching comments are the old `cli/state.go`; `Save`/`SaveLazy` build a copy of the persistent fields under the lock (a nil outbox stays nil) and hand it to the store while holding `saveMu`.
- `internal/client/adapters/filesystem/state.go`: `StateStore` (`NewFileStateStore`, `Load`, `Save`, `SaveLazy`), the private `stateFile` DTO that reuses `proto.SendMsg` as the codec (same keys, same order, same `omitempty`), `saveDurably`, `saveAtomic`, `writeSynced` and the `syncFile` test seam moved as they were (Save: both fsyncs; SaveLazy: none; mode 0600), and `WriteFileDurably`, an exported wrapper so the key file uses the same routine.
- `git mv internal/e2ee internal/client/adapters/e2ee` (package `e2ee`, no code change; all its tests moved with it).
- `internal/client/adapters/cryptosession/session.go` is `cli/crypto.go` (package `cryptosession`, `Crypto` and its methods unchanged; the key file is written through `filesystem.WriteFileDurably`). `Open` takes a `chat.Message`: it only reads `ConvID`, `Sender`, `SenderDevice` and `Sealed`, so no mapping is needed inside the adapter. A compile-time check pins it to `application.Crypto`.
- `internal/client/adapters/http/upload.go` is `cli/upload.go` (package `http`, `Upload` and `UploadWithToken` unchanged).
- `internal/cli` keeps compiling through wrappers until R9b: `state.go` (`State` embeds `*application.State` and re-declares `Enqueue`, `Pending`, `Head`, `Find` on `proto.SendMsg`; `Verdict` and its constants are aliases), `convert.go` (the wire/application mappings) and `upload.go` (`Upload`, `UploadWithToken`). `Client.crypto` is now the `application.Crypto` interface (so the dead-directory test can use a fake) and `NewCrypto` comes from `cryptosession`.
- Allowance rows removed: 2 (`internal/cli -> internal/e2ee`, code 114; the import now goes through the client path, which a legacy package may import freely); `legacy-ceiling.json` mirrors `legacy.json`. No code-113 row existed, so none was removed under that code. Remaining: 7.
- Fixtures: `docs/qa/fixtures/clean-architecture/client-state-goldens/` (see the README there for how they were generated).

Tests moved by name (no name changed, none deleted):

- to `client/application` (against an in-memory `StateStore`): `TestApplyVerdicts`, `TestSaveLoad`, `TestOutboxHeadsPerConv`, `TestOutboxSurvivesRestart`, `TestVerdictString`;
- to `client/adapters/filesystem`: `TestSaveFsyncsBeforeAndAfterRename`, `TestSaveKeepsOldFileWhenFsyncFails`, `TestSaveLazySkipsFsync`, and the `client-state.json` subtest of `TestLegacyClientFileContracts`;
- to `client/adapters/cryptosession`: all of `crypto_test.go` (`TestE2EEDelivers` … `TestOneProcessPerDevice`), `TestContains`, and the `client-keys.json` subtest of `TestLegacyClientFileContracts` (the test name now lives in two packages, one subtest each, so both subtest names are still reported);
- to `client/adapters/http`: `TestUploadResumes`, `TestUploadCoreFailover`, `TestUploadDoesNotFailOverRefusals`;
- to `client/adapters/e2ee`: every test of `internal/e2ee`;
- stay in `cli`: `TestDialOrderRing` (now `dial_test.go`; it tests `dialOrder`, which moves in R9b), and `TestSendSurvivesADeadKeyDirectory`, which now uses a fake `application.Crypto` (it used to reach into `Crypto.base` and its cache).

New tests: `TestClientStateFileRoundTrip` (4 cases against goldens made by the legacy code, durable and lazy save, file mode 0600, fresh and propagated incarnation), `TestSealedNilAndEmptyAreOmitted`, `TestAmbiguousAckRetryReusesCiphertext`, `TestDeadKeyDirectoryRefusesToSealButRemembersTheMode` (the `Crypto` half of the old dead-directory test, using the real adapter against a dead directory).

Rulings and deviations:

- `NewFileStateStore` is in `client/adapters/filesystem`, not in `application`: the layer matrix forbids `application` from importing an adapter.
- `application.State` still has exported `Cursors`, `Outbox`, `DevSeqs`, `Inc` fields (without JSON tags) because `cli` and its tests read `st.Inc`; R9b can hide them.
- `PendingMessage.Attachment` is `*chat.Attachment`; the store maps to and from `proto.Attachment`.
- A test-only helper, `internal/cli/e2e_stack_test.go`, is a trimmed copy of the stack in the cryptosession tests; it goes away with `cli`.

Findings: none.

Evidence (cloud box, Go 1.24.7, scratch copy with the `go` line lowered, uuid stubbed):

- `go test -race` of `client/application`, `client/adapters/filesystem`, `client/adapters/e2ee`: PASS (the new round trip, fsync-order, lazy-save and ciphertext-reuse tests among them).
- `go build` of `internal/cli` and every `internal/client/...` package: OK. `go test ./internal/architecture`: PASS.
- Goldens: generated from the untouched `cli/state.go` (see the fixtures README).
- Tolerant `go/types` check of the test files of `cli`, `cryptosession` and `http`: no error other than the missing third-party modules.
- Not run: the cryptosession, http-upload and cli tests (they need Postgres/Redis), `go vet ./...`, `gofmt -l cmd internal` over the whole tree, the task gate.

What the Mac run must do: `scripts/ca-gate.sh R9a ./internal/client/... ./internal/cli ./internal/load ./internal/sim ./cmd/chat`.
