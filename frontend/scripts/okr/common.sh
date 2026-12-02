# Shared by scripts/okr/kr*.sh and all.sh. Source it; do not run it.
APP=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$APP"
mkdir -p .run/okr-b

# One run id per `all.sh` (or per single kr*.sh): every check and series of the run goes under .run/okr-runs/<id>/, and two runs
# never share a folder (ISO time + 4 random hex). all.sh sources this first, so the kr*.sh it calls inherit the same id.
if [[ -z ${OKR_RUN_ID:-} ]]; then
  OKR_RUN_ID="$(date +%Y-%m-%dT%H-%M-%S)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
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

# A private copy of the web client (.run/okr-b/web-client): another runner's `pnpm web:build` empties the shared
# .run/web-chat/client folder, which would change the files under a running spec.
okr_build() {
  pnpm exec vite build --config vite.browser.config.ts --outDir "$APP/.run/okr-b/web-client" --emptyOutDir
}

# The given specs on the isolated live stack: starts it, runs them, stops it again on exit (OKR_KEEP_STACK=1 leaves it up,
# which all.sh uses between KRs). ONE live runner at a time: the stack, chat_ui_test and Redis DB 4 are exclusive.
okr_live() {
  bash scripts/test-live.sh up
  [[ ${OKR_KEEP_STACK:-0} == 1 ]] || trap 'bash "$APP/scripts/test-live.sh" down' EXIT
  bash scripts/test-live.sh ui "$@"
}
