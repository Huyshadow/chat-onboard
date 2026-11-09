## R6a — media upload and download

Branch / commit: refactor/backend-units-R6a, stacked on refactor/backend-units-R5; commit containing this report.

Changed: the media service's HTTP handlers, policy and filesystem calls are separated. `internal/media/media.go` (the `Service`) is deleted; `internal/media` keeps only the saga processor until R6b.

- `core/application/media`: `Media`, `Caller`, the errors (`ErrNoMedia`, `ErrSizeMismatch`, `ErrMediaUnusable`, `ErrMediaComplete`, with the messages they had in `store`), the use-case errors (`ErrBadRequest`, `ErrTooLarge`, `ErrChunkRejected`, `ErrIncomplete`, `ErrHashMismatch`, `ErrChunkBody`, `*MissingChunkError`), `ChunkSize` (512 KiB) and `MaxSize` (200 MiB), the saga vocabulary (`job.go`: steps, states, `Job`, `StepOutcome`, `ErrNoJob`, `JobMaxAttempts`), the ports (`Repository`, `Blobs`, `Auditor`), and the use cases `UploadService` (`Init`, `PutChunk`, `Status`, `Complete`), `DownloadService.Open` (audit before serving, quarantined files never served) and `AttachmentService.AttachmentFor`.
- `core/adapters/postgres/media.go`: the seven repository methods on `*Pool` (same SQL, same `FOR SHARE` guard in `MarkChunk`, `CompleteMedia` still creates the job in one transaction). `*store.Store` has them by promotion; `store/media.go` is now type and error aliases.
- `core/adapters/filesystem/blobs.go`: `PutChunk` (temp file, hash while writing, caller decides, fsync, rename, directory fsync), `Assemble` (hard-link publish: the first good assembly is the file forever), `DropChunks`, `Open`.
- `core/adapters/http/media`: `handler.go` (the five routes, identity from `auth.Caller`, `WithAuth` is now `Config.AuthSecret`), `mapping.go` (JSON shapes and the one error-to-status table), `range.go` (security headers, `http.ServeContent`).
- `cmd/chat/corewire`: `NewMedia(MediaConfig)` composes the handler; `appmedia.AttachmentService` replaces the store-based `attachments` bridge of R3a and satisfies `appchat.Attachments` directly.

Consumers migrated: `cmd/chat/core.go`, `internal/cli` (crypto_test, upload_test), `internal/sim` (media_failover_test), the saga tests in `internal/media` (their own small env, built on `corewire.NewMedia`). No assertion changed.

Tests moved by name: `TestUploadResumeDownload`, `TestUploadRefusals`, `TestReadFollowsConversation`, `TestBadUploadCanRecover`, `TestLostChunkFileIsResent`, `TestNULInNameIsBadRequest`, `TestMediaReadsAreAudited`, `TestMediaTrustsTheTokenNotTheHeader`, `TestStoreFailureAnswers503Retry` to `core/adapters/http/media`; `TestFinishedFileNeverReplaced` to `core/adapters/filesystem` (it now calls `Blobs.Assemble`; the assertion is the same, the sentinel is `appmedia.ErrHashMismatch`); `TestMissingChunkErrorNamesTheChunk` to `core/application/media`; `TestCreateMediaIsContentAddressed`, `TestChunksAndComplete`, `TestAttachmentRules`, `TestMarkChunkAfterComplete` to `core/adapters/postgres`. `TestSendWithAttachment` in the HTTP chat adapter passes unchanged. The saga tests stay in `internal/media` until R6b.

New test: `TestDownloadHeadAndRange` (HEAD, `bytes=0-9`, `bytes=-5`, HEAD with a range, and an unsatisfiable range: 416 with `Content-Range: bytes */1048676`). The expected table was captured by running the legacy handler once on the same 1048676-byte file, then hard-coded; it also records that a 416 carries no `ETag` or `Cache-Control`.

Signature deviations and rulings:

- The plan's `Blobs` (`WriteChunk`, `ChunkExists`, `Assemble(h hash.Hash)`, `Open`, `Remove`) would have moved the "reject a wrong chunk before it becomes visible" and "publish only if the whole hash matches" decisions into the adapter, or forced a second read of the chunk. The ports are `PutChunk(ctx, id, n, r, limit, accept)`, `Assemble(ctx, id, chunks, accept)`, `DropChunks` and `Open`: the filesystem still hashes while it writes, and the use case supplies the policy (`accept`). Callers still never pass a path. `ChunkExists` has no caller in the legacy code (the missing-chunk case is discovered by `Assemble`), so it is not in the port.
- `Auditor` is a new port: the download use case must write the audit row before serving, and the audit chain stays in the legacy store until R7. `corewire` bridges it with a conversion to `store.AuditEvent`.
- `appmedia.ErrMediaUnusable` keeps its message (`store: attachment not usable`) and also matches the new domain error `chat.ErrAttachmentUnusable` (`errors.Is`), which `appchat.ErrAttachmentUnusable` now aliases. Application packages cannot import each other, so this is how the SEND use case recognises the media use case's refusal without a bridge. The message of `appchat.ErrAttachmentUnusable` is unchanged (`attachment not usable`).
- `PutChunk` takes the chunk index as an `int`; an unparsable index is passed as -1 and refused after the ownership check, so an unknown id still answers 404 before 400, as before.
- A download refused for any reason (unknown id, not allowed, quarantined) returns `ErrNoMedia`, the same 404 the handler always sent; the audit row is written for the last two, as before.
- The legacy rows for `internal/media` (code 110) stay until R6b.

Commands (Go 1.26.10, test database `chat_ca_verify`, Redis DB 12, `-p 1`): `scripts/ca-gate.sh R6a ./internal/core/... ./internal/media ./internal/store ./cmd/chat ./internal/cli ./internal/sim ./internal/load`: `GATE R6a OK pass=350`. The first two runs failed only in `TestColdMissLoadsOnce` (2 loads instead of 1) and once in `TestHotQueriesUseTheirIndex` (a planner choice on an empty table), both unrelated code that passed alone (30 of 30 and 8 of 8) and in the third run, right after the sandbox had restarted. The author ran them in a cloud sandbox with local Postgres 16, Redis and etcd, not the Mac's Docker services. The Mac run is authoritative.

Allowance rows removed: 0 (the code-109 rows are removed with R6b, per the plan); remaining total: 20.

Findings: none.
