#!/usr/bin/env bash
# Clears what a rebuild alone does not. Run from any directory; it only touches this checkout's frontend and the
# desktop app's Chromium caches.
#   build  (default)  build output of this checkout: .vite and out (desktop), .run (web client/server, live tests),
#                     node_modules/.vite (Vite's dependency cache), test-results. All of it is rebuilt on demand.
#   cache             the desktop app's Chromium caches (compiled JS, HTTP, GPU shaders). Keeps your local chats,
#                     sign-in and settings, so the app opens as before.
#   logs              logs of web and desktop. Web: everything under .run except the web build (.run/web-chat):
#                     live test logs, observe runs, OKR/bench output. Desktop: main.log and its rotations in
#                     ~/Library/Logs/Electron when run from source (pnpm start names the app "Electron"),
#                     ~/Library/Logs/Chat Learning when packaged.
#   all               build + cache + logs.
# Not touched: the reaction assets (src/renderer/assets/reactions, refill with `pnpm assets:reactions` or
# `node scripts/import-reaction-assets.mjs --format lottie|svg`) and the app's data (chat/, IndexedDB, auth-session.bin).
# Quit the app and stop `pnpm web` first: a running app rewrites its caches.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
what=${1:-build}

# Electron's userData folder is named after productName ("Chat Learning").
case $(uname -s) in
  Darwin) user_data="$HOME/Library/Application Support/Chat Learning"
    log_dirs=("$HOME/Library/Logs/Electron" "$HOME/Library/Logs/Chat Learning") ;;
  Linux) user_data="${XDG_CONFIG_HOME:-$HOME/.config}/Chat Learning"
    log_dirs=("$user_data/logs" "${XDG_CONFIG_HOME:-$HOME/.config}/Electron/logs") ;;
  *) user_data=""; log_dirs=() ;;
esac

remove() {
  local path
  for path in "$@"; do
    if [[ -e $path ]]; then
      rm -rf -- "$path"
      echo "clean: removed $path"
    fi
  done
}

clean_build() {
  remove "$APP/.vite" "$APP/out" "$APP/.run" "$APP/node_modules/.vite" "$APP/test-results"
}

clean_cache() {
  if [[ -z $user_data || ! -d $user_data ]]; then
    echo "clean: no desktop app data folder found, nothing to clear"
    return
  fi
  remove "$user_data/Code Cache" "$user_data/Cache" "$user_data/GPUCache" \
    "$user_data/DawnGraphiteCache" "$user_data/DawnWebGPUCache"
}

clean_logs() {
  local dir entry
  for entry in "$APP"/.run/* "$APP"/.run/.[!.]*; do
    [[ $entry == "$APP/.run/web-chat" ]] || remove "$entry"
  done
  for dir in ${log_dirs[@]+"${log_dirs[@]}"}; do
    remove "$dir"/main.log*
  done
}

case $what in
  build) clean_build ;;
  cache) clean_cache ;;
  logs) clean_logs ;;
  all) clean_build; clean_cache; clean_logs ;;
  *) echo 'Usage: bash scripts/clean.sh [build|cache|logs|all]' >&2; exit 2 ;;
esac
echo "clean: $what done"
