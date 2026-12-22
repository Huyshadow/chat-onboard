#!/usr/bin/env bash
# Local demo runner. Starts Postgres + Redis, migrates, and runs 2 CS + 2 core nodes in the
# background with logs in ./.run/. Subcommands crash and restart single nodes so you can watch
# the failure modes from the artifact.
#
#   scripts/demo.sh up                 build, start infra, start cs-1 cs-2 core-1 core-2
#                                      (plus `auth` on :8100 when CHAT_AUTH_SECRET is set)
#   scripts/demo.sh kill <node>        kill -9 a node (crash: no cleanup, leases expire by TTL)
#   scripts/demo.sh stop <node>        SIGTERM a node (graceful: leases released immediately)
#   scripts/demo.sh start <node>       start one node again; `start core-3` runs a third core (the CSs do not call it)
#   scripts/demo.sh freeze <node>      SIGSTOP (a "GC pause"); thaw with `thaw <node>` (drill 5)
#   scripts/demo.sh chaos <core>       restart a core with --chaos-skip-fanout
#   scripts/demo.sh status             which nodes run + who owns which partition
#   scripts/demo.sh logs <node>        tail a node's log
#   scripts/demo.sh down               stop everything (keeps Postgres/Redis data)
#   scripts/demo.sh observe up|down    local Grafana + Prometheus + Loki + Alloy (deploy/observe); test/dev only
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=.run
BIN=bin/chat
# backend/.env (git-ignored) holds CHAT_PG and the other settings; ../run.sh creates it. Values already in the environment win.
if [[ -f .env ]]; then
  # Split at the first '=' by hand: `IFS='=' read` drops a trailing '=', the padding of a base64 CHAT_AUTH_SECRET.
  while IFS= read -r line; do
    key=${line%%=*} value=${line#*=}
    [[ $line == *=* && $key =~ ^[A-Z_][A-Z0-9_]*$ && -z ${!key+x} ]] && export "$key=$value"
  done <.env
fi
mkdir -p "$RUN"

# load_reacts fills the react catalogue: the Telegram stand-in files become a manifest (all 32 reacts, parts and
# sha256) under $RUN/react-manifest, then `chat reacts load` writes their bytes to the media store the cores share
# (CHAT_MEDIA, else $RUN/media) and the parts to the reacts rows. Without the source folder the placeholder rows stay.
load_reacts() {
  local manifest="$RUN/react-manifest/manifest.json"
  node ../frontend/scripts/import-reaction-assets.mjs --manifest "$manifest" \
    || echo "react manifest not built (source folder missing?); the catalogue keeps its placeholder rows" >&2
  if [[ -f $manifest ]]; then "$BIN" reacts load "$manifest"; fi
}

# start_node launches one role in the background and records its pid.
start_node() {
  local node=$1 extra=${2:-}
  case $node in
    cs-1)   args=(cs --node cs-1 --listen 127.0.0.1:7001 --admin 127.0.0.1:9101 --core http://127.0.0.1:8001,http://127.0.0.1:8002) ;;
    cs-2)   args=(cs --node cs-2 --listen 127.0.0.1:7002 --admin 127.0.0.1:9102 --core http://127.0.0.1:8002,http://127.0.0.1:8001) ;;
    core-1) args=(core --node core-1 --listen 127.0.0.1:8001) ;;
    core-2) args=(core --node core-2 --listen 127.0.0.1:8002) ;;
    core-3) args=(core --node core-3 --listen 127.0.0.1:8003) ;;
    # The login service (needs CHAT_AUTH_SECRET). It has no --node flag, so only its pid file finds it.
    auth)   args=(auth --listen 127.0.0.1:8100) ;;
    *) echo "unknown node $node (cs-1 cs-2 core-1 core-2 core-3 auth)"; exit 1 ;;
  esac
  if [[ -n $extra ]]; then args+=("$extra"); fi
  "$BIN" "${args[@]}" >>"$RUN/$node.log" 2>&1 &
  local pid=$!
  # A node the startup guards refuse (duplicate --node name) exits at once.
  # Recording its pid anyway left a stale pid file, and every later kill/stop of that node said
  # "not running" while the real one kept serving: a chaos run then broke nothing and passed.
  sleep 0.5
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$RUN/$node.pid"
    echo "$node exited at once; last log lines:" >&2
    tail -3 "$RUN/$node.log" >&2
    return 1
  fi
  echo "$pid" >"$RUN/$node.pid"
  echo "started $node (pid $pid), log $RUN/$node.log"
}

