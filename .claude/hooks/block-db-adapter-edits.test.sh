#!/usr/bin/env bash
# Feeds sample PreToolUse JSON to block-db-adapter-edits.sh and checks block (2) / allow (0).
# Run: bash .claude/hooks/block-db-adapter-edits.test.sh
set -u

hook="$(cd "$(dirname "$0")" && pwd)/block-db-adapter-edits.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failed=0

check() { # check <expected-exit> <tool> <input-key> <input-value>
  local want=$1 json got err
  json=$(jq -n --arg t "$2" --arg k "$3" --arg v "$4" '{tool_name: $t, tool_input: {($k): $v}}')
  err=$(printf '%s' "$json" | bash "$hook" 2>&1 >/dev/null)
  got=$?
  if [ "$got" -eq "$want" ] && { [ "$want" -ne 2 ] || [[ $err == *owner-reviewed* ]]; }; then
    echo "ok    $want $2 $4"
  else
    echo "FAIL  want $want got $got: $2 $4 ${err:+($err)}"
    failed=1
  fi
}

printf '%s\n' '--- a/backend/migrations/002.sql' '+++ b/backend/migrations/002.sql' '@@ -0,0 +1 @@' '+x' >"$tmp/p.patch"
printf '%s\n' '--- a/frontend/src/a.ts' '+++ b/frontend/src/a.ts' '@@ -0,0 +1 @@' '+x' >"$tmp/q.patch"

check 2 Write file_path /repo/backend/internal/core/adapters/postgres/messages.go
check 2 Edit file_path backend/internal/core/adapters/redis/receipts.go
check 2 Edit file_path /repo/.claude/worktrees/x/backend/internal/cs/adapters/redis/pub.go
check 2 MultiEdit file_path backend/internal/core/adapters/postgres/cursors.go
check 2 NotebookEdit notebook_path backend/migrations/n.ipynb
check 2 Write file_path backend/migrations/002_x.sql
check 0 Edit file_path backend/internal/core/adapters/http/chat/handler.go
check 0 Edit file_path backend/internal/core/adapters/postgresx/a.go
check 0 Write file_path docs/migrations.md

check 2 Bash command 'echo x > backend/migrations/002.sql'
check 2 Bash command 'echo x >> backend/internal/core/adapters/redis/a.go'
check 2 Bash command "sed -i '' 's/a/b/' backend/internal/core/adapters/postgres/cursors.go"
check 2 Bash command 'rm backend/migrations/001_init.sql'
check 2 Bash command 'mv /tmp/a.go backend/internal/cs/adapters/redis/a.go'
check 2 Bash command 'tee backend/migrations/002.sql < /tmp/x'
check 2 Bash command 'git checkout -- backend/migrations/001_init.sql'
check 2 Bash command "git apply $tmp/p.patch"
check 0 Bash command "git apply $tmp/q.patch"
check 0 Bash command 'cat backend/migrations/001_init.sql'
check 0 Bash command 'grep -n GREATEST backend/internal/core/adapters/postgres/cursors.go > /tmp/out'
check 0 Bash command 'cd backend && go test ./internal/core/adapters/postgres/...'
check 0 Read file_path backend/migrations/001_init.sql

exit $failed
