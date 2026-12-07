#!/usr/bin/env bash
# Reaction storm (receive side): the viewer's own messages flooded with other members' taps, run twice in the real chat on the
# live stack. "before" is the old receive behavior (every newer tap restarts its pill's play, no page share); "after" is the
# default (a pill finishes, then plays the newest; 32 small + 1 big received plays at once; older than 10 s never plays).
# Each run writes .run/bench/storm/<id>/result.json: fps, long tasks, plays, and `receive` (started, dropped, the most at once).
#   pnpm bench:storm                      12 devices x 15 Hz = 180 reactions a second
#   BENCH_STORM_HZ=19 pnpm bench:storm    the most the CS lets one device send (20/s)
set -euo pipefail
cd "$(dirname "$0")/../.."
export BENCH_NOISE=storm BENCH_RUN=storm BENCH_SCENARIO=${BENCH_SCENARIO:-idle}
# The live stack (its own compose project): idempotent when it is already up.
bash scripts/test-live.sh up
status=0
for side in before after; do
  if [ "$side" = before ]; then
    export REACTION_RECEIVE_PLAY=restart REACTION_RECEIVE_LIMIT=0
  else
    export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1
  fi
  export BENCH_RUN_ID="storm-$side"
  bash scripts/test-live.sh ui tests/e2e/reaction/renderer-bench.spec.ts || status=$?
done
node -e '
  const fs = require("fs");
  for (const side of ["before", "after"]) {
    const f = `.run/bench/storm/storm-${side}/result.json`;
    if (!fs.existsSync(f)) { console.log(side, "no result"); process.exitCode = 1; continue; }
    const r = JSON.parse(fs.readFileSync(f, "utf8"));
    console.log(side.padEnd(7), r.status, JSON.stringify({ measures: r.measures, receive: r.receive, reactionsPerSec: r.scenarioRun?.noisePerSec }));
  }'
exit "$status"
