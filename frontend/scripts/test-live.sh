#!/usr/bin/env bash
# Run from any directory. Backend changes stay in the sibling's working tree.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
BACKEND=${CHAT_CLONE_DIR:-$(cd "$APP/../backend" && pwd)}
export COMPOSE_PROJECT_NAME=chat-learning-live
export COMPOSE_FILE="$BACKEND/docker-compose.yml:$APP/tests/live/docker-compose.override.yml"
export CHAT_CLONE_DIR="$BACKEND" DESKFLOW_DIR="$APP"
export CHAT_PG=postgres://chat:chat@127.0.0.1:55442/chat
export CHAT_REDIS=127.0.0.1:56389
export CHAT_PG_REPLICA=postgres://chat:chat@127.0.0.1:55443/chat CHAT_ETCD=http://127.0.0.1:52389
export CHAT_TEST_DB=chat_test CHAT_TEST_REDIS_DB=1
mkdir -p "$APP/.run/live"
cd "$BACKEND"
case ${1:-all} in
  up) docker compose --profile replica --profile etcd up -d --wait ;;
  gate)
    go vet ./...
    go test -p 1 -race -count=1 -json ./... > "$APP/.run/live/backend-gate.jsonl"
    ;;
  backend)
    go test -tags e2e -p 1 -count=1 -json -timeout 90m ./e2e/ > "$APP/.run/live/backend-e2e.jsonl"
    ;;
  ui)
    go build -o "$APP/.run/live/chat" ./cmd/chat
    # This database is exclusive to this runner; no demo DB is reset or seeded.
    if ! docker compose exec -T postgres psql -U chat -tAc "SELECT 1 FROM pg_database WHERE datname='chat_ui_test'" | grep -q 1; then
      docker compose exec -T postgres createdb -U chat chat_ui_test
    fi
    export CHAT_PG=postgres://chat:chat@127.0.0.1:55442/chat_ui_test
    export CHAT_PG_REPLICA= CHAT_REDIS_DB=4
    "$APP/.run/live/chat" migrate
    # Membership alone does not list an empty conversation in INBOX. Match the UI
    # fixture's initial Conversation 1 without inserting a synthetic chat message.
    for ui_user in alice bob; do
      docker compose exec -T redis redis-cli -n "$CHAT_REDIS_DB" ZADD "inbox:{$ui_user}" NX 0 1 >/dev/null
    done
    ui_core_pid= ui_cs_pid=
    cleanup() {
      if [[ -n $ui_cs_pid ]]; then kill "$ui_cs_pid" 2>/dev/null || true; wait "$ui_cs_pid" 2>/dev/null || true; fi
      if [[ -n $ui_core_pid ]]; then kill "$ui_core_pid" 2>/dev/null || true; wait "$ui_core_pid" 2>/dev/null || true; fi
    }
    trap cleanup EXIT INT TERM
    "$APP/.run/live/chat" core --node ui-core --listen 127.0.0.1:18001 --media-dir "$APP/.run/live/ui-media" > "$APP/.run/live/ui-core.log" 2>&1 & ui_core_pid=$!
    "$APP/.run/live/chat" cs --node ui-cs --listen 127.0.0.1:17001 --admin 127.0.0.1:19101 --core http://127.0.0.1:18001 > "$APP/.run/live/ui-cs.log" 2>&1 & ui_cs_pid=$!
    ui_ready=false
    for ((attempt=0; attempt<120; attempt++)); do
      if curl --silent --fail http://127.0.0.1:18001/readyz >/dev/null && curl --silent --fail http://127.0.0.1:19101/readyz >/dev/null; then ui_ready=true; break; fi
      sleep 0.5
    done
    if [[ $ui_ready != true ]]; then echo 'UI backend failed readiness; inspect .run/live/ui-*.log' >&2; exit 1; fi
    cd "$APP"
    DESKFLOW_WEB_E2E_SERVER=localhost:17001 pnpm exec playwright test > ".run/live/electron-direct-e2e.log" 2>&1
    ;;
  all)
    bash "$APP/scripts/test-live.sh" up
    bash "$APP/scripts/test-live.sh" gate
    bash "$APP/scripts/test-live.sh" backend
    bash "$APP/scripts/test-live.sh" ui
    ;;
  down) docker compose --profile replica --profile etcd stop ;;
  *) echo 'Usage: bash scripts/test-live.sh [up|gate|backend|ui|all|down]' >&2; exit 2 ;;
esac
