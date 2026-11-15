#!/usr/bin/env bash
# Reaction Framing e2e against the real server (RF-1): a core and a CS on Postgres and Redis, driven by the
# shipped client code (protocol client, frame link, frame engine) from Node. Covers concurrency, time/order,
# speed and reliability; writes .run/reaction-e2e/report.json.
#
# Needs the backend's Postgres and Redis (`cd backend && docker compose up -d --wait`) and CHAT_PG / CHAT_REDIS
# in the environment (backend/.env). Uses its own database (chat_reaction_e2e) and Redis DB 5; nothing else is
# reset. Auth is off: the devices dial the CS directly, as `chat cli` does.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
BACKEND=${CHAT_CLONE_DIR:-$(cd "$APP/../backend" && pwd)}
: "${CHAT_PG:?set CHAT_PG (see backend/.env)}"
: "${CHAT_REDIS:?set CHAT_REDIS (see backend/.env)}"
RUN="$APP/.run/reaction-e2e"
mkdir -p "$RUN"
core_port=${REACTION_CORE_PORT:-18301} cs_port=${REACTION_CS_PORT:-17301} admin_port=${REACTION_ADMIN_PORT:-19301}
DB=${REACTION_E2E_DB:-chat_reaction_e2e}

unset CHAT_AUTH_SECRET
# The same server and credentials as CHAT_PG, another database.
CHAT_PG=$(node -e 'const u = new URL(process.argv[1]); u.pathname = "/" + process.argv[2]; console.log(u.toString())' "$CHAT_PG" "$DB")
export CHAT_PG CHAT_REDIS CHAT_REDIS_DB=${REACTION_REDIS_DB:-5}

cd "$BACKEND"
go build -o "$RUN/chat" ./cmd/chat
if ! docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -tAc "SELECT 1 FROM pg_database WHERE datname='"'$DB'"'"' | grep -q 1; then
  docker compose exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" '"$DB"
fi
"$RUN/chat" migrate > "$RUN/migrate.log" 2>&1
# A clean slate for this database only: messages, events, frames, outbox; members and reacts are seeded by migrate.
docker compose exec -T postgres sh -c 'psql -q -U "$POSTGRES_USER" -d '"$DB"' -c "TRUNCATE observation_events, conv_event_counter, message_frames, message_reactions, messages, outbox"' >/dev/null
docker compose exec -T redis redis-cli -n "$CHAT_REDIS_DB" FLUSHDB >/dev/null

core_pid= cs_pid=
cleanup() {
  for pid in $cs_pid $core_pid; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM
"$RUN/chat" core --node rf-core --listen 127.0.0.1:$core_port --media-dir "$RUN/media" > "$RUN/core.log" 2>&1 & core_pid=$!
"$RUN/chat" cs --node rf-cs --listen 127.0.0.1:$cs_port --admin 127.0.0.1:$admin_port --core http://127.0.0.1:$core_port > "$RUN/cs.log" 2>&1 & cs_pid=$!
for ((i = 0; i < 120; i++)); do
  if curl -sf http://127.0.0.1:$core_port/readyz >/dev/null && curl -sf http://127.0.0.1:$admin_port/readyz >/dev/null; then break; fi
  sleep 0.25
done
curl -sf http://127.0.0.1:$admin_port/readyz >/dev/null || { echo "server not ready; see $RUN/*.log" >&2; exit 1; }

cd "$APP"
REACTION_CS="127.0.0.1:$cs_port" REACTION_REPORT="$RUN/report.json" \
  npx vitest run --config vitest.reaction-e2e.config.ts "$@"
