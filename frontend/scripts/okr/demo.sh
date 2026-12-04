#!/usr/bin/env bash
# All KRs for people watching: the app windows open (HEADED=1) with an fps box in the corner (OKR_DEMO=1), and the OKR board
# ($CHAT_OBSERVE_URL/okr) opens in the browser and fills in as each KR runs. Same checks and thresholds as all.sh. A headed window
# paints on screen, so its fps can read a little lower than a headless run; the record of a run to keep is still all.sh.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export HEADED=1 OKR_DEMO=1 OKR_OBSERVE=1
source "$here/common.sh"
board="$CHAT_OBSERVE_URL/okr"
echo "OKR board: $board"
if command -v open >/dev/null; then open "$board"; elif command -v xdg-open >/dev/null; then xdg-open "$board" >/dev/null 2>&1 & fi
bash "$here/all.sh"
rc=$?
echo "OKR board of this run: $board?run=$OKR_RUN_ID"
# The collector (and so the board) stops when this script exits: keep it up until Enter when someone is at the terminal.
if [[ -t 0 ]]; then read -r -p "Press Enter to close the board. " _; fi
exit "$rc"
