#!/usr/bin/env bash
# pnpm demo:chat: the side-by-side chat demo (tests/e2e/reaction/live-demo-chat.spec.ts) on the live stack, with Grafana
# (backend/deploy/observe) up and its dashboard open next to it, so the live stack's /metrics move while the two screens chat.
# DEMO_GRAFANA=0 leaves the Grafana stack alone; DEMO_OPEN=0 opens no browser tab.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/.." && pwd)
grafana=http://127.0.0.1:3000
if [[ ${DEMO_GRAFANA:-1} == 1 ]]; then
  # A failure here (no Docker) does not stop the demo: the chat does not need Grafana.
  if bash "$app/../backend/scripts/demo.sh" observe up; then
    if [[ ${DEMO_OPEN:-1} == 1 ]] && command -v open >/dev/null; then open "$grafana/?from=now-15m&to=now&refresh=5s"; fi
  else
    echo "demo:chat: the Grafana stack did not start (see above); the demo goes on without it" >&2
  fi
fi
cd "$app" || exit 1
pnpm assets:lottie && bash scripts/test-live.sh up && bash scripts/test-live.sh ui tests/e2e/reaction/live-demo-chat.spec.ts
rc=$?
[[ ${DEMO_GRAFANA:-1} == 1 ]] && echo "Grafana (dashboard Reactions; the stack stays up, backend/scripts/demo.sh observe down stops it): $grafana"
exit "$rc"
