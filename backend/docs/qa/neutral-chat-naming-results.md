# Neutral chat naming verification — 2026-11-06

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../architecture.md) for the current map.

## Result

Workspace: `chat-onboard`, branch `refactor/neutral-chat-naming`, base
`8b9cb868b546d8a81a39b0a06e7afadbe6273e68`. The working tree was clean before this task;
all changes in this PR belong to the naming cleanup. Remote `main` was fetched and
matched the base before publishing.

## Changes

Both frontend and backend now use neutral chat names in tests, environment variables,
HTTP headers, database defaults and creation commands, deployment resources, binaries,
agent instructions, documentation, and local generated app bundles. Updated every
existing tracked occurrence and matching path. Added the neutral naming rule to both
projects' `AGENTS.md` files. No old environment aliases remain.

Local database names were renamed in place to `chat`, `chat_ca_test`, `chat_ca_verify`,
and `chat_e2e`. Renamed the database account to `chat` and updated its local password.
Created `chat_test` and `chat_ui_test`. Verified PostgreSQL retained its original data
volume across container recreation. Test reset operations used the dedicated test DB.

All processes must be replaced together: identity headers, JWT issuer/audience,
signed-call domains, etcd namespace, audit advisory lock, and E2EE domains changed.
Old encrypted history needs the previous client; establish fresh encrypted sessions
and reissue device tokens. Existing database rows were preserved.

## Verification

Runtime: Go 1.26.10, Node 24.22.2, pnpm 10.33.0. Required local Docker services were
started. Integration checks needed execution outside the filesystem/network sandbox.

Backend environment: `CHAT_PG`, `CHAT_REDIS`, `CHAT_PG_REPLICA`, `CHAT_ETCD`,
`CHAT_TEST_DB=chat_test`, `CHAT_TEST_REDIS_DB=1`. The UI runner used the separate
`chat-learning-live` Docker project, UI database, and Redis DB 4.

| Command/check | Status | Evidence |
| --- | --- | --- |
| `git diff --check` and `gofmt -l cmd internal migrations` | passed | No whitespace/formatting findings |
| `go vet ./...` | passed | Exit 0; `backend/.run/naming/vet.log` |
| `go test -p 1 -race -json ./...` | passed | 447 test cases, 0 failed, 0 skipped; 29 tested packages; 5 packages have no tests; `.run/naming/tests.jsonl` |
| `go test -p 1 -race -json ./internal/store -run Audit` | passed | 4 cases after the final audit-lock rename; `.run/naming/audit-tests.jsonl` |
| `go build -o bin/chat ./cmd/chat` and `bin/chat migrate` | passed | Exit 0; `.run/naming/build.log`, `.run/naming/migrate.log` |
| `python3 -m unittest discover -s .claude/hooks -p 'test_*.py'` with Go on PATH | passed | 6 tests; initial run without Go on PATH had 2 environment failures |
| `corepack pnpm lint` and `corepack pnpm typecheck` | passed | `frontend/.run/naming/{lint,typecheck}.log` |
| `corepack pnpm test --maxWorkers=2` | passed on rerun | 831 cases / 60 files; initial run had one filesystem-timing failure in unchanged upload retry test; isolated 16-case rerun and full rerun passed; `frontend/.run/naming/{tests,upload-retry,tests-retry}.log` |
| `corepack pnpm test:transport` | passed | 33 tests / 2 files; `frontend/.run/naming/transport.log` |
| `corepack pnpm web:build` | passed | `frontend/.run/naming/web-build.log` |
| `corepack pnpm package` with local pnpm shim on PATH | passed | `frontend/.run/naming/package.log`; first invocation lacked the pnpm executable required by Forge |
| `bash scripts/test-live.sh up` then `bash scripts/test-live.sh ui` | passed with existing placeholders | 23 passed, 7 pre-existing reaction placeholders skipped; `frontend/.run/live/electron-direct-e2e.log`; includes actual media upload/range/save and browser/Electron exchange |
| Current tracked content/path scan, project env files, shell startup assignment names, inherited env keys | passed | No old naming found in current indexed content/paths or matching configuration assignments |
| Focused independent code review | addressed | Fixed encoded audit-lock name; documented coordinated restart and crypto/token compatibility |

## Remaining work and boundaries

Full chaos/backend E2E and simulator suites were not run. The simulator's fleet lab
was already absent from this frontend; renaming its reference does not implement it.
Historical Git commits, `.repo-backups`, other worktrees and unrelated applications
were not modified. This is a current-source/local-project rename, not a disk-wide
history purge. Local generated artifacts are ignored and are not part of the PR.
