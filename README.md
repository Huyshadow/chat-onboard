# Chat Onboard

Chat learning workspace: React/Electron frontend and Go backend with PostgreSQL and Redis.

## Run both apps

Prerequisites: Node 24, pnpm 10.33.0, Go 1.26.10 or newer, Docker Desktop
running with Docker Compose, and curl. Install pnpm with `npm install -g pnpm@10.33.0`.

```sh
./run.sh
```

This builds the backend, starts PostgreSQL/Redis and two core/TCP nodes,
applies migrations, waits for readiness, lists the empty demo Conversation 1 for
Alice and Bob, then builds and serves the browser frontend.
Open <http://127.0.0.1:4173> and sign in as `alice` with server `localhost:7001`.
Use a separate browser profile for `bob`; Conversation 1 contains Alice and Bob.

```sh
./run.sh status
./run.sh down
```

Ctrl-C in the launch terminal stops the frontend. `down` stops the backend and
database containers without deleting the containers. PostgreSQL currently uses the
container's writable layer: **do not delete its container** if you need its data.
An existing healthy backend is reused; a partially running backend must be stopped
before starting again. Logs are in `backend/.run/` and the frontend terminal.

For Electron, run `cd frontend && pnpm start` in another terminal while the backend runs.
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
