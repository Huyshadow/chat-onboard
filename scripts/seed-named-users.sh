#!/usr/bin/env bash
# Seed COUNT (default 1000) accounts whose login is a plain first name: alice, bob, carol, ... then
# alice2, bob2, ... once the name list runs out. Run it again after wiping the Docker volumes.
#   ./scripts/seed-named-users.sh [count]
# Needs the stack from ./run.sh (Postgres up, backend/bin/chat built). Every account signs in with
# CHAT_DEMO_PASSWORD from backend/.env, like the demo accounts. Safe to run again: an account that
# already exists is reset to CHAT_DEMO_PASSWORD (the same reset run.sh does for alice, bob and carol).
#
# Output: backend/.run/named-users.csv (git-ignored) with the columns login,display.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
COUNT=${1:-1000}
CSV="$ROOT/backend/.run/named-users.csv"
CHAT="$ROOT/backend/bin/chat"
[[ $COUNT =~ ^[0-9]+$ && $COUNT -ge 1 && $COUNT -le 9999 ]] || { echo 'count must be 1-9999' >&2; exit 2; }
[[ -x $CHAT ]] || { echo 'backend/bin/chat is missing. Run ./run.sh first.' >&2; exit 1; }
# chat reads its Postgres/Redis settings from the environment; backend/.env is where run.sh keeps them.
if [[ -f $ROOT/backend/.env ]]; then set -a; source "$ROOT/backend/.env"; set +a; fi
[[ -n ${CHAT_DEMO_PASSWORD:-} ]] || { echo 'CHAT_DEMO_PASSWORD is not set in backend/.env. Run ./run.sh first.' >&2; exit 1; }

NAMES=(alice bob carol dave eve frank grace heidi ivan judy kevin laura mallory nina oscar peggy quinn
       rupert sybil trent ursula victor walter xena yvonne zach anna ben chloe dan emma finn gina hugo
       iris jack kara liam maya noah olivia paul rosa sam tara uma wendy xavier yara zane amber blake
       cora dean elsa felix hank ines jon kira leo mia nico owen penny ray sara tom vera will zoe adam
       bella carl daisy eric fiona george holly isaac jade kyle lily mark nora otto piper ryan stella
       ted una vince willa abby brad cindy derek ella fred)

user_add() { printf '%s\n' "$CHAT_DEMO_PASSWORD" | "$CHAT" user add "$1" --display "$2" --password-stdin 2>&1; }

mkdir -p "$(dirname "$CSV")"
printf 'login,display\n' >"$CSV"

created=0 reset=0
for ((i = 0; i < COUNT; i++)); do
  name=${NAMES[$((i % ${#NAMES[@]}))]}
  round=$((i / ${#NAMES[@]} + 1))
  cap="$(printf '%s' "${name:0:1}" | tr a-z A-Z)${name:1}" # macOS bash 3.2 has no ${name^}
  login=$name display=$cap
  if ((round > 1)); then login="$name$round" display="$cap $round"; fi
  printf '%s,%s\n' "$login" "$display" >>"$CSV"
  if out=$(user_add "$login" "$display"); then
    created=$((created + 1))
  elif [[ $out == *'already exists'* ]]; then
    (cd "$ROOT/backend" && docker compose exec -T postgres psql -U chat -d chat -q \
      -c "UPDATE users SET login_name_norm = NULL, password_hash = NULL WHERE user_id = '$login'" >/dev/null)
    out=$(user_add "$login" "$display") || { echo "Could not reset $login: $out" >&2; exit 1; }
    reset=$((reset + 1))
  else
    echo "Could not add $login: $out" >&2
    exit 1
  fi
  if (((i + 1) % 100 == 0)); then echo "  $((i + 1))/$COUNT"; fi
done
echo "Seeded $COUNT named accounts ($created new, $reset reset). Password: CHAT_DEMO_PASSWORD in backend/.env."
echo "Logins: backend/.run/named-users.csv"
