#!/usr/bin/env bash
# pnpm demo:chat: the side-by-side chat demo (tests/e2e/reaction/live-demo-chat.spec.ts) on the live stack, with Grafana
# (backend/deploy/observe) up and its dashboard open next to it, so the live stack's /metrics move while the two screens chat.
# Both clients also send their events to the observe collector (scripts/observe/collector.mjs, CHAT_OBSERVE=1), which Prometheus
# scrapes and Alloy ships to Loki (.run/observe/runs/$OKR_RUN_ID.ndjson), so the client side shows in Grafana too.
# DEMO_GRAFANA=0 leaves the Grafana stack alone and the clients unobserved; DEMO_OPEN=0 opens no browser tab.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/.." && pwd)
cd "$app" || exit 1
grafana=http://127.0.0.1:3000
collector_pid=
if [[ ${DEMO_GRAFANA:-1} == 1 ]]; then
  # A failure here (no Docker) does not stop the demo: the chat does not need Grafana.
  if bash "$app/../backend/scripts/demo.sh" observe up; then
    if [[ ${DEMO_OPEN:-1} == 1 ]] && command -v open >/dev/null; then open "$grafana/?from=now-15m&to=now&refresh=5s"; fi
  else
    echo "demo:chat: the Grafana stack did not start (see above); the demo goes on without it" >&2
  fi
  export CHAT_OBSERVE=1 CHAT_OBSERVE_PORT=${CHAT_OBSERVE_PORT:-7090} OKR_RUN_ID=${OKR_RUN_ID:-demo-chat-$(date +%Y%m%d-%H%M%S)}
  export CHAT_OBSERVE_URL=${CHAT_OBSERVE_URL:-http://127.0.0.1:$CHAT_OBSERVE_PORT}
  # A collector already running (another demo, `pnpm observe`) is used as is and left running.
  if ! curl --silent --fail --max-time 1 "$CHAT_OBSERVE_URL/metrics" >/dev/null 2>&1; then
    mkdir -p .run/observe
    node scripts/observe/collector.mjs > .run/observe/collector.log 2>&1 &
    collector_pid=$!
    for ((i = 0; i < 40; i++)); do
      curl --silent --fail --max-time 1 "$CHAT_OBSERVE_URL/metrics" >/dev/null 2>&1 && break
      sleep 0.1
    done
  fi
fi
pnpm assets:lottie && bash scripts/test-live.sh up && bash scripts/test-live.sh ui tests/e2e/reaction/live-demo-chat.spec.ts
rc=$?
if [[ -n $collector_pid ]]; then kill "$collector_pid" 2>/dev/null; wait "$collector_pid" 2>/dev/null; fi
if [[ ${DEMO_GRAFANA:-1} == 1 ]]; then
  echo "Grafana (dashboard Reactions, client events under run $OKR_RUN_ID; the stack stays up, backend/scripts/demo.sh observe down stops it): $grafana"
fi
exit "$rc"
