#!/usr/bin/env bash
# The side-by-side auth demo: the Electron app on the left half of the screen, the browser on the
# right, both against the stack `./run.sh` started. Run `./run.sh` in another terminal first.
#   pnpm demo:auth                   about 3 s between steps
#   DEMO_PAUSE_MS=6000 pnpm demo:auth   slower, for an audience
#   DEMO_PAUSE_MS=0 DEMO_SLOWMO_MS=0 pnpm demo:auth   as fast as it can go (doubles as an e2e check)
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(cd "$APP/.." && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
cd "$APP"
if ! "$ROOT/run.sh" status >/dev/null 2>&1; then
  echo 'The stack is not ready. Start it in another terminal with ./run.sh, wait for "Frontend ... ready", then run this again.' >&2
  exit 1
fi
[[ -f $ROOT/backend/.env ]] || { echo 'backend/.env is missing: ./run.sh creates it.' >&2; exit 1; }
set -a
# shellcheck disable=SC1091
source "$ROOT/backend/.env"
set +a
[[ -f .run/web-chat/client/index.html ]] || pnpm web:build
[[ -f .vite/build/main.cjs ]] || pnpm exec electron-forge package
[[ -x $ROOT/backend/bin/chat ]] || { echo 'backend/bin/chat is missing: ./run.sh builds it.' >&2; exit 1; }
export DEMO_PASSWORD="$CHAT_DEMO_PASSWORD" DEMO_CHAT_BIN="$ROOT/backend/bin/chat"
exec pnpm exec playwright test --config playwright.demo.config.ts
