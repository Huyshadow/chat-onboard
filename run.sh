#!/usr/bin/env bash
# Start from any directory.
#   ./run.sh [up]   secure backend (login service on :8100, tokens enforced) + seeded accounts + Electron app
#   ./run.sh web    trusting backend (no login) + browser UI; the browser has no login yet
#   ./run.sh down | status
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
cd "$ROOT"
RUN="$ROOT/backend/.run"
need() { command -v "$1" >/dev/null || { echo "Missing $1. See README.md prerequisites." >&2; exit 1; }; }
ready() { curl -fsS --max-time 2 "http://127.0.0.1:$1/readyz" >/dev/null 2>&1; }
backend_ready() { ready 8001 && ready 8002 && ready 9101 && ready 9102; }

# secret NAME: a random value kept in the gitignored backend/.run/, created once (mode 600).
secret() {
  mkdir -p "$RUN"
  [[ -s "$RUN/$1" ]] || (umask 077; openssl rand -hex 24 >"$RUN/$1")
  cat "$RUN/$1"
}

# start_backend secure|trusting: reuse a ready backend only if it runs in the wanted mode.
start_backend() {
  local mode=$1 has_auth=false
  ready 8100 && has_auth=true
  if backend_ready; then
    if [[ $mode == secure && $has_auth == false ]] || [[ $mode == trusting && $has_auth == true ]]; then
      echo "A backend is already running in the other mode. Run ./run.sh down first." >&2
      exit 1
    fi
    echo 'Backend already ready; reusing it.'
  else
    for port in 7001 7002 8001 8002 8100 9101 9102; do
      if nc -z 127.0.0.1 "$port" 2>/dev/null; then
        echo "Port $port is in use by a partial or existing backend. Run ./run.sh down before retrying." >&2
        exit 1
      fi
    done
    if [[ $mode == secure ]]; then
      CHAT_AUTH_SECRET=$(secret auth-secret) bash backend/scripts/demo.sh up
    else
      bash backend/scripts/demo.sh up
    fi
  fi
  local want=(8001 8002 9101 9102) ok=false
  [[ $mode == secure ]] && want+=(8100)
  for ((attempt=0; attempt<60; attempt++)); do
    ok=true
    for p in "${want[@]}"; do ready "$p" || ok=false; done
    [[ $ok == true ]] && break
    sleep 1
  done
  [[ $ok == true ]] || { echo 'Backend readiness timed out; inspect backend/.run/*.log.' >&2; exit 1; }
  # Membership is seeded by migrate; INBOX also needs an entry to show an empty chat.
  # NX preserves the ordering of an existing conversation without inserting a message.
  for demo_user in alice bob; do
    (cd backend && docker compose exec -T redis redis-cli ZADD "inbox:{$demo_user}" NX 0 1 >/dev/null)
  done
}

# seed_accounts: give alice, bob and carol a login. The password is $CHAT_DEMO_PASSWORD, else a
# random one kept in backend/.run/demo-password; it goes to `chat user add` on stdin only.
seed_accounts() {
  local pw=${CHAT_DEMO_PASSWORD:-$(secret demo-password)} u out
  for u in alice bob carol; do
    # A second run finds the account already there; any other failure is real.
    if ! out=$(printf '%s\n' "$pw" | (cd backend && bin/chat user add "$u" --password-stdin) 2>&1) && [[ $out != *'already exists'* ]]; then
      echo "Could not create account $u: $out" >&2
      exit 1
    fi
  done
  if [[ -n ${CHAT_DEMO_PASSWORD:-} ]]; then
    echo 'Accounts alice, bob, carol: password is $CHAT_DEMO_PASSWORD.'
  else
    echo 'Accounts alice, bob, carol: password is in backend/.run/demo-password.'
  fi
}

case "${1:-up}" in
  up|web)
    for tool in node pnpm go docker curl nc openssl; do need "$tool"; done
    docker info >/dev/null 2>&1 || { echo 'Start Docker Desktop first.' >&2; exit 1; }
    docker compose version >/dev/null
    mode=secure; [[ ${1:-up} == web ]] && mode=trusting
    start_backend "$mode"
    cd frontend
    if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
    if [[ $mode == secure && ! -d node_modules/electron/dist ]]; then
      echo 'Downloading the Electron binary (pnpm skips its install script).'
      node node_modules/electron/install.js
    fi
    if [[ $mode == secure ]]; then
      (cd "$ROOT"; seed_accounts)
      echo 'Desktop app: chat servers localhost:7001,7002 · login service http://127.0.0.1:8100'
      exec env CHAT_SERVER=127.0.0.1:7001,127.0.0.1:7002 CHAT_AUTH_URL=http://127.0.0.1:8100 pnpm start
    fi
    echo 'Frontend: http://127.0.0.1:4173 · chat server: localhost:7001 (no login)'
    # The browser relay needs its one chat server; a frontend/.env, if present, overrides this.
    exec env DESKFLOW_CHAT_SERVER="${DESKFLOW_CHAT_SERVER:-localhost:7001}" pnpm web
    ;;
  down)
    need docker
    bash backend/scripts/demo.sh down
    echo 'Backend stopped; database containers retained. Stop the app with Ctrl-C in its terminal.'
    ;;
  status)
    failed=0
    for port in 8001 8002 9101 9102; do
      if ready "$port"; then echo "Backend :$port ready"; else echo "Backend :$port unavailable"; failed=1; fi
    done
    if ready 8100; then echo 'Login service :8100 ready (secure mode)'; else echo 'Login service :8100 not running (trusting mode, or backend down)'; fi
    if curl -fsS --max-time 2 http://127.0.0.1:4173/api/config >/dev/null; then
      echo 'Web frontend http://127.0.0.1:4173 ready'
    else echo 'Web frontend not running'; fi
    exit "$failed"
    ;;
  *) echo 'Usage: ./run.sh [up|web|down|status]' >&2; exit 2 ;;
esac
