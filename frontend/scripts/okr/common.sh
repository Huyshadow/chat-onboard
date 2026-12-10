# Shared by scripts/okr/kr*.sh and all.sh. Source it; do not run it.
APP=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$APP"
mkdir -p .run/okr-b

# Which built-in react set the run uses: OKR_REACT_FORMAT=lottie (default: the Telegram Lottie animations) or svg (idle.svg only,
# drawn from generated vector files, nothing animates: `pnpm test:okr:svg`). The specs read the same variable, so KR1 asserts
# "an animation played" for lottie and "no Lottie play, every icon an svg image" for svg; KR2..KR5 do not care. sprite
# (renderer benchmark, js-sprite) is the lottie set plus baked sprite sheets, so KR1 treats it as lottie.
OKR_REACT_FORMAT=${OKR_REACT_FORMAT:-lottie}
case $OKR_REACT_FORMAT in
  lottie|svg|sprite) ;;
  *) echo "okr: OKR_REACT_FORMAT must be lottie, svg or sprite, not '$OKR_REACT_FORMAT'" >&2; exit 2 ;;
esac
export OKR_REACT_FORMAT

# Which client the live KRs drive: OKR_CLIENT=web (default: the web client in Chromium) or desktop (the Electron app that
# `test-live.sh ui` packages, on the same live stack: `pnpm test:okr:desktop`). KR5 runs both clients either way.
OKR_CLIENT=${OKR_CLIENT:-web}
case $OKR_CLIENT in
  web|desktop) ;;
  *) echo "okr: OKR_CLIENT must be web or desktop, not '$OKR_CLIENT'" >&2; exit 2 ;;
esac
export OKR_CLIENT

# Which reaction renderer the app draws with (renderer benchmark): OKR_RENDERER / OKR_WORKERS / OKR_INTERACT_STOP become the
# REACTION_* keys the web server and the desktop app read at startup (the process env wins over frontend/.env, which is never
# edited). Unset = the app's own defaults. They go into the run id so a report says which renderer ran.
if [[ -n ${OKR_RENDERER:-} ]]; then
  case $OKR_RENDERER in
    thorvg-main|thorvg-worker|cached-blit-shared|lottie-svg|lottie-canvas|lottie-worker|raw-worker|raw-main|tlottie|js-sprite) ;;
    *) echo "okr: OKR_RENDERER must be one of thorvg-main thorvg-worker cached-blit-shared lottie-svg lottie-canvas lottie-worker raw-worker raw-main tlottie js-sprite, not '$OKR_RENDERER'" >&2; exit 2 ;;
  esac
  export REACTION_RENDERER=$OKR_RENDERER
fi
if [[ -n ${OKR_WORKERS:-} ]]; then
  [[ $OKR_WORKERS =~ ^([0-9]|1[0-6])$ ]] || { echo "okr: OKR_WORKERS must be 0..16, not '$OKR_WORKERS'" >&2; exit 2; }
  export REACTION_WORKERS=$OKR_WORKERS
fi
if [[ -n ${OKR_INTERACT_STOP:-} ]]; then
  [[ $OKR_INTERACT_STOP == 0 || $OKR_INTERACT_STOP == 1 ]] || { echo "okr: OKR_INTERACT_STOP must be 0 or 1, not '$OKR_INTERACT_STOP'" >&2; exit 2; }
  export REACTION_INTERACT_STOP=$OKR_INTERACT_STOP
fi

