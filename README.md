# Chat Onboard

Chat learning workspace: React/Electron frontend and Go backend with PostgreSQL and Redis.

## Run both apps

Prerequisites: Node 24, pnpm 10.33.0, Go 1.26.10 or newer, Docker Desktop
running with Docker Compose, curl and openssl. Install pnpm with `npm install -g pnpm@10.33.0`.

```sh
./run.sh        # secure backend + login service + Electron app
./run.sh web    # trusting backend, no login + browser UI (the browser has no login yet)
```

`./run.sh` prepares everything it needs: it builds the backend, starts PostgreSQL/Redis,
two core and two TCP nodes and the login service (`chat auth`, :8100) with a random signing
secret kept in `backend/.run/auth-secret`, applies migrations, creates the accounts `alice`,
`bob` and `carol` (password in `backend/.run/demo-password`, or `$CHAT_DEMO_PASSWORD` if set),
installs frontend dependencies and the Electron binary if missing, and opens the desktop app.
Sign in as `alice`; run a second copy with another `--user-data-dir` for `bob`. Use **New chat**
to find people and start a direct chat or a group.

The two modes cannot share a running backend: `./run.sh` refuses to reuse one started in the
other mode, so run `./run.sh down` when switching.

```sh
./run.sh status
./run.sh down
```

Ctrl-C in the launch terminal stops the app. `down` stops the backend and database
containers without deleting them. PostgreSQL currently uses the container's writable layer:
**do not delete its container** if you need its data. Logs are in `backend/.run/`.
The default launcher runs in direct mode; Kafka is optional and has its own backend demos.

## Check the code

```sh
cd frontend
pnpm lint
pnpm typecheck
pnpm test
pnpm web:build
```

Backend checks: `cd backend && go vet ./... && go test -p 1 ./...`.
Tests requiring PostgreSQL/Redis/Kafka need the test environment documented in
[backend/CLAUDE.md](backend/CLAUDE.md); tests may skip if it is absent. Never run
integration tests against the demo database.

## Repository

`frontend/` comes from `Huyshadow/chat-learning`; `backend/` comes from
the original chat backend. This is a new combined source snapshot, including local
changes present at import. Original repository metadata is retained locally under
`.repo-backups/` and excluded from commits, along with dependencies and runtime files.

See [frontend/README.md](frontend/README.md) and [backend/README.md](backend/README.md)
for protocol walkthroughs, demos, and detailed checks.
