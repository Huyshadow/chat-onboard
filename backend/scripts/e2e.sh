#!/usr/bin/env bash
# End-to-end suite (ZL-M6): every README demo and Kafka drill against real processes, in the
# background. It uses its own database (zalo_e2e), Redis DB 2, e2e-* node names and ports
# 17xxx/18xxx/19xxx, so it never touches demo data; but some drills kill brokers or pause Redis,
# so don't run a demo at the same time.
#
#   scripts/e2e.sh                 start the whole suite in the background; log in .run/e2e.log
#   scripts/e2e.sh -run Drill7     only the tests matching a regexp
#   scripts/e2e.sh --fg ...        run in the foreground instead
#   scripts/e2e.sh status          PASS/FAIL lines so far, and whether it is still running
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=.run
mkdir -p "$RUN"
export ZALO_PG=${ZALO_PG:-postgres://zalo:zalo@localhost:55432/zalo}
export ZALO_REDIS=${ZALO_REDIS:-localhost:56379}
export ZALO_KAFKA=${ZALO_KAFKA:-localhost:59092,localhost:59093,localhost:59094}

if [[ ${1:-} == status ]]; then
  grep -E '^(--- (PASS|FAIL|SKIP)|ok|FAIL|E2E EXIT)' "$RUN/e2e.log" || true
  if [[ -f $RUN/e2e.pid ]] && kill -0 "$(cat "$RUN/e2e.pid")" 2>/dev/null; then echo "(still running)"; fi
  exit 0
fi
fg=false
if [[ ${1:-} == --fg ]]; then fg=true; shift; fi
docker compose --profile kafka up -d --wait >/dev/null 2>&1
cmd=(go test -tags e2e -p 1 -count=1 -v -timeout 90m ./e2e/ "$@")
if $fg; then
  "${cmd[@]}"
  exit
fi
( "${cmd[@]}" >"$RUN/e2e.log" 2>&1; echo "E2E EXIT $?" >>"$RUN/e2e.log" ) &
echo $! >"$RUN/e2e.pid"
echo "e2e suite running in the background (pid $!); progress: scripts/e2e.sh status; full log: $RUN/e2e.log"