# node_pid prints the pid of the running node: the pid file if it names a live process, else the
# process whose command line has "--node <node>" (a node started by hand or before a pid file went
# stale). Prints nothing if the node isn't running.
node_pid() {
  local node=$1 pid=""
  if [[ -f "$RUN/$node.pid" ]]; then pid=$(cat "$RUN/$node.pid"); fi
  if [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; return; fi
  # `|| true`: with pipefail, pgrep finding nothing would end the whole script under set -e.
  pgrep -f "$BIN [a-z]+ --node $node( |\$)" | head -1 || true
}

# pause_node sends SIGSTOP or SIGCONT to a running node. Unlike signal_node it keeps the pid
# file, because a frozen node is still running and must be thawed later.
pause_node() {
  local sig=$1 node=$2 verb=$3 pid
  pid=$(node_pid "$node")
  if [[ -z $pid ]]; then
    echo "$node not running"
    return 1
  fi
  kill "-$sig" "$pid" && echo "$verb $node (SIG$sig)"
}

# signal_node sends a signal to a node by name, then waits (up to 15s) for the process to exit,
# so `stop` followed by `start` of the same name never trips the duplicate-name guard while the
# old process is still draining (ZL-M7: SIGTERM now fails /readyz for --drain-delay first).
signal_node() {
  local sig=$1 node=$2 pid
  pid=$(node_pid "$node")
  rm -f "$RUN/$node.pid"
  if [[ -z $pid ]] || ! kill "-$sig" "$pid" 2>/dev/null; then
    echo "$node not running"
    return 1
  fi
  echo "sent SIG$sig to $node"
  for _ in $(seq 1 150); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
}

case "${1:-}" in
  up)
    go build -o "$BIN" ./cmd/chat
    docker compose up -d --wait
    "$BIN" migrate
    load_reacts
    for n in core-1 core-2; do start_node $n; done
    sleep 1
    for n in cs-1 cs-2; do start_node $n; done
    # With CHAT_AUTH_SECRET set every node above already verifies tokens; add the login service.
    if [[ -n ${CHAT_AUTH_SECRET:-} ]]; then start_node auth; fi
    cat <<MSG

Ready. Open three terminals:
  bin/chat cli --user alice --device phone --cs 127.0.0.1:7001
  bin/chat cli --user bob   --device pc    --cs 127.0.0.1:7002,127.0.0.1:7001
  bin/chat cli --user alice --device laptop --cs 127.0.0.1:7002
Then: send 1 hello bob     (conv 1 = alice,bob · conv 2 = alice,bob,carol)
MSG
    ;;
  kill)  signal_node KILL "${2:?usage: scripts/demo.sh kill <node>}" ;;
  stop)  signal_node TERM "${2:?usage: scripts/demo.sh stop <node>}" ;;
  start) start_node "${2:?usage: scripts/demo.sh start <node>}" ;;
  chaos) signal_node TERM "${2:?usage: scripts/demo.sh chaos <core>}" || true; sleep 1; start_node "$2" --chaos-skip-fanout ;;
  freeze) pause_node STOP "${2:?usage: scripts/demo.sh freeze <node>}" froze ;;
  thaw)   pause_node CONT "${2:?usage: scripts/demo.sh thaw <node>}" thawed ;;
  logs)  tail -f "$RUN/${2:?usage: scripts/demo.sh logs <node>}.log" ;;
  status)
    for n in cs-1 cs-2 core-1 core-2 core-3; do
      if [[ -n $(node_pid "$n") ]]; then
        case $n in cs-1) port=9101 ;; cs-2) port=9102 ;; core-1) port=8001 ;; core-2) port=8002 ;; core-3) port=8003 ;; *) port= ;; esac
        ready=""
        if [[ -n $port ]]; then ready=" readyz: $(curl -s -m 2 "http://127.0.0.1:$port/readyz" || echo unreachable)"; fi
        echo "$n up$ready"
      else echo "$n down"; fi
    done
    echo "partition owners (node|addr|epoch):"
    owners=""
    for p in $(seq 0 15); do
      o=$(docker compose exec -T redis redis-cli GET seq:owner:$p)
      owners+="${o%%|*}"$'\n'
      printf "  %2d  %s\n" "$p" "$o"
    done
    echo "partitions per core (fair share, ZL-M6):"
    printf "%s" "$owners" | grep -v '^$' | sort | uniq -c | sed 's/^/  /'
    ;;
  down)
    for n in auth cs-1 cs-2 core-1 core-2 core-3; do signal_node TERM $n || true; done
    docker compose stop
    ;;
  observe)
    # Its own compose project (chat-observe), so `down` above and the chaos suites never touch it.
    OBS=deploy/observe/compose.yaml
    case "${2:-}" in
      up)
        # Alloy mounts these log folders; create them so Docker does not create them as root.
        mkdir -p "$RUN" ../frontend/.run/live ../frontend/.run/observe/runs
        docker compose -f "$OBS" up -d --wait
        echo "Grafana http://127.0.0.1:3000 (dashboard Reactions) · Prometheus http://127.0.0.1:9090 · Loki http://127.0.0.1:3100"
        ;;
      down) docker compose -f "$OBS" down ;;
      *) echo "usage: scripts/demo.sh observe up|down"; exit 1 ;;
    esac
    ;;
  *) sed -n '2,16p' "$0" ;;
esac
