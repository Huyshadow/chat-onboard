#!/usr/bin/env bash
# Start from any directory; Ctrl-C stops the browser server, backend stays up.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
cd "$ROOT"
need() { command -v "$1" >/dev/null || { echo "Missing $1. See README.md prerequisites." >&2; exit 1; }; }
ready() { curl -fsS --max-time 2 "http://127.0.0.1:$1/readyz" >/dev/null 2>&1; }
case "${1:-up}" in
  up)
    for tool in node pnpm go docker curl nc; do need "$tool"; done
    docker info >/dev/null 2>&1 || { echo 'Start Docker Desktop first.' >&2; exit 1; }
    docker compose version >/dev/null
    if ready 8001 && ready 8002 && ready 9101 && ready 9102; then
      echo 'Backend already ready; reusing it.'
    else
      for port in 7001 7002 8001 8002 9101 9102; do
        if nc -z 127.0.0.1 "$port" 2>/dev/null; then
          echo "Port $port is in use by a partial or existing backend. Run ./run.sh down before retrying." >&2
          exit 1
        fi
      done
      bash backend/scripts/demo.sh up
    fi
    backend_ready=false
    for ((attempt=0; attempt<60; attempt++)); do
      if ready 8001 && ready 8002 && ready 9101 && ready 9102; then backend_ready=true; break; fi
      sleep 1
    done
    [[ $backend_ready == true ]] || { echo 'Backend readiness timed out; inspect backend/.run/*.log.' >&2; exit 1; }
    # Membership is seeded by migrate; INBOX also needs an entry to show an empty chat.
    # NX preserves the ordering of an existing conversation without inserting a message.
    for demo_user in alice bob; do
      (cd backend && docker compose exec -T redis redis-cli ZADD "inbox:{$demo_user}" NX 0 1 >/dev/null)
    done
    cd frontend
    if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
    echo 'Frontend: http://127.0.0.1:4173 · chat server: localhost:7001'
    exec pnpm web
    ;;
  down)
    need docker
    bash backend/scripts/demo.sh down
    echo 'Backend stopped; database containers retained. Stop the frontend with Ctrl-C in its terminal.'
    ;;
  status)
    failed=0
    for port in 8001 8002 9101 9102; do
      if ready "$port"; then echo "Backend :$port ready"; else echo "Backend :$port unavailable"; failed=1; fi
    done
    if curl -fsS --max-time 2 http://127.0.0.1:4173/api/config >/dev/null; then
      echo 'Frontend http://127.0.0.1:4173 ready'
    else echo 'Frontend unavailable'; failed=1; fi
    exit "$failed"
    ;;
  *) echo 'Usage: ./run.sh [up|down|status]' >&2; exit 2 ;;
esac
