#!/usr/bin/env bash
# Run from any directory. Backend changes stay in the sibling's working tree.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
BACKEND=${CHAT_CLONE_DIR:-$(cd "$APP/../backend" && pwd)}
export COMPOSE_PROJECT_NAME=chat-learning-live
export COMPOSE_FILE="$BACKEND/docker-compose.yml:$APP/tests/live/docker-compose.override.yml"
export CHAT_CLONE_DIR="$BACKEND" DESKFLOW_DIR="$APP"
# Credentials come from backend/.env (never a literal here). The worktree has no .env of its own, so fall back to the
# main checkout. Only the host port and database differ from the demo stack: the live override publishes Postgres on 55442.
env_file=${CHAT_ENV_FILE:-$BACKEND/.env}
[ -f "$env_file" ] || env_file="$(dirname "$(git -C "$APP" rev-parse --path-format=absolute --git-common-dir)")/backend/.env"
[ -f "$env_file" ] || { echo "no backend/.env found; set CHAT_ENV_FILE" >&2; exit 1; }
set -a; . "$env_file"; set +a
: "${CHAT_PG:?CHAT_PG missing from $env_file}"
live_pg() { printf '%s' "$CHAT_PG" | sed -E "s#@[^/]+/[^/?]*#@127.0.0.1:55442/$1#"; }
export CHAT_PG="$(live_pg chat)"
export CHAT_REDIS=127.0.0.1:56389
export CHAT_TEST_DB=chat_test CHAT_TEST_REDIS_DB=1
mkdir -p "$APP/.run/live"
cd "$BACKEND"
case ${1:-all} in
  up) docker compose up -d --wait ;;
  gate)
    go vet ./...
    go test -p 1 -race -count=1 -json ./... > "$APP/.run/live/backend-gate.jsonl"
    ;;
  backend)
    go test -tags e2e -p 1 -count=1 -json -timeout 90m ./e2e/ > "$APP/.run/live/backend-e2e.jsonl"
    ;;
  # bench: the same backend and builds as ui, started once, then the renderer benchmark's runner (scripts/bench/renderers.mjs)
  # runs every bench spec against it, one at a time. perf: the same, then the perf matrix runner (bench/bench.mjs at the repo root).
  ui|bench|perf)
    # Ports are overridable so a second runner (or a lab run) holding the defaults does not block this one.
    ui_core_port=${UI_CORE_PORT:-18001} ui_cs_port=${UI_CS_PORT:-17001} ui_admin_port=${UI_ADMIN_PORT:-19101} ui_auth_port=${UI_AUTH_PORT:-18100}
    go build -o "$APP/.run/live/chat" ./cmd/chat
    # This database is exclusive to this runner; no demo DB is reset or seeded.
    if ! docker compose exec -T postgres psql -U chat -tAc "SELECT 1 FROM pg_database WHERE datname='chat_ui_test'" | grep -q 1; then
      docker compose exec -T postgres createdb -U chat chat_ui_test
    fi
    export CHAT_PG="$(live_pg chat_ui_test)"
    export CHAT_REDIS_DB=4
    # debug level so the OK react.batch / react.applied / react.pull lines reach .run/live/ui-*.log: the
    # reaction observability harness joins them by trace id (grep <trace-id> .run/live/*.log).
    export CHAT_LOG=debug
    "$APP/.run/live/chat" migrate
    # The react catalogue (all 26 reacts with their parts) goes in before the core starts, so the client has something to sync.
    # Without the source folder the placeholder rows stay and the specs see no parts.
    react_manifest="$APP/.run/react-manifest/manifest.json"
    (cd "$APP" && node scripts/import-reaction-assets.mjs --manifest "$react_manifest") \
      || echo "react manifest not built (source folder missing?); the catalogue keeps its placeholder rows" >&2
    if [[ -f $react_manifest ]]; then "$APP/.run/live/chat" reacts load --media-dir "$APP/.run/live/ui-media" "$react_manifest"; fi
    # Membership alone does not list an empty conversation in INBOX. Match the UI
    # fixture's initial Conversation 1 without inserting a synthetic chat message.
    for ui_user in alice bob; do
      docker compose exec -T redis redis-cli -n "$CHAT_REDIS_DB" ZADD "inbox:{$ui_user}" NX 0 1 >/dev/null
    done
    # Sign-in is real here: a throwaway signing key and password, a `chat auth` on its own port, and the two
    # accounts the specs use. Nothing is written to disk or printed.
    export CHAT_AUTH_SECRET="$(openssl rand -base64 32)"
    export DESKFLOW_WEB_E2E_PASSWORD="$(openssl rand -base64 12)"
    # The accounts of an earlier run keep the earlier password: clear their logins in this exclusive database first.
    docker compose exec -T postgres psql -U chat -d chat_ui_test -q -c "UPDATE users SET login_name_norm = NULL, password_hash = NULL WHERE user_id IN ('alice', 'bob')" >/dev/null
    for ui_user in alice bob; do
      printf '%s\n' "$DESKFLOW_WEB_E2E_PASSWORD" | "$APP/.run/live/chat" user add "$ui_user" --password-stdin >/dev/null
    done
    ui_core_pid= ui_cs_pid= ui_auth_pid=
    cleanup() {
      if [[ -n $ui_auth_pid ]]; then kill "$ui_auth_pid" 2>/dev/null || true; wait "$ui_auth_pid" 2>/dev/null || true; fi
      if [[ -n $ui_cs_pid ]]; then kill "$ui_cs_pid" 2>/dev/null || true; wait "$ui_cs_pid" 2>/dev/null || true; fi
      if [[ -n $ui_core_pid ]]; then kill "$ui_core_pid" 2>/dev/null || true; wait "$ui_core_pid" 2>/dev/null || true; fi
    }
    trap cleanup EXIT INT TERM
    "$APP/.run/live/chat" core --node ui-core --listen 127.0.0.1:$ui_core_port --media-dir "$APP/.run/live/ui-media" > "$APP/.run/live/ui-core.log" 2>&1 & ui_core_pid=$!
    "$APP/.run/live/chat" cs --node ui-cs --listen 127.0.0.1:$ui_cs_port --admin 127.0.0.1:$ui_admin_port --core http://127.0.0.1:$ui_core_port > "$APP/.run/live/ui-cs.log" 2>&1 & ui_cs_pid=$!
    "$APP/.run/live/chat" auth --listen 127.0.0.1:$ui_auth_port > "$APP/.run/live/ui-auth.log" 2>&1 & ui_auth_pid=$!
    ui_ready=false
    for ((attempt=0; attempt<120; attempt++)); do
      if curl --silent --fail http://127.0.0.1:$ui_core_port/readyz >/dev/null && curl --silent --fail http://127.0.0.1:$ui_admin_port/readyz >/dev/null && curl --silent --fail http://127.0.0.1:$ui_auth_port/readyz >/dev/null; then ui_ready=true; break; fi
      sleep 0.5
    done
    if [[ $ui_ready != true ]]; then echo 'UI backend failed readiness; inspect .run/live/ui-*.log' >&2; exit 1; fi
    cd "$APP"
    # The specs launch the built app (`electron .`), which `pnpm start` leaves pointing at a dev server that
    # is gone once it exits: blank windows. Build the web client, the IndexedDB page and a production bundle first.
    # Test builds carry the renderer benchmark's renderers (REACTION_BENCH=1), so a spec can pick any REACTION_RENDERER.
    # TEST_LIVE_PREBUILT=1 (a bench's later runs): the builds of its first run are reused; REACTION_* is read when the app starts.
    export REACTION_BENCH=${REACTION_BENCH:-1}
    if [[ ${TEST_LIVE_PREBUILT:-0} != 1 ]]; then
      pnpm web:build
      pnpm exec vite build --config vite.idb-conformance.config.ts
      pnpm exec electron-forge package
    fi
    export CHAT_SERVER=127.0.0.1:$ui_cs_port CHAT_AUTH_URL=http://127.0.0.1:$ui_auth_port DESKFLOW_MEDIA_SERVER=http://127.0.0.1:$ui_core_port DESKFLOW_WEB_E2E_SERVER=localhost:$ui_cs_port
    if [[ $1 == bench ]]; then
      node scripts/bench/renderers.mjs "${@:2}"
    elif [[ $1 == perf ]]; then
      node "$APP/../bench/bench.mjs" "${@:2}"
    else
      pnpm exec playwright test "${@:2}" > ".run/live/electron-direct-e2e.log" 2>&1
    fi
    ;;
  all)
    bash "$APP/scripts/test-live.sh" up
    bash "$APP/scripts/test-live.sh" gate
    bash "$APP/scripts/test-live.sh" backend
    bash "$APP/scripts/test-live.sh" ui
    ;;
  down) docker compose stop ;;
  *) echo 'Usage: bash scripts/test-live.sh [up|gate|backend|ui [playwright args]|bench [--only sweep|kinds|kr1|gate] [--resume <run>] [--repeats n]|perf [--runs=n] [--profiles=..] [--only=..] [--renderers=..] [--resume=<raw>]|all|down]' >&2; exit 2 ;;
esac
