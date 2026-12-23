#!/usr/bin/env bash
# pnpm web:tunnel: a fresh Cloudflare quick tunnel (https://*.trycloudflare.com) in front of the web chat, and the web server
# restarted with DESKFLOW_PUBLIC_URL set to it, since the server answers 403 to any Host but loopback and that one origin.
# Any tunnel or server already on the port is stopped first. Both keep running in the background (logs in .run/web-tunnel/);
# `pnpm web:tunnel stop` stops them. Every start frees the ports first (web $port, Electron's dev server 5173, cloudflared's
# metrics 20241, a desktop app left running), then runs `pnpm web:build`; WEB_TUNNEL_BUILD=0 skips the build when one exists.
# The server runs from a copy of the build in .run/web-tunnel/, so another `vite build` (which empties .run/web-chat/client)
# cannot pull the page's scripts out from under it.
# The Electron app starts too, on the tunnel (CHAT_REMOTE_URL), so it goes the way a remote viewer does; its output is in
# .run/web-tunnel/desktop.log. NO_DESKTOP=1 skips it; a desktop app left from an earlier run is stopped first (single-instance lock).
# `pnpm web:tunnel mac` also makes the macOS app (`pnpm build:mac`, out/make/) with the tunnel as its default server.
# Observing (test harness), as in run.sh: on when the collector (pnpm observe) already answers, or with OBSERVE=1, which starts it;
# OBSERVE=0 keeps it off. Observing also opens the live page and Grafana (OBSERVE_OPEN=0: neither). The printed link then carries ?observe=1, the run id, and observe_url=<tunnel>/svc/observe: the page posts
# its events to the web server, which passes them to the collector (the viewer's own 127.0.0.1 has no collector).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/.." && pwd)
cd "$app" || exit 1
mode=${1:-}
port=${DESKFLOW_WEB_PORT:-4173}
local_url=http://127.0.0.1:$port
logs=.run/web-tunnel
mkdir -p "$logs"

electron_bin=$app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron
stop_desktop() {
  local stale
  stale=$(pgrep -f "$electron_bin")
  [[ -z $stale ]] && return 0
  kill $stale 2>/dev/null
  for ((i = 0; i < 50; i++)); do
    pgrep -f "$electron_bin" >/dev/null || return 0
    sleep 0.1
  done
  kill -9 $stale 2>/dev/null
}

ports=("$port" 5173 20241)
stop() {
  pkill -f "cloudflared tunnel .*--url $local_url" 2>/dev/null
  stop_desktop
  local p pids
  for p in "${ports[@]}"; do
    pids=$(lsof -nP -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null)
    [[ -n $pids ]] && kill $pids 2>/dev/null
  done
  for ((i = 0; i < 50; i++)); do
    pids=
    for p in "${ports[@]}"; do pids+=$(lsof -nP -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null); done
    [[ -z $pids ]] && return 0
    sleep 0.1
  done
  for p in "${ports[@]}"; do lsof -nP -tiTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && echo "web:tunnel: port $p is still in use" >&2; done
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
stop || exit 1
if [[ ${WEB_TUNNEL_BUILD:-1} == 1 || ! -f .run/web-chat/server/main.mjs ]]; then pnpm web:build || exit 1; fi

nohup cloudflared tunnel --no-autoupdate --url "$local_url" > "$logs/cloudflared.log" 2>&1 &
public_url=
for ((i = 0; i < 300; i++)); do
  public_url=$(grep -aoE 'https://[a-z0-9-]+\.trycloudflare\.com' "$logs/cloudflared.log" | head -1)
  [[ -n $public_url ]] && break
  sleep 0.1
done
[[ -n $public_url ]] || { echo "web:tunnel: cloudflared gave no URL (see $logs/cloudflared.log)" >&2; exit 1; }

observe_url=${CHAT_OBSERVE_URL:-http://127.0.0.1:${CHAT_OBSERVE_PORT:-7090}}
if [[ ${OBSERVE:-} == 1 ]] && ! curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1; then
  mkdir -p .run/observe
  nohup node scripts/observe/collector.mjs > .run/observe/collector.log 2>&1 &
  for ((i = 0; i < 50; i++)); do
    curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1 && break
    sleep 0.1
  done
fi
page_query=
if [[ ${OBSERVE:-} != 0 ]] && curl -fsS --max-time 1 "$observe_url/metrics" >/dev/null 2>&1; then
  export CHAT_OBSERVE=1 CHAT_OBSERVE_URL=$observe_url OKR_RUN_ID=${OKR_RUN_ID:-web-tunnel-$(date +%Y%m%d-%H%M%S)}
  page_query="?observe=1&run_id=$OKR_RUN_ID&observe_url=$public_url/svc/observe"
  echo "web:tunnel: observing: events go to $observe_url under run $OKR_RUN_ID (pnpm logs --run $OKR_RUN_ID; live page $observe_url/)" >&2
  # The live page and Grafana (dashboard Reactions), each in a browser tab, as in run.sh. OBSERVE_OPEN=0 opens nothing; a Grafana
  # stack that fails to start (no Docker) does not stop the tunnel.
  if [[ ${OBSERVE_OPEN:-1} == 1 ]] && command -v open >/dev/null; then
    open "$observe_url/"
    if curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 || bash "$app/../backend/scripts/demo.sh" observe up >&2; then
      open 'http://127.0.0.1:3000/?from=now-15m&to=now&refresh=5s'
    else
      echo 'web:tunnel: the Grafana stack did not start (see above); the tunnel goes on without it.' >&2
    fi
  fi
fi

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
  if [[ -n $page_query ]]; then
    code=$(curl --silent -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$host:443:$ip" -X POST --data-binary '' "$public_url/svc/observe/events")
    [[ $code == 204 ]] || echo "web:tunnel: the collector does not take events through the tunnel ($code; see $logs/server.log)" >&2
  fi
fi
echo "$public_url$page_query"

if [[ $mode != mac && ${NO_DESKTOP:-} != 1 ]]; then
  # </dev/null: electron-forge reads the terminal, and a background process that does is stopped (SIGTTIN).
  CHAT_REMOTE_URL=$public_url nohup pnpm start </dev/null > "$logs/desktop.log" 2>&1 &
  echo "web:tunnel: the Electron app is starting on the tunnel (log $logs/desktop.log; NO_DESKTOP=1 skips it)" >&2
fi

if [[ $mode == mac ]]; then
  # A Server field saved in the app still wins over this default; this build only knows this tunnel, which ends with it.
  DESKFLOW_DEFAULT_SERVER=$public_url pnpm build:mac || { echo "web:tunnel: the macOS build failed" >&2; exit 1; }
  find out/make \( -name '*.dmg' -o -name '*.zip' \) -newer "$logs/cloudflared.log"
fi
