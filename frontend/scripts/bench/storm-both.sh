#!/usr/bin/env bash
# The reaction storm and the message storm, one after the other (both compare the rules of #277 with this branch's, idle and
# interaction and scroll, web and desktop, thorvg-worker), then one HTML report of every storm run (.run/bench/storm-report.html), opened.
# A failed run in the first does not skip the second; the exit code is the first failure.
set -uo pipefail
cd "$(dirname "$0")/../.."
status=0
STORM_OPEN=0 pnpm bench:storm:rules || status=$?
STORM_OPEN=0 pnpm bench:storm:messages || { s=$?; [ "$status" = 0 ] && status=$s; }
node scripts/bench/storm-report.mjs --open || { s=$?; [ "$status" = 0 ] && status=$s; }
exit "$status"
