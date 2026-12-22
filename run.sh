#!/usr/bin/env bash
# Start from any directory; Ctrl-C stops the browser server and the Electron app, backend stays up.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
cd "$ROOT"
ENV_FILE="$ROOT/backend/.env"
# backend/.env is git-ignored. It holds the signing key and the demo password; nothing here ever prints them.
load_env() {
  if [[ ! -f $ENV_FILE ]]; then
    need openssl
    umask 077
    : >"$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo 'Created backend/.env.'
  fi
  # The signing key and the demo password: generated when missing, never replaced (that would sign everyone out).
  if ! grep -q '^CHAT_AUTH_SECRET=' "$ENV_FILE"; then
    need openssl
    printf 'CHAT_AUTH_SECRET=%s\n' "$(openssl rand -base64 32)" >>"$ENV_FILE"
    echo 'Added a new CHAT_AUTH_SECRET to backend/.env.'
  fi
  if ! grep -q '^CHAT_DEMO_PASSWORD=' "$ENV_FILE"; then
    need openssl
    printf 'CHAT_DEMO_PASSWORD=%s\n' "$(openssl rand -base64 12)" >>"$ENV_FILE"
    echo 'Added a new CHAT_DEMO_PASSWORD to backend/.env.'
  fi
  chmod 600 "$ENV_FILE"
  # App settings: added when missing, never overwriting a value already in the file.
  local entry
  for entry in 'NO_DESKTOP=0' 'CHAT_SERVER=127.0.0.1:7001,127.0.0.1:7002' 'CHAT_AUTH_URL=http://127.0.0.1:8100'; do
    grep -q "^${entry%%=*}=" "$ENV_FILE" || { printf '%s\n' "$entry" >>"$ENV_FILE"; echo "Added ${entry%%=*} to backend/.env."; }
  done
  # CHAT_PG: the demo Postgres from backend/docker-compose.yml (its POSTGRES_USER/PASSWORD/DB, host port 55432).
  grep -q '^CHAT_PG=' "$ENV_FILE" || {
    printf 'CHAT_PG=postgres://%s:%s@localhost:%s/%s\n' chat chat 55432 chat >>"$ENV_FILE"
    echo 'Added CHAT_PG to backend/.env.'
  }
  # CHAT_REDIS / CHAT_REDIS_DB: the demo Redis from backend/docker-compose.yml (host port 56379, database 0).
  for entry in "CHAT_REDIS=localhost:56379" 'CHAT_REDIS_DB=0'; do
    grep -q "^${entry%%=*}=" "$ENV_FILE" || { printf '%s\n' "$entry" >>"$ENV_FILE"; echo "Added ${entry%%=*} to backend/.env."; }
  done
  # A value given on the command line (NO_DESKTOP=1 ./run.sh) wins over the file.
  local keep_no_desktop=${NO_DESKTOP-} keep_server=${CHAT_SERVER-} keep_auth_url=${CHAT_AUTH_URL-}
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  NO_DESKTOP=${keep_no_desktop:-$NO_DESKTOP} CHAT_SERVER=${keep_server:-$CHAT_SERVER} CHAT_AUTH_URL=${keep_auth_url:-$CHAT_AUTH_URL}
}
# demo_login_ok: true when CHAT_DEMO_PASSWORD signs the account in; the probe session is signed out again.
demo_login_ok() {
  local body token
  body=$(printf '{"login":"%s","password":"%s","device_id":"run-sh-probe","platform":"cli"}' "$1" "$CHAT_DEMO_PASSWORD" \
    | curl -s --max-time 5 -X POST http://127.0.0.1:8100/auth/login -H 'content-type: application/json' --data-binary @-) || return 1
  token=$(printf '%s' "$body" | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
  [[ -n $token ]] || return 1
  curl -s --max-time 5 -o /dev/null -X POST http://127.0.0.1:8100/auth/logout -H "authorization: Bearer $token" || true
}
chat_user_add() {
  printf '%s\n' "$CHAT_DEMO_PASSWORD" | backend/bin/chat user add "$1" --display "$2" --password-stdin 2>&1
}
add_demo_user() {
  local user=$1 display out
  display="$(printf '%s' "${user:0:1}" | tr '[:lower:]' '[:upper:]')${user:1}"
  if out=$(chat_user_add "$user" "$display"); then return 0; fi
  [[ $out == *'already exists'* ]] || { echo "Could not add $user: $out" >&2; exit 1; }
  demo_login_ok "$user" && return 0
  (cd backend && docker compose exec -T postgres psql -U chat -d chat -q -c "UPDATE users SET login_name_norm = NULL, password_hash = NULL WHERE user_id = '$user'" >/dev/null)
  out=$(chat_user_add "$user" "$display") || { echo "Could not reset $user: $out" >&2; exit 1; }
  echo "Reset $user to CHAT_DEMO_PASSWORD."
}
need() { command -v "$1" >/dev/null || { echo "Missing $1. See README.md prerequisites." >&2; exit 1; }; }
# free_port: kills whatever listens on the port (SIGTERM, then SIGKILL after 5s) and waits until it is free.
free_port() {
  local pids attempt
  pids=$(lsof -ti "tcp:$1" -sTCP:LISTEN 2>/dev/null || true)
  [[ -n $pids ]] || return 0
  echo "Port $1 is in use; stopping pid(s) ${pids//$'\n'/ }."
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  for ((attempt=0; attempt<50; attempt++)); do
    nc -z 127.0.0.1 "$1" 2>/dev/null || return 0
    sleep 0.1
  done
  # shellcheck disable=SC2086
  kill -9 $(lsof -ti "tcp:$1" -sTCP:LISTEN 2>/dev/null || true) 2>/dev/null || true
  sleep 0.5
  ! nc -z 127.0.0.1 "$1" 2>/dev/null || { echo "Could not free port $1." >&2; exit 1; }
}
ready() { curl -fsS --max-time 2 "http://127.0.0.1:$1/readyz" >/dev/null 2>&1; }
case "${1:-up}" in
  up)
    for tool in node pnpm go docker curl nc lsof; do need "$tool"; done
    docker info >/dev/null 2>&1 || { echo 'Start Docker Desktop first.' >&2; exit 1; }
    docker compose version >/dev/null
    load_env
    if ready 8001 && ready 8002 && ready 9101 && ready 9102 && ready 8100; then
      echo 'Backend already ready; reusing it.'
    else
      # A partial or stale backend still holds some ports: free them first, then init.
      for port in 7001 7002 8001 8002 8100 9101 9102; do free_port "$port"; done
      bash backend/scripts/demo.sh up
    fi
    backend_ready=false
    for ((attempt=0; attempt<60; attempt++)); do
      if ready 8001 && ready 8002 && ready 9101 && ready 9102 && ready 8100; then backend_ready=true; break; fi
      sleep 1
    done
    [[ $backend_ready == true ]] || { echo 'Backend readiness timed out; inspect backend/.run/*.log.' >&2; exit 1; }
    # Membership is seeded by migrate; INBOX also needs an entry to show an empty chat.
    # NX preserves the ordering of an existing conversation without inserting a message.
    for demo_user in alice bob; do
      (cd backend && docker compose exec -T redis redis-cli ZADD "inbox:{$demo_user}" NX 0 1 >/dev/null)
    done
    # The demo accounts. A new database gets them with CHAT_DEMO_PASSWORD; an existing one that holds
    # them under another password (an older run) gets them reset, because these two are demo-only.
    for demo_user in alice bob carol; do add_demo_user "$demo_user"; done
    echo 'Sign in as alice, bob or carol; the password is CHAT_DEMO_PASSWORD in backend/.env'
    # Observing (test harness): on when the collector (cd frontend && pnpm observe) already answers, or with OBSERVE=1,
    # which starts it. The desktop app reads CHAT_OBSERVE from this environment; the web page also needs ?observe=1.
    observe_url=${CHAT_OBSERVE_URL:-http://127.0.0.1:${CHAT_OBSERVE_PORT:-7090}}
    observe_page=
    if [[ ${OBSERVE:-} == 1 ]] && ! curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1; then
      mkdir -p frontend/.run/observe
      (cd frontend && exec node scripts/observe/collector.mjs >.run/observe/collector.log 2>&1) &
      for ((attempt=0; attempt<40; attempt++)); do
        curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1 && break
        sleep 0.1
      done
    fi
    if [[ ${OBSERVE:-} != 0 ]] && curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1; then
      export CHAT_OBSERVE=1 CHAT_OBSERVE_URL=$observe_url OKR_RUN_ID=${OKR_RUN_ID:-run-sh-$(date +%Y%m%d-%H%M%S)}
      observe_page="?observe=1&run_id=$OKR_RUN_ID"
      echo "Observing on: events go to $observe_url under run $OKR_RUN_ID (pnpm logs --run $OKR_RUN_ID)."
      # The live page (one row per tap, tap → paint on the other device) and Grafana (dashboard Reactions), each in a
      # browser tab. OBSERVE_OPEN=0 opens nothing; a Grafana stack that fails to start (no Docker) does not stop the run.
      if [[ ${OBSERVE_OPEN:-1} == 1 ]] && command -v open >/dev/null; then
        open "$observe_url/"
        if curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 || bash backend/scripts/demo.sh observe up; then
          open 'http://127.0.0.1:3000/?from=now-15m&to=now&refresh=5s'
        else
          echo 'The Grafana stack did not start (see above); the run goes on without it.' >&2
        fi
      fi
    fi
    # A stale browser server from an earlier run still holds the frontend port.
    free_port 4173
    # The browser's /api/media routes forward to core-1's media service; the web server's own default (18801) is the Docker layout.
    export DESKFLOW_MEDIA_SERVER=${DESKFLOW_MEDIA_SERVER:-http://127.0.0.1:8001}
    cd frontend
    if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
    echo "Frontend: http://127.0.0.1:4173$observe_page · chat servers: 127.0.0.1:7001,127.0.0.1:7002 · accounts: 127.0.0.1:8100"
    if [[ ${NO_DESKTOP:-} == 1 || ${2:-} == --no-desktop ]]; then exec pnpm web; fi
    # Browser server and the Electron app together; each in its own process group so Ctrl-C stops both.
    set -m
    pnpm web & web_pid=$!
    desktop_pid=
    trap '[[ -n $desktop_pid ]] && kill -- "-$desktop_pid" 2>/dev/null; kill -- "-$web_pid" 2>/dev/null; exit 0' INT TERM
    for ((attempt=0; attempt<180; attempt++)); do
      curl -fsS --max-time 2 http://127.0.0.1:4173/api/config >/dev/null 2>&1 && break
      kill -0 "$web_pid" 2>/dev/null || { echo 'Frontend server exited before it was ready.' >&2; exit 1; }
      sleep 1
    done
    # A desktop app left from an earlier run holds the single-instance lock: the new one would quit at once, silently.
    electron_bin="$ROOT/frontend/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
    stale=$(pgrep -f "$electron_bin" || true)
    if [[ -n $stale ]]; then
      echo "Stopping the desktop app left from an earlier run (pid ${stale//$'\n'/ })."
      # shellcheck disable=SC2086
      kill $stale 2>/dev/null || true
      for ((attempt=0; attempt<50; attempt++)); do
        pgrep -f "$electron_bin" >/dev/null || break
        sleep 0.1
      done
      # shellcheck disable=SC2086
      kill -9 $stale 2>/dev/null || true
    fi
    mkdir -p .run/live
    echo 'Starting the Electron app (skip it with NO_DESKTOP=1 ./run.sh); its output is also in frontend/.run/live/desktop.log'
    # </dev/null: electron-forge reads the terminal, and a background process group that does is stopped (SIGTTIN).
    # tee through a process substitution so $! stays pnpm's pid (the group Ctrl-C kills).
    pnpm start </dev/null > >(tee .run/live/desktop.log) 2>&1 & desktop_pid=$!
    wait "$web_pid"
    ;;
  down)
    need docker
    bash backend/scripts/demo.sh down
    echo 'Backend stopped; database containers retained. Stop the frontend with Ctrl-C in its terminal.'
    ;;
  status)
    failed=0
    for port in 8001 8002 8100 9101 9102; do
      if ready "$port"; then echo "Backend :$port ready"; else echo "Backend :$port unavailable"; failed=1; fi
    done
    if curl -fsS --max-time 2 http://127.0.0.1:4173/api/config >/dev/null; then
      echo 'Frontend http://127.0.0.1:4173 ready'
    else echo 'Frontend unavailable'; failed=1; fi
    exit "$failed"
    ;;
  env)
    # Only create or complete backend/.env; start nothing.
    load_env
    echo 'backend/.env is ready.'
    ;;
  demo)
    # The side-by-side auth demo (its own Electron window on the left, a browser on the right).
    # Start the stack first, without the run.sh desktop app: NO_DESKTOP=1 ./run.sh
    cd frontend
    exec pnpm demo:auth
    ;;
  *) echo 'Usage: ./run.sh [up [--no-desktop]|down|status|demo|env]' >&2; exit 2 ;;
esac
