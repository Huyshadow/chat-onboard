#!/usr/bin/env bash
set -euo pipefail

full=false
if [[ ${1:-} == --full ]]; then full=true; shift; fi
label=${1:?usage: ca-gate.sh [--full] label [packages...]}
shift
if $full; then
  [[ $# == 0 ]] || { echo 'full gate does not accept packages' >&2; exit 1; }
  set -- ./...
else
  [[ $# -gt 0 ]] || { echo 'task gate requires packages' >&2; exit 1; }
fi
for var in CHAT_PG CHAT_REDIS CHAT_TEST_DB CHAT_TEST_REDIS_DB; do
  [[ -n ${!var:-} ]] || { echo "missing $var" >&2; exit 1; }
done
[[ $CHAT_TEST_DB == chat_ca_verify && $CHAT_TEST_REDIS_DB == 12 ]] || { echo 'wrong test databases' >&2; exit 1; }
mkdir -p .run/ca
unformatted=$(gofmt -l cmd internal)
[[ -z $unformatted ]] || { printf 'unformatted files:\n%s\n' "$unformatted" >&2; exit 1; }
go vet ./...
go build -o bin/chat ./cmd/chat
go test -p 1 -race -count=1 ./internal/architecture
log=".run/ca/${label}.json"
if ! go test -p 1 -race -count=1 -json "$@" > "$log"; then
  echo "test command failed: $log" >&2
  exit 1
fi
python3 - "$log" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    events = [json.loads(line) for line in source]
failed = [e for e in events if e['Action'] == 'fail']
skipped = [e for e in events if e['Action'] == 'skip' and 'Test' in e]
if failed or skipped:
    for event in failed + skipped:
        print(f"{event['Action']}: {event.get('Package')} {event.get('Test', '')}", file=sys.stderr)
    sys.exit(1)
PY
if $full; then
  current=$(mktemp .run/ca/current.XXXXXX)
  trap 'rm -f "$current"' EXIT
  grep '"Action":"pass"' "$log" | grep -o '"Test":"[^"]*"' | sort > "$current"
  missing=$(comm -23 docs/qa/fixtures/clean-architecture/test-names.baseline "$current")
  [[ -z $missing ]] || { printf 'missing test names:\n%s\n' "$missing" >&2; exit 1; }
fi
passes=$(python3 - "$log" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    print(sum(1 for line in source if (event := json.loads(line)).get('Action') == 'pass' and 'Test' in event))
PY
)
printf 'GATE %s OK pass=%s\n' "$label" "$passes"
