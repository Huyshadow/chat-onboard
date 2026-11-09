#!/usr/bin/env bash
# PreToolUse hook: refuse Write/Edit content that contains a literal connection string,
# so DLP-triggering text never lands in plan files or the conversation context.
set -u

content=$(jq -r '.tool_input.content // .tool_input.new_string // ""')

if printf '%s' "$content" | grep -Eiq '(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|redis|amqps?)://[^[:space:]"'"'"']+'; then
  echo "Blocked: literal connection string. Reference an env var such as \$DATABASE_URL instead." >&2
  exit 2
fi
exit 0