# The reaction files are gitignored (src/renderer/assets/reactions, filled by `pnpm assets:reactions`), so a fresh worktree has
# none: the icons fall back to glyphs and KR1 is deferred with "no animation played". Fill the folder before any build of the
# run; if the source is missing too, say so here instead of only in KR1's row. The import script leaves `.format` at the folder's
# root saying which set is there (a non-empty folder without it predates the marker and is a lottie set). When the folder holds
# the other set (or none) it is (re-)imported, and the build output is deleted: the files are baked into the bundle by a build-time glob, so
# a stale `.vite`/`out`/web client would keep drawing the old set (the e2e-clean-build trap). Only the build output goes, not
# `.run` as a whole: that holds the earlier runs' evidence and the live stack's binary.
reactions=src/renderer/assets/reactions
have=$(cat "$reactions/.format" 2>/dev/null || true)
[[ -z $have && -n $(ls -A "$reactions" 2>/dev/null) ]] && have=lottie
# The sprite set is the lottie set plus sprite sheets: a lottie run keeps it (re-importing would drop the sheets js-sprite needs).
[[ $have == sprite && $OKR_REACT_FORMAT == lottie ]] && have=lottie
if [[ $have != "$OKR_REACT_FORMAT" ]]; then
  if node scripts/import-reaction-assets.mjs --format "$OKR_REACT_FORMAT"; then
    rm -rf .vite out .run/web-chat .run/okr-b/web-client
  else
    echo "okr: no reaction files (src/renderer/assets/reactions is empty); KR1 will be deferred. Run pnpm assets:reactions --src <dir>." >&2
  fi
fi

# One run id per `all.sh` (or per single kr*.sh): every check and series of the run goes under .run/okr-runs/<id>/, and two runs
# never share a folder (ISO time + 4 random hex). all.sh sources this first, so the kr*.sh it calls inherit the same id.
if [[ -z ${OKR_RUN_ID:-} ]]; then
  OKR_RUN_ID="$(date +%Y-%m-%dT%H-%M-%S)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
  [[ -n ${OKR_RENDERER:-} ]] && OKR_RUN_ID="$OKR_RUN_ID-$OKR_RENDERER${OKR_WORKERS:+-w$OKR_WORKERS}${OKR_INTERACT_STOP:+-stop$OKR_INTERACT_STOP}"
  new_run=1
fi
export OKR_RUN_ID
export KR1_DIR=${KR1_DIR:-.run/okr-runs/$OKR_RUN_ID/checks}
mkdir -p "$KR1_DIR"
# .run/kr1 (the old report folder) points to the latest run's checks, so readers of that path keep working. It is set when a
# run starts, not when it ends, so a run that dies half way is still the latest. A real .run/kr1 folder from before is kept aside.
if [[ ${new_run:-0} == 1 && $KR1_DIR == ".run/okr-runs/$OKR_RUN_ID/checks" ]]; then
  [[ -d .run/kr1 && ! -L .run/kr1 ]] && mv .run/kr1 ".run/kr1.before-$OKR_RUN_ID"
  ln -sfn "okr-runs/$OKR_RUN_ID/checks" .run/kr1
fi

# The runner's view of the run for the OKR board ($CHAT_OBSERVE_URL/okr): one JSON line per KR script state change.
#   okr_mark <kr> running | okr_mark <kr> done <exit code>
okr_mark() {
  local rc=${3:-}
  printf '{"kr":"%s","state":"%s"%s,"at":%s}\n' "$1" "$2" "${rc:+,\"rc\":$rc}" "$(($(date +%s) * 1000))" >> ".run/okr-runs/$OKR_RUN_ID/status.ndjson"
}

