#!/usr/bin/env bash
# Reaction storm (receive side): the viewer's own messages flooded with other members' taps, run in the real chat on the live
# stack. "before" is the old receive behavior (every newer tap restarts its pill's play, no page share); "after" is the
# default (a pill finishes, then plays the newest; 32 small + 1 big received plays at once; older than 10 s never plays).
# Sides alternate (before r1, after r1, before r2, ...) so a busy machine hits both alike; the summary prints each side's median.
# Each run writes .run/bench/storm/storm-<client>-<side>-r<n>/result.json: fps, long tasks, plays, `receive` (started, dropped, the
# most at once) and `storm` (targets, how many were on screen).
#   pnpm bench:storm                          24 own messages, 12 devices x 15 Hz = 180 reactions a second, 3 runs a side
#   BENCH_STORM_TARGETS=12 STORM_REPEATS=1    the first, smaller storm
#   BENCH_STORM_HZ=19 pnpm bench:storm        the most the CS lets one device send (20/s)
#   STORM_CLIENTS="web desktop"               which clients (OKR_CLIENT); they alternate within each repeat
#   STORM_COMPARE=cooldown                    before = no rest between a pill's plays, after = 2 s (REACTION_RECEIVE_COOLDOWN_MS),
#                                             both with the new receive rules and a fixed pool; results in .run/bench/storm-cooldown
#   STORM_COMPARE=workers                     before = a fixed pool of 2 workers, after = adaptive up to 4 (REACTION_WORKERS_MAX),
#                                             both with the new receive rules; results in .run/bench/storm-workers
#   STORM_COMPARE=rules                       before = the rules of #277 (no scroll gate, dwell or off-screen stop, a fixed 2 s rest,
#                                             no count bump), after = the defaults (REACTION_SCROLL_RULES, REACTION_ADAPTIVE_REST,
#                                             REACTION_COUNT_BUMP); both thorvg-worker, pool 2 -> 4; results in .run/bench/storm-rules
#   STORM_COMPARE=stagger                     before = every held-back play starts at once (REACTION_START_STAGGER_MS=0), after = 80 ms
#                                             apart; both with the defaults otherwise; results in .run/bench/storm-stagger
#   STORM_COMPARE=clock                       before = worker plays paced by a 60 fps timer (REACTION_WORKER_CLOCK=timeout), after =
#                                             the worker's requestAnimationFrame (raf); both with the defaults otherwise; results in
#                                             .run/bench/storm-clock
#   STORM_COMPARE=latest                      before = every received tap over the page's share is dropped (REACTION_RECEIVE_LATEST=0),
#                                             after = the latest one is held and plays when a slot frees; both with the defaults
#                                             otherwise; results in .run/bench/storm-latest
#   STORM_NOISE=storm|heavy                   storm (default) = the reaction flood on the viewer's own messages; heavy = the message
#                                             storm (new messages followed at the bottom, reactions on them, two other busy chats);
#                                             a heavy run's results go in .run/bench/<dir>-heavy
#   The renderer is REACTION_RENDERER (default thorvg-worker, the app's default).
#   STORM_SCENARIOS="idle interaction"        which scenarios (default idle); interaction = typing in the composer and 600 px wheel
#                                             scrolls during the storm (input delay, INP, freezes; it also crosses the scroll gate).
#                                             scroll = cycles of fast flings (3000 px/s) that take the flooded messages off
#                                             screen and back, a slow reading scroll (400 px/s), a short bounce and a rest.
#                                             Each run writes storm-<client>-<scenario>-<side>-r<n>.
#   STORM_WEB_HEADED=0|1                      default 1: web runs open a visible Chromium window that fills the screen, like the
#                                             desktop app's window; 0 = headless with a page tall enough for every message
#   STORM_SIDES=after                         run only these sides (default "before after"); after = today's defaults, for a quick demo
#   STORM_RESUME=1                            keep runs that already have an ok result (finish a stopped bench)
#   At the end the HTML report of every storm run in .run/bench (storm-report.mjs) is written to .run/bench/storm-report.html;
#   STORM_OPEN=1 opens it.
set -euo pipefail
cd "$(dirname "$0")/../.."
compare=${STORM_COMPARE:-receive}
noise=${STORM_NOISE:-storm}
case $noise in storm|heavy) ;; *) echo "STORM_NOISE=$noise is not storm or heavy" >&2; exit 2 ;; esac
run_dir=storm; [ "$compare" != receive ] && run_dir=storm-$compare
[ "$noise" = heavy ] && run_dir=$run_dir-heavy
export REACTION_RENDERER=${REACTION_RENDERER:-thorvg-worker}
export BENCH_KIND=$REACTION_RENDERER BENCH_NOISE=$noise BENCH_RUN=$run_dir BENCH_STORM_TARGETS=${BENCH_STORM_TARGETS:-24}
# Like the renderer bench (renderers.mjs): web draws on the Mac's GPU (not SwiftShader), and the desktop app's CPU, GPU % and memory
# come from its perf.sample lines, through the observe collector (started here when none answers).
export BENCH_WEB_GPU=real CHAT_OBSERVE=1 CHAT_OBSERVE_URL=${CHAT_OBSERVE_URL:-http://127.0.0.1:7090} OKR_RUN_ID=bench-storm
collector=
if ! curl --silent --fail --max-time 1 "$CHAT_OBSERVE_URL/metrics" >/dev/null; then
  node scripts/observe/collector.mjs >/dev/null 2>&1 & collector=$!
  trap '[ -n "$collector" ] && kill "$collector" 2>/dev/null || true' EXIT
fi
repeats=${STORM_REPEATS:-3}
clients=${STORM_CLIENTS:-web desktop}
scenarios=${STORM_SCENARIOS:-${BENCH_SCENARIO:-idle}}
# The live stack (its own compose project): idempotent when it is already up.
bash scripts/test-live.sh up
status=0
built=0
# Clients alternate inside each repeat (web before, web after, desktop before, desktop after, then the next repeat), so both
# show on screen within the first runs and a busy stretch of the machine hits both alike.
for scenario in $scenarios; do
export BENCH_SCENARIO=$scenario
for ((r = 1; r <= repeats; r++)); do
for client in $clients; do
export OKR_CLIENT=$client
# Web: a visible window that fills the screen (HEADED=1, see drive.ts) unless STORM_WEB_HEADED=0; the desktop app always shows its window.
if [ "$client" = web ] && [ "${STORM_WEB_HEADED:-1}" = 1 ]; then export HEADED=1; else unset HEADED; fi
  for side in ${STORM_SIDES:-before after}; do
    # The receive rules of this branch are on unless a side turns them off (the default modes measure other things with them on).
    export REACTION_SCROLL_RULES=1 REACTION_ADAPTIVE_REST=1 REACTION_COUNT_BUMP=1 REACTION_START_STAGGER_MS=80 REACTION_WORKER_CLOCK=raf REACTION_RECEIVE_LATEST=1
    if [ "$compare" = rules ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=2000 REACTION_WORKERS=2 REACTION_WORKERS_MAX=4
      if [ "$side" = before ]; then export REACTION_SCROLL_RULES=0 REACTION_ADAPTIVE_REST=0 REACTION_COUNT_BUMP=0; fi
    elif [ "$compare" = stagger ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=2000 REACTION_WORKERS=2 REACTION_WORKERS_MAX=4
      if [ "$side" = before ]; then export REACTION_START_STAGGER_MS=0; fi
    elif [ "$compare" = latest ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=2000 REACTION_WORKERS=2 REACTION_WORKERS_MAX=4
      if [ "$side" = before ]; then export REACTION_RECEIVE_LATEST=0; fi
    elif [ "$compare" = clock ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=2000 REACTION_WORKERS=2 REACTION_WORKERS_MAX=4
      if [ "$side" = before ]; then export REACTION_WORKER_CLOCK=timeout; fi
    elif [ "$compare" = workers ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=0 REACTION_WORKERS=2
      if [ "$side" = before ]; then export REACTION_WORKERS_MAX=2; else export REACTION_WORKERS_MAX=4; fi
    elif [ "$compare" = cooldown ]; then
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_WORKERS_MAX=2
      if [ "$side" = before ]; then export REACTION_RECEIVE_COOLDOWN_MS=0; else export REACTION_RECEIVE_COOLDOWN_MS=2000; fi
    elif [ "$side" = before ]; then
      export REACTION_RECEIVE_PLAY=restart REACTION_RECEIVE_LIMIT=0 REACTION_RECEIVE_COOLDOWN_MS=0 REACTION_WORKERS_MAX=2
    else
      export REACTION_RECEIVE_PLAY=trailing REACTION_RECEIVE_LIMIT=1 REACTION_RECEIVE_COOLDOWN_MS=0 REACTION_WORKERS_MAX=2
    fi
    export BENCH_RUN_ID="storm-$client-$scenario-$side-r$r" BENCH_REPEAT=$r
    # STORM_RESUME=1: a run that already has an ok result is kept, not run again.
    if [ "${STORM_RESUME:-0}" = 1 ] && grep -q '"status": "ok"' ".run/bench/$run_dir/$BENCH_RUN_ID/result.json" 2>/dev/null; then continue; fi
    # The app is built by the first run that passes, then reused: both sides run the same build, only REACTION_* differs.
    if TEST_LIVE_PREBUILT=$built bash scripts/test-live.sh ui tests/e2e/reaction/renderer-bench.spec.ts; then built=1; else status=$?; fi
  done
done
done
done
RUN_DIR=$run_dir CLIENTS=$clients SCENARIOS=$scenarios REPEATS=$repeats SIDES=${STORM_SIDES:-before after} node -e '
  const fs = require("fs");
  const median = (xs) => { const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null; };
  const keys = ["pageFpsMin", "pageFpsAvg", "playFpsMin", "shortStops", "mainMsPerS", "workerMsPerS", "gpuMsPerS", "canvasPeak", "longTasks"];
  for (const client of process.env.CLIENTS.split(" ").filter(Boolean)) for (const scenario of process.env.SCENARIOS.split(" ").filter(Boolean)) for (const side of process.env.SIDES.split(" ").filter(Boolean)) {
    const runs = [];
    for (let r = 1; r <= Number(process.env.REPEATS); r++) {
      const f = `.run/bench/${process.env.RUN_DIR}/storm-${client}-${scenario}-${side}-r${r}/result.json`;
      if (fs.existsSync(f)) runs.push(JSON.parse(fs.readFileSync(f, "utf8")));
    }
    const ok = runs.filter((x) => x.status === "ok");
    if (ok.length === 0) {
      const why = [...new Set(runs.map((x) => `${x.status}: ${x.error ?? x.reason ?? ""}`))].join("; ");
      console.log(client, scenario, side, "no result", why); process.exitCode = 1; continue;
    }
    const m = Object.fromEntries(keys.map((k) => [k, median(ok.map((x) => x.measures?.[k]))]));
    const rec = (k) => median(ok.map((x) => x.receive?.[k]));
    const peak = (k) => median(ok.map((x) => x.receive?.peak?.[k]));
    console.log(client.padEnd(8), scenario.padEnd(12), side.padEnd(7), `${ok.length}/${runs.length} ok`, JSON.stringify({
      median: m, played: rec("played"), dropped: rec("dropped"), late: rec("late"), peakSmall: peak("small"), peakBig: peak("big"),
      onScreen: ok.map((x) => x.storm?.targetsOnScreen), targets: ok[0].storm?.targets,
      peakWorkers: ok.map((x) => x.renderer?.peakWorkers),
    }));
  }' || status=$? # a run with no result fails the summary; the HTML report below is still written
open_flag=; [ "${STORM_OPEN:-0}" = 1 ] && open_flag=--open
node scripts/bench/storm-report.mjs $open_flag || status=$?
exit "$status"
