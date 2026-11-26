#!/usr/bin/env bash
# PreToolUse hook: refuse edits to the Postgres/Redis access code and migrations. The owner
# reviews and applies those changes, so a session writes a proposal instead. Bash is checked by
# pattern (redirects, in-place edits, file moves, patches): it stops accidents, not intent.
set -u

msg='Postgres/Redis access is owner-reviewed: write the proposed change into a doc and ping the user instead.'
dirs='backend/(internal/core/adapters/(postgres|redis)|internal/cs/adapters/redis|migrations)'
q="[\"']"
path_re="(^|[/[:space:]=]|$q)$dirs(/|[[:space:]]|$q|\$)"

block() { echo "Blocked: $msg" >&2; exit 2; }

input=$(cat)
tool=$(printf '%s' "$input" | jq -r '.tool_name // ""')

# Owner-granted exception (25 Nov 2026): the v2 device-queue sync stack is built in this worktree,
# and the owner reviews its DB changes in the stacked PRs. Only paths inside it, or shell commands
# run from it that name no path outside it, are let through.
v2='/.claude/worktrees/onboard-v2/'
case "$tool" in
  Write|Edit|MultiEdit|NotebookEdit)
    target=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.notebook_path // ""')
    case "$target" in *"$v2"*) exit 0 ;; esac
    ;;
  Bash)
    cwd=$(printf '%s' "$input" | jq -r '.cwd // ""')
    cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
    case "$cwd/" in
      *"$v2"*)
        # Any absolute path the command names must be inside the worktree too.
        if ! printf '%s' "$cmd" | grep -Eo '/Users/[^[:space:];|&<>"'"'"']*' | grep -vq "$v2"; then exit 0; fi
        ;;
    esac
    ;;
esac

case "$tool" in
  Write|Edit|MultiEdit|NotebookEdit)
    target=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.notebook_path // ""')
    printf '%s' "$target" | grep -Eq "(^|/)$dirs(/|\$)" && block
    ;;
  Bash)
    cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
    # Writing into a guarded file by redirect.
    printf '%s' "$cmd" | grep -Eq ">>?[[:space:]]*$q?([^[:space:];|&<>]*/)?$dirs(/|\$)" && block
    # A writing command that names a guarded path.
    if printf '%s' "$cmd" | grep -Eq "$path_re" &&
      printf '%s' "$cmd" | grep -Eq "(^|[;&|(\`[:space:]])(sed[[:space:]][^;&|]*-i|perl[[:space:]]+-[a-zA-Z]*i|tee|rm|mv|cp|truncate|patch|git[[:space:]]+(checkout|restore|mv|rm))([[:space:]]|\$)"; then
      block
    fi
    # A patch whose file list touches a guarded folder.
    if printf '%s' "$cmd" | grep -Eq "(^|[;&|(\`[:space:]])(git[[:space:]]+apply|patch)([[:space:]]|\$)"; then
      set -f # split the command into words without expanding globs in it
      for word in $cmd; do
        word=${word//[\"\']/}
        [ -f "$word" ] && grep -Eq "^(\+\+\+|---) ([ab]/)?$dirs/" "$word" && block
      done
    fi
    ;;
esac
exit 0
