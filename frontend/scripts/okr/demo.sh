#!/usr/bin/env bash
# All KRs for people watching: the app windows open (HEADED=1) with an fps box in the corner (OKR_DEMO=1), and the OKR board
# ($CHAT_OBSERVE_URL/okr) opens in the browser and fills in as each KR runs. Same checks and thresholds as all.sh. A headed window
# paints on screen, so its fps can read a little lower than a headless run; the record of a run to keep is still all.sh.
# Grafana, Prometheus and Loki (backend/deploy/observe) come up too, from THIS checkout: Alloy mounts the .run folders of the checkout
# `observe up` was started from, so a stack left over from another worktree would ship none of this run's lines. Grafana's Reactions
# dashboard then shows the live stack's /metrics and the run's backend and client lines next to the board.
# OKR_KRS="kr1-animation" shows only some KRs (see all.sh); HEADED=0 keeps the windows hidden; OKR_OPEN=0 opens no browser tab;
# OKR_GRAFANA=0 leaves the Grafana stack alone. OKR_CLIENT=desktop drives the desktop app instead of the web client (see common.sh).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export HEADED=${HEADED:-1} OKR_DEMO=1 OKR_OBSERVE=1
source "$here/common.sh"
open_url() {
  [[ ${OKR_OPEN:-1} == 1 ]] || return 0
  if command -v open >/dev/null; then open "$1"; elif command -v xdg-open >/dev/null; then xdg-open "$1" >/dev/null 2>&1 & fi
}
grafana=http://127.0.0.1:3000
if [[ ${OKR_GRAFANA:-1} == 1 ]]; then
  # A failure here (no Docker) does not stop the demo: the board does not need Grafana.
  if bash "$APP/../backend/scripts/demo.sh" observe up; then
    open_url "$grafana/?from=now-15m&to=now&refresh=5s"
  else
    echo "okr: the Grafana stack did not start (see above); the demo goes on with the board only" >&2
  fi
fi
board="$CHAT_OBSERVE_URL/okr"
echo "OKR board: $board"
open_url "$board"
bash "$here/all.sh"
rc=$?
echo "OKR board of this run: $board?run=$OKR_RUN_ID"
[[ ${OKR_GRAFANA:-1} == 1 ]] && echo "Grafana (dashboard Reactions; the stack stays up, scripts/demo.sh observe down stops it): $grafana"
# The collector (and so the board) stops when this script exits: keep it up until Enter when someone is at the terminal.
if [[ -t 0 ]]; then read -r -p "Press Enter to close the board. " _; fi
exit "$rc"
