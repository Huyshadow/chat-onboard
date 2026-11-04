# Verification and shared infrastructure

The authoritative gates are `CLAUDE.md` and `.github/workflows/gate.yml`. Read their current versions.
Use the Go version in `go.mod`; the current tree requires 1.26.10.

1. Format changed Go files, run `go vet ./...`, and run `go test -p 1 -race -v ./...` with the required
   infrastructure configured. Run the CI vulnerability check when dependencies/security are affected.
2. `-p 1` is required: packages reset the same test DB. `internal/testenv` uses `zalo_test` and Redis DB 1
   by default; tests TRUNCATE/FLUSHDB. Check overrides before running; never use demo DB `zalo` or Redis DB 0.
3. Postgres/Redis/Kafka variables alone do not cover M8: use replica and etcd profiles plus
   `ZALO_PG_REPLICA` and `ZALO_ETCD` for those integrations. Missing variables can yield successful exits
   with skipped tests. Read verbose/JSON output and report skips and reasons explicitly.
4. Backend E2E uses `scripts/e2e.sh` in the background; `scripts/e2e.sh status` and `.run/e2e.log` show results.
   It has its own DB/Redis namespace but chaos pauses shared containers. Do not overlap it with demos,
   another chaos run, or DeskFlow live E2E. Check running work first; never kill another agent's run.
5. Protocol/client changes also need DeskFlow's relevant tests. `pnpm test` uses injected transports;
   `pnpm test:transport` repeats the client scenarios with TCP/HTTP. Electron E2E runs in the background,
   one packaged run at a time; repeat entire serial specs rather than one test with `-g`.

An environment failure is evidence about the environment. Do not remove a test, weaken an assertion,
disable security or relabel a skip to make the report green. If sockets/downloads/Electron cannot run,
complete independent checks and provide exact rerun commands. Record exit codes, counts, runtime,
commit/dirty state and logs using `docs/agent-output.md`.
