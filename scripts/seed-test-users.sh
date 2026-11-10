#!/usr/bin/env bash
# Seed COUNT (default 1000) test accounts so login and New chat can be tried against a big directory.
#   ./scripts/seed-test-users.sh [count]
# Needs the stack from ./run.sh (Postgres up, backend/bin/chat built). Safe to run again: accounts that
# exist are skipped, and the passwords already written to the CSV are reused.
#
# Output: backend/.run/test-users.csv (git-ignored, mode 600) with the columns login,display,password.
# Each account has its own random password. Passwords are never printed, only written to that file.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$ROOT/.tools/bin:$ROOT/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
COUNT=${1:-1000}
CSV="$ROOT/backend/.run/test-users.csv"
CHAT="$ROOT/backend/bin/chat"
[[ $COUNT =~ ^[0-9]+$ && $COUNT -ge 1 && $COUNT -le 9999 ]] || { echo 'count must be 1-9999' >&2; exit 2; }
[[ -x $CHAT ]] || { echo 'backend/bin/chat is missing. Run ./run.sh first.' >&2; exit 1; }
command -v openssl >/dev/null || { echo 'Missing openssl.' >&2; exit 1; }
# chat reads its Postgres/Redis settings from the environment; backend/.env is where run.sh keeps them.
if [[ -f $ROOT/backend/.env ]]; then set -a; source "$ROOT/backend/.env"; set +a; fi

FIRST=(Anna Ben Chloe Dan Eva Finn Grace Hugo Iris Jack Kara Liam Maya Noah Olivia Paul Quinn Rosa Sam Tara
       Uma Victor Wendy Xavier Yara Zane Amber Blake Cora Dean Elsa Felix Gina Hank Ines Jon Kira Leo Mia Nico)
LAST=(Adams Baker Clark Davis Evans Foster Green Hayes Irwin Jones Kim Lopez Moore Nolan Owens Price Reed
      Stone Tran Underwood Vega Walsh Young Zhang Nguyen)

mkdir -p "$(dirname "$CSV")"
touch "$CSV"; chmod 600 "$CSV"
[[ -s $CSV ]] || printf 'login,display,password\n' >"$CSV"

created=0 existed=0
for ((i = 1; i <= COUNT; i++)); do
  login=$(printf 'tester%04d' "$i")
  display="${FIRST[$(((i - 1) % ${#FIRST[@]}))]} ${LAST[$(((i - 1) / ${#FIRST[@]} % ${#LAST[@]}))]}"
  row=$(grep "^$login," "$CSV" || true)
  if [[ -n $row ]]; then
    password=${row##*,}
  else
    password=$(openssl rand -base64 18 | tr -d '/+=\n' | cut -c1-16)
    printf '%s,%s,%s\n' "$login" "$display" "$password" >>"$CSV"
  fi
  if out=$(printf '%s\n' "$password" | "$CHAT" user add "$login" --display "$display" --password-stdin 2>&1); then
    created=$((created + 1))
  elif [[ $out == *'already exists'* ]]; then
    existed=$((existed + 1))
  else
    echo "Could not add $login: $out" >&2
    exit 1
  fi
  if ((i % 100 == 0)); then echo "  $i/$COUNT"; fi
done
echo "Seeded $COUNT test accounts ($created new, $existed already there)."
echo "Names and passwords: backend/.run/test-users.csv (mode 600; read it locally, do not paste it)."
