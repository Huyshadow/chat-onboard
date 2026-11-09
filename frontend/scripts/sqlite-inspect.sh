#!/usr/bin/env bash
# Read-only look at the desktop app's SQLite stores (Electron userData, one chat.db per user@device).
#   scripts/sqlite-inspect.sh                 list the databases with row counts
#   scripts/sqlite-inspect.sh <user@device>   open a sqlite3 shell on one of them (read-only)
# Bodies, attachment metadata and drafts are AES-256-GCM sealed by the DB worker and the key is
# wrapped by the OS keychain (key.bin), so expect ciphertext BLOBs: this shows structure, not text.
# Override the root with CHAT_USERDATA_DIR (the default is Electron's per-OS userData for "Chat Learning").
set -euo pipefail

case "$(uname)" in
  Darwin) default_root="$HOME/Library/Application Support/Chat Learning/chat" ;;
  *)      default_root="${XDG_CONFIG_HOME:-$HOME/.config}/Chat Learning/chat" ;;
esac
root="${CHAT_USERDATA_DIR:-$default_root}"

if [ $# -eq 0 ]; then
  for db in "$root"/*/chat.db; do
    [ -e "$db" ] || { echo "no chat.db under $root" >&2; exit 1; }
    echo "== $(basename "$(dirname "$db")")"
    for t in $(sqlite3 -readonly "$db" "select name from sqlite_master where type='table' and name not like 'sqlite_%'"); do
      printf '   %-12s %s rows\n' "$t" "$(sqlite3 -readonly "$db" "select count(*) from \"$t\"")"
    done
  done
else
  exec sqlite3 -readonly -header -column "$root/$1/chat.db"
fi
