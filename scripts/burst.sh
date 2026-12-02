#!/usr/bin/env bash
# Send COUNT (default 1000) messages as USER (default bob) into conversation CONV (default 1), through the real client
# path (chat cli: SEND_BATCH, ACKs, the same ids and pts as a person typing), so the app on the other side receives a flood.
#   ./scripts/burst.sh [user] [conv] [count]
# Needs the stack from ./run.sh (backend up, backend/bin/chat built, Postgres container backend-postgres-1). The device
# token is minted from CHAT_AUTH_SECRET in backend/.env and never printed. The CLI is kept alive until the server has
# stored every message (it exits on EOF, and `burst` only queues), or until TIMEOUT seconds (default 180) pass.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
USER_ID=${1:-bob}
CONV=${2:-1}
COUNT=${3:-1000}
TIMEOUT=${TIMEOUT:-180}
CHAT="$ROOT/backend/bin/chat"
[[ $CONV =~ ^[0-9]+$ && $COUNT =~ ^[0-9]+$ && $COUNT -ge 1 && $COUNT -le 100000 ]] || { echo 'usage: burst.sh [user] [conv] [count 1-100000]' >&2; exit 2; }
[[ -x $CHAT ]] || { echo 'backend/bin/chat is missing. Run ./run.sh first.' >&2; exit 1; }
if [[ -f $ROOT/backend/.env ]]; then set -a; source "$ROOT/backend/.env"; set +a; fi

PG=(docker exec backend-postgres-1 psql -U chat -d chat -Atc)
stored() { "${PG[@]}" "select count(*) from messages where conv_id = $CONV"; }
TOKEN=$("$CHAT" token -user "$USER_ID" -device "burst-$$" -ttl 30m)
BEFORE=$(stored)
TARGET=$((BEFORE + COUNT))
echo "sending $COUNT messages as $USER_ID into conv $CONV (stored now: $BEFORE, target: $TARGET)"

start=$SECONDS
{
  echo "burst $CONV $COUNT"
  while (( SECONDS - start < TIMEOUT )); do
    sleep 1
    now=$(stored)
    printf '\r%s / %s stored  ' "$((now - BEFORE))" "$COUNT" >&2
    (( now >= TARGET )) && break
  done
  echo >&2
  echo quit
} | "$CHAT" cli -user "$USER_ID" -device "burst-$$" -token "$TOKEN" >/dev/null 2>&1 || true

now=$(stored)
echo "done in $((SECONDS - start)) s: $((now - BEFORE)) of $COUNT stored in conv $CONV"
(( now - BEFORE >= COUNT )) || { echo "only part of the burst was stored; raise TIMEOUT or check backend/.run/cs-*.log" >&2; exit 1; }
