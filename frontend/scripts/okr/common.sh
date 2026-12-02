# Shared by scripts/okr/kr*.sh and all.sh. Source it; do not run it.
APP=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$APP"
mkdir -p .run/okr-b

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
