#!/usr/bin/env bash
# Clears what a rebuild alone does not. Run from any directory; it only touches this checkout's frontend and the
# desktop app's Chromium caches.
#   build  (default)  build output of this checkout: .vite and out (desktop), .run (web client/server, live tests),
#                     node_modules/.vite (Vite's dependency cache), test-results. All of it is rebuilt on demand.
#   cache             the desktop app's Chromium caches (compiled JS, HTTP, GPU shaders). Keeps your local chats,
#                     sign-in and settings, so the app opens as before.
#   all               build + cache.
# Not touched: the reaction assets (src/renderer/assets/reactions, refill with `pnpm assets:reactions` or
# `node scripts/import-reaction-assets.mjs --format lottie|svg`) and the app's data (chat/, IndexedDB, auth-session.bin).
# Quit the app and stop `pnpm web` first: a running app rewrites its caches.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
what=${1:-build}

# Electron's userData folder is named after productName ("Chat Learning").
case $(uname -s) in
  Darwin) user_data="$HOME/Library/Application Support/Chat Learning" ;;
  Linux) user_data="${XDG_CONFIG_HOME:-$HOME/.config}/Chat Learning" ;;
  *) user_data="" ;;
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

case $what in
  build) clean_build ;;
  cache) clean_cache ;;
  all) clean_build; clean_cache ;;
  *) echo 'Usage: bash scripts/clean.sh [build|cache|all]' >&2; exit 2 ;;
esac
echo "clean: $what done"
