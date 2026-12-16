#!/usr/bin/env bash
# pnpm web:tunnel: a fresh Cloudflare quick tunnel (https://*.trycloudflare.com) in front of the web chat, and the web server
# restarted with DESKFLOW_PUBLIC_URL set to it, since the server answers 403 to any Host but loopback and that one origin.
# Any tunnel or server already on the port is stopped first. Both keep running in the background (logs in .run/web-tunnel/);
# `pnpm web:tunnel stop` stops them. WEB_TUNNEL_BUILD=1 runs `pnpm web:build` first (it is skipped when the build exists).
# The server runs from a copy of the build in .run/web-tunnel/, so another `vite build` (which empties .run/web-chat/client)
# cannot pull the page's scripts out from under it.
# `pnpm web:tunnel mac` also makes the macOS app (`pnpm build:mac`, out/make/) with the tunnel as its default server.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/.." && pwd)
cd "$app" || exit 1
mode=${1:-}
port=${DESKFLOW_WEB_PORT:-4173}
local_url=http://127.0.0.1:$port
logs=.run/web-tunnel
mkdir -p "$logs"

stop() {
  pkill -f "cloudflared tunnel .*--url $local_url" 2>/dev/null
  local pids
  pids=$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null)
  [[ -n $pids ]] && kill $pids 2>/dev/null
  for ((i = 0; i < 50; i++)); do
    lsof -nP -tiTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || return 0
    sleep 0.1
  done
  echo "web:tunnel: port $port is still in use" >&2
  return 1
}

if [[ $mode == stop ]]; then stop; echo "web:tunnel: stopped"; exit 0; fi

# The backend's addresses and secrets (never a literal here), then the core the web server's media and sync routes call.
env_file=${CHAT_ENV_FILE:-$app/../backend/.env}
[[ -f $env_file ]] || { echo "web:tunnel: $env_file is missing (backend/run.sh creates it)" >&2; exit 1; }
set -a; source "$env_file"; set +a
export CHAT_AUTH_URL=${CHAT_AUTH_URL:-http://127.0.0.1:8100} DESKFLOW_MEDIA_SERVER=${DESKFLOW_MEDIA_SERVER:-http://127.0.0.1:8001}
export CHAT_SERVER=${CHAT_SERVER:-127.0.0.1:7001,127.0.0.1:7002}

# The backend must answer before anything is shared: auth and core on /readyz, each chat server on its TCP port.
down=0
for svc in "auth $CHAT_AUTH_URL" "core $DESKFLOW_MEDIA_SERVER"; do
  set -- $svc
  curl --silent --fail --max-time 2 -o /dev/null "$2/readyz" || { echo "web:tunnel: $1 ($2) is not ready" >&2; down=1; }
done
IFS=, read -ra chat_servers <<< "$CHAT_SERVER"
for addr in "${chat_servers[@]}"; do
  nc -z -G 2 "${addr%:*}" "${addr##*:}" 2>/dev/null || { echo "web:tunnel: chat server $addr is not listening" >&2; down=1; }
done
(( down )) && { echo "web:tunnel: start the backend first (backend: scripts/demo.sh up)" >&2; exit 1; }

command -v cloudflared >/dev/null || { echo "web:tunnel: cloudflared is not installed (brew install cloudflared)" >&2; exit 1; }
if [[ ${WEB_TUNNEL_BUILD:-0} == 1 || ! -f .run/web-chat/server/main.mjs ]]; then pnpm web:build || exit 1; fi
stop || exit 1

nohup cloudflared tunnel --no-autoupdate --url "$local_url" > "$logs/cloudflared.log" 2>&1 &
public_url=
for ((i = 0; i < 300; i++)); do
  public_url=$(grep -aoE 'https://[a-z0-9-]+\.trycloudflare\.com' "$logs/cloudflared.log" | head -1)
  [[ -n $public_url ]] && break
  sleep 0.1
done
[[ -n $public_url ]] || { echo "web:tunnel: cloudflared gave no URL (see $logs/cloudflared.log)" >&2; exit 1; }

rm -rf "$logs/client" "$logs/server"
cp -R .run/web-chat/client "$logs/client" && cp -R .run/web-chat/server "$logs/server" || exit 1
DESKFLOW_PUBLIC_URL=$public_url DESKFLOW_WEB_ASSETS=$logs/client nohup node --env-file-if-exists=.env "$logs/server/main.mjs" > "$logs/server.log" 2>&1 &
for ((i = 0; i < 100; i++)); do
  curl --silent --fail --max-time 1 -o /dev/null "$local_url" && break
  sleep 0.1
done
curl --silent --fail --max-time 1 -o /dev/null "$local_url" || { echo "web:tunnel: the web server did not start (see $logs/server.log)" >&2; exit 1; }

# A new trycloudflare hostname takes a few seconds to resolve; ask Cloudflare's resolver so a stale local cache does not matter.
host=${public_url#https://}
status=000
for ((i = 0; i < 30; i++)); do
  ip=$(dig +short @1.1.1.1 "$host" 2>/dev/null | head -1)
  [[ -n $ip ]] && status=$(curl --silent -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$host:443:$ip" "$public_url")
  [[ $status == 200 ]] && break
  sleep 1
done
[[ $status == 200 ]] || echo "web:tunnel: $public_url does not answer yet (last status $status); it may need a few more seconds" >&2
# The whole way through: the tunnel, the web server's /svc proxy, then auth and core.
if [[ -n ${ip:-} ]]; then
  for svc in auth core; do
    code=$(curl --silent -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$host:443:$ip" "$public_url/svc/$svc/readyz")
    [[ $code == 200 ]] || { echo "web:tunnel: $svc does not answer through the tunnel ($code; see $logs/server.log)" >&2; exit 1; }
  done
fi
echo "$public_url"

if [[ $mode == mac ]]; then
  # A Server field saved in the app still wins over this default; this build only knows this tunnel, which ends with it.
  DESKFLOW_DEFAULT_SERVER=$public_url pnpm build:mac || { echo "web:tunnel: the macOS build failed" >&2; exit 1; }
  find out/make \( -name '*.dmg' -o -name '*.zip' \) -newer "$logs/cloudflared.log"
fi
