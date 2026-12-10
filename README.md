# Chat Onboard

Chat learning workspace: React/Electron frontend and Go backend with PostgreSQL and Redis.

## Run both apps

Prerequisites: Node 24, pnpm 10.33.0, Go 1.26.10 or newer, Docker Desktop
running with Docker Compose, curl and openssl. Install pnpm with `npm install -g pnpm@10.33.0`.

```sh
./run.sh
```

This builds the backend, starts PostgreSQL/Redis, two core/TCP nodes and the
account service (`chat auth`, port 8100), applies migrations, waits for readiness,
lists the empty demo Conversation 1 for Alice and Bob, creates the demo accounts (`alice`, `bob`, `carol`),
then builds and serves the browser frontend and opens the Electron desktop app next to it
(`NO_DESKTOP=1 ./run.sh` or `./run.sh up --no-desktop` skips the desktop app).
Open <http://127.0.0.1:4173> and sign in as `alice`; use **New chat** to find people and start a direct chat or a group; use a separate browser profile
(or the Electron app) for `bob`. Conversation 1 contains Alice and Bob.

## Signing in

Accounts have a name and a password; the apps never ask for a server. The first
`./run.sh` writes `backend/.env` (git-ignored, mode 600) with a random
`CHAT_AUTH_SECRET` (signs the access tokens) and `CHAT_DEMO_PASSWORD` (the password
of `alice`, `bob` and `carol`). Read it from that file; nothing prints it. An older database
that holds one of them under a different password is reset to it on launch.

Sign-in gives a 15-minute access token and a 7-day session. The browser keeps the
session in an HttpOnly cookie, Electron in the OS keychain, and both sign out
everywhere the account is used when you sign out. The apps find the chat servers
and the account service through `CHAT_SERVER` (default `127.0.0.1:7001,127.0.0.1:7002`,
tried in turn) and `CHAT_AUTH_URL` (default `http://127.0.0.1:8100`).

Operator commands (run in `backend/` with `set -a; source .env; set +a`):

```sh
printf '%s\n' "$PASSWORD" | bin/chat user add carol --display Carol --password-stdin
bin/chat user disable bob   # revokes bob's sessions and closes his live connections
bin/chat user enable bob    # bob can sign in again
```

```sh
./run.sh status
./run.sh down
```

Ctrl-C in the launch terminal stops the frontend and the desktop app. `down` stops the backend and
database containers without deleting the containers. PostgreSQL keeps its data in the
named Docker volume `backend_postgres_data`, so accounts and chats survive removing the
container; `docker compose down -v` or `docker volume rm` deletes them. Redis (inbox order)
has no named volume and starts empty if its container is removed.
An existing healthy backend is reused; a partially running backend must be stopped
before starting again. Logs are in `backend/.run/` and the frontend terminal.

To start Electron on its own, run `cd frontend && pnpm start` while the backend runs (it signs in the same way).

## Demo for an audience

Start the stack with `NO_DESKTOP=1 ./run.sh` in one terminal (the demo opens its own Electron window), then run `./run.sh demo` (same as `cd frontend && pnpm demo:auth`) in another. The Electron app takes the
left half of the screen and a browser the right half, and both walk through nine steps against the real stack: a wrong
password, two people signing in, a chat, a reload, signing out on one device while the other stays online, an operator
disabling and re-enabling an account, restarting the app, and too many wrong passwords. Each step puts its title on both
windows. `DEMO_PAUSE_MS` (default 3000) sets the pause between steps and `DEMO_SLOWMO_MS` (default 600) the delay before
each click; `DEMO_PAUSE_MS=6000 pnpm demo:auth` is slower, `DEMO_PAUSE_MS=0 DEMO_SLOWMO_MS=0 pnpm demo:auth` is a quick check.

## Check the code

```sh
cd frontend
pnpm lint
pnpm typecheck
pnpm test
pnpm web:build
```

Backend checks: `cd backend && go vet ./... && go test -p 1 ./...`.
Tests requiring PostgreSQL/Redis need the test environment documented in
[backend/CLAUDE.md](backend/CLAUDE.md); tests may skip if it is absent. Never run
integration tests against the demo database.

## End-to-end tests

Set up once: Docker Desktop running, then `cd frontend && pnpm install && pnpm exec playwright install chromium`.

Backend (Go, real processes; its own database `chat_e2e`, Redis DB 2 and ports 17xxx-19xxx, so demo data is safe):

```sh
cd backend
scripts/e2e.sh --fg              # whole suite in the foreground
scripts/e2e.sh                   # in the background; progress: scripts/e2e.sh status, log: .run/e2e.log
scripts/e2e.sh --fg -run Drill7  # only tests matching a regexp
```

Some drills pause Redis, so do not run a demo or `pnpm test:live` at the same time.

Frontend (Playwright, browser and Electron):

```sh
cd frontend
pnpm e2e > /tmp/e2e.log 2>&1 &   # builds the web app, packages Electron, runs Playwright
pnpm e2e:quick                   # Playwright only, when already built
```

These use a fake TCP fixture by default, so they do not prove the Go backend works. Do not run two packaging jobs together.

Both together, against the real backend and a real database (a separate Docker stack, so `./run.sh` can stay up):

```sh
cd frontend
pnpm test:live all     # backend gate, backend e2e, then the browser and Electron checks
pnpm test:live backend # only the New chat and auth e2e over real nodes
pnpm test:live ui      # only the browser login and chat specs on a real database
pnpm test:live down    # stop the test containers
```

`pnpm test:live all` includes `go test -race` over the whole backend and takes a long time. Check the output for
`SKIP` lines before calling a run green. `DEMO_PAUSE_MS=0 DEMO_SLOWMO_MS=0 ./run.sh demo` is a quick end-to-end check of
sign-in, sessions and the operator commands. What is automated and what is not is listed in
[docs/testing/login-and-new-chat.md](docs/testing/login-and-new-chat.md).

## Reactions

Messages carry multi-emoji reactions with Lottie animations, synced through a per-chat react log on the server
(REACT batches up, REACT_SIGNAL down, the client pulls the log). Five key results are checked on the live stack:

```sh
cd frontend
pnpm test:okr            # web; the HTML report is frontend/.run/okr-report.html
pnpm test:okr:desktop    # desktop app
```

See [frontend/docs/verification-reaction.md](frontend/docs/verification-reaction.md) for the checks,
[docs/observability.md](docs/observability.md) for logs, metrics and the live OKR board, and the renderer and storm
benchmarks in [frontend/README.md](frontend/README.md).

## Repository

`frontend/` comes from `Huyshadow/chat-learning`; `backend/` comes from
the original chat backend. This is a new combined source snapshot, including local
changes present at import. Original repository metadata is retained locally under
`.repo-backups/` and excluded from commits, along with dependencies and runtime files.

See [frontend/README.md](frontend/README.md) and [backend/README.md](backend/README.md)
for protocol walkthroughs, demos, and detailed checks.