# The observe collector (scripts/observe/collector.mjs): events of the run go to .run/observe/runs/$OKR_RUN_ID.ndjson, and the live page
# is at $CHAT_OBSERVE_URL/. The app emits them because CHAT_OBSERVE=1 (the Electron app reads it from the environment; a web page
# needs ?observe=1 and a web server told the collector's origin). The first script of a run starts it; the ones it calls find it
# running and leave it. OKR_OBSERVE=0 turns all of this off.
okr_observe_start() {
  [[ ${OKR_OBSERVE:-1} == 1 ]] || return 0
  export CHAT_OBSERVE=1
  export CHAT_OBSERVE_PORT=${CHAT_OBSERVE_PORT:-7090}
  export CHAT_OBSERVE_URL=${CHAT_OBSERVE_URL:-http://127.0.0.1:$CHAT_OBSERVE_PORT}
  if curl --silent --fail --max-time 1 "$CHAT_OBSERVE_URL/metrics" >/dev/null 2>&1; then return 0; fi
  mkdir -p .run/observe
  node scripts/observe/collector.mjs > .run/observe/collector.log 2>&1 &
  OKR_OBSERVE_PID=$!
  local i
  for ((i = 0; i < 40; i++)); do
    curl --silent --fail --max-time 1 "$CHAT_OBSERVE_URL/metrics" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  echo "observe collector did not start; see .run/observe/collector.log (the run goes on without it)" >&2
}
# The machine's CPU, load and busiest processes once a second (scripts/okr/machine-sampler.mjs), into the run's series/machine.ndjson:
# a slow second on a saturated machine is then "not valid: machine busy", not a fail of the app. Runs whatever OKR_OBSERVE says; the
# first script of a run starts it (OKR_MACHINE_SAMPLER is exported, so the kr*.sh all.sh calls leave it), and okr_observe_stop stops it.
okr_machine_start() {
  [[ -z ${OKR_MACHINE_SAMPLER:-} ]] || return 0
  node scripts/okr/machine-sampler.mjs ".run/okr-runs/$OKR_RUN_ID/series/machine.ndjson" &
  OKR_MACHINE_PID=$!
  export OKR_MACHINE_SAMPLER=1
}
# Only the shell that started the collector (or the sampler) stops it.
okr_observe_stop() {
  if [[ -n ${OKR_MACHINE_PID:-} ]]; then
    kill "$OKR_MACHINE_PID" 2>/dev/null || true
    wait "$OKR_MACHINE_PID" 2>/dev/null || true
    OKR_MACHINE_PID=
  fi
  [[ -n ${OKR_OBSERVE_PID:-} ]] || return 0
  kill "$OKR_OBSERVE_PID" 2>/dev/null || true
  wait "$OKR_OBSERVE_PID" 2>/dev/null || true
  OKR_OBSERVE_PID=
}
# Keep the Mac awake for the whole run: idle sleep froze every process for 286 s in the middle of a KR1 window (10 Dec), and with the
# display off macOS draws no frames at all. caffeinate -dims (display, idle, disk, system) lives as long as this shell (-w). The first
# script of a run starts it; the kr*.sh all.sh calls see OKR_CAFFEINATED and leave it.
if [[ -z ${OKR_CAFFEINATED:-} ]] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -dims -w $$ &
  export OKR_CAFFEINATED=1
fi
okr_machine_start
okr_observe_start
# A later `trap ... EXIT` (okr_live, all.sh) replaces this one, so each of those calls okr_observe_stop too.
trap okr_observe_stop EXIT

# A private copy of the web client (.run/okr-b/web-client): another runner's `pnpm web:build` empties the shared
# .run/web-chat/client folder, which would change the files under a running spec.
okr_build() {
  # Test builds carry the renderer benchmark's renderers, so OKR_RENDERER can pick any of them.
  REACTION_BENCH=${REACTION_BENCH:-1} pnpm exec vite build --config vite.browser.config.ts --outDir "$APP/.run/okr-b/web-client" --emptyOutDir
}

# The given specs on the isolated live stack: starts it, runs them, stops it again on exit (OKR_KEEP_STACK=1 leaves it up,
# which all.sh uses between KRs). ONE live runner at a time: the stack, chat_ui_test and Redis DB 4 are exclusive.
okr_live() {
  bash scripts/test-live.sh up
  [[ ${OKR_KEEP_STACK:-0} == 1 ]] || trap 'bash "$APP/scripts/test-live.sh" down; okr_observe_stop' EXIT
  local rc=0
  bash scripts/test-live.sh ui "$@" || rc=$?
  okr_keep_backend_logs
  return "$rc"
}
# The next live KR's stack truncates .run/live/ui-*.log, so a copy of each goes to the run's folder: scripts/okr/ledger.mjs reads
# the CS's react.batch and the core's react.applied lines of the whole run from there. The Playwright output of the KR
# (electron-direct-e2e.log, also rewritten by the next KR) is kept too: a test that dies before its recordCheck leaves only that.
okr_keep_backend_logs() {
  local dir=".run/okr-runs/$OKR_RUN_ID/backend" f
  mkdir -p "$dir"
  for f in ui-cs ui-core electron-direct-e2e; do
    [[ -f ".run/live/$f.log" ]] && cp ".run/live/$f.log" "$dir/$(date +%H%M%S)-$f.log"
  done
  return 0
}
