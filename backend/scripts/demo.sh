#!/usr/bin/env bash
# Local demo runner. Starts Postgres + Redis (plus 3 Kafka brokers and kafka-ui with
# --bus=kafka), migrates, and runs 2 CS + 2 core nodes (plus the `zalo stats` counter in Kafka
# mode) in the background with logs in ./.run/. Subcommands crash and restart single nodes or
# brokers so you can watch the failure modes from the artifact and the ZL-M5 drills.
#
#   scripts/demo.sh up [--bus=kafka]   build, start infra, start cs-1 cs-2 core-1 core-2 (+ stats in kafka mode)
#   scripts/demo.sh kill <node>        kill -9 a node (crash: no cleanup, leases expire by TTL)
#   scripts/demo.sh stop <node>        SIGTERM a node (graceful: leases released immediately)
#   scripts/demo.sh start <node>       start one node again (same bus mode as `up`); `start core-3` adds a third core
#   scripts/demo.sh freeze <node>      SIGSTOP (a "GC pause"); thaw with `thaw <node>` (drill 5)
#   scripts/demo.sh chaos <core>       restart a core with --chaos-skip-fanout (direct mode)
#   scripts/demo.sh chaos-publish <core>  restart a core with --chaos-crash-after-publish (kafka mode, drill 4)
#   scripts/demo.sh broker kill|start kafka-N   crash or restart one Kafka broker (drills 1-3)
#   scripts/demo.sh status             which nodes run + who owns which partition (+ kafka status)
#   scripts/demo.sh logs <node>        tail a node's log
#   scripts/demo.sh down               stop everything (keeps Postgres/Redis data)
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=.run
BIN=bin/zalo
mkdir -p "$RUN"

# start_node launches one role in the background and records its pid.
start_node() {
  local node=$1 extra=${2:-}
  case $node in
    cs-1)   args=(cs --node cs-1 --listen 127.0.0.1:7001 --admin 127.0.0.1:9101 --core http://127.0.0.1:8001,http://127.0.0.1:8002,http://127.0.0.1:8003) ;;
    cs-2)   args=(cs --node cs-2 --listen 127.0.0.1:7002 --admin 127.0.0.1:9102 --core http://127.0.0.1:8002,http://127.0.0.1:8001,http://127.0.0.1:8003) ;;
    core-1) args=(core --node core-1 --listen 127.0.0.1:8001) ;;
    core-2) args=(core --node core-2 --listen 127.0.0.1:8002) ;;
    core-3) args=(core --node core-3 --listen 127.0.0.1:8003) ;;
    stats)  args=(stats) ;;
    *) echo "unknown node $node (cs-1 cs-2 core-1 core-2 core-3 stats)"; exit 1 ;;
  esac
  if [[ $node == core-* && $(cat "$RUN/bus" 2>/dev/null) == kafka ]]; then args+=(--bus kafka); fi
  if [[ -n $extra ]]; then args+=("$extra"); fi
  "$BIN" "${args[@]}" >>"$RUN/$node.log" 2>&1 &
  local pid=$!
  # A node the startup guards refuse (duplicate --node name, mixed bus modes) exits at once.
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
  if [[ $node == stats ]]; then pgrep -f "$BIN stats" | head -1 || true; return; fi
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
    mode=direct
    if [[ ${2:-} == --bus=kafka ]]; then mode=kafka; fi
    echo "$mode" >"$RUN/bus"
    go build -o "$BIN" ./cmd/zalo
    if [[ $mode == kafka ]]; then docker compose --profile kafka up -d --wait; else docker compose up -d --wait; fi
    "$BIN" migrate
    if [[ $mode == kafka ]]; then "$BIN" kafka init; fi
    for n in core-1 core-2; do start_node $n; done
    if [[ $mode == kafka ]]; then start_node stats; fi
    sleep 1
    for n in cs-1 cs-2; do start_node $n; done
    cat <<MSG

Ready ($mode mode). Open three terminals:
  bin/zalo cli --user alice --device phone --cs 127.0.0.1:7001
  bin/zalo cli --user bob   --device pc    --cs 127.0.0.1:7002,127.0.0.1:7001
  bin/zalo cli --user alice --device laptop --cs 127.0.0.1:7002
Then: send 1 hello bob     (conv 1 = alice,bob · conv 2 = alice,bob,carol)
MSG
    if [[ $mode == kafka ]]; then echo "kafka-ui: http://localhost:58080 · counter log: scripts/demo.sh logs stats"; fi
    ;;
  kill)  signal_node KILL "${2:?usage: scripts/demo.sh kill <node>}" ;;
  stop)  signal_node TERM "${2:?usage: scripts/demo.sh stop <node>}" ;;
  start) start_node "${2:?usage: scripts/demo.sh start <node>}" ;;
  chaos) signal_node TERM "${2:?usage: scripts/demo.sh chaos <core>}" || true; sleep 1; start_node "$2" --chaos-skip-fanout ;;
  freeze) pause_node STOP "${2:?usage: scripts/demo.sh freeze <node>}" froze ;;
  thaw)   pause_node CONT "${2:?usage: scripts/demo.sh thaw <node>}" thawed ;;
  chaos-publish) signal_node TERM "${2:?usage: scripts/demo.sh chaos-publish <core>}" || true; sleep 1; start_node "$2" --chaos-crash-after-publish ;;
  broker)
    case "${2:-}" in
      kill)  docker compose kill "${3:?usage: scripts/demo.sh broker kill kafka-N}" ;;
      start) docker compose start "${3:?usage: scripts/demo.sh broker start kafka-N}" ;;
      *) echo "usage: scripts/demo.sh broker kill|start kafka-N"; exit 1 ;;
    esac
    ;;
  logs)  tail -f "$RUN/${2:?usage: scripts/demo.sh logs <node>}.log" ;;
  status)
    for n in cs-1 cs-2 core-1 core-2 core-3 stats; do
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

    if [[ $(cat "$RUN/bus" 2>/dev/null) == kafka ]]; then "$BIN" kafka status; fi
    ;;
  down)
    for n in cs-1 cs-2 core-1 core-2 core-3 stats; do signal_node TERM $n || true; done
    docker compose --profile kafka stop
    ;;
  *) sed -n '2,17p' "$0" ;;
esac
