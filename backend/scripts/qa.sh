#!/usr/bin/env bash
# The whole QA walk-through for backend + DeskFlow, in the order a release would be checked
# (docs/qa/QA-PLAN.md lists every case and which stage runs it). Each stage logs to
# .run/qa/<stage>.log; the summary at the end is also written to .run/qa/summary.txt.
#
#   scripts/qa.sh                 every stage
#   scripts/qa.sh sim chaos       only the named stages
#   QA_USERS=1000 QA_DESKFLOW=20  size of the simulated day (defaults shown)
#
# Stages, in order:
#   gate      go vet + go test -race on every package, with Kafka, the replica and etcd (no skips)
#   deskflow  DeskFlow: lint, typecheck, unit tests, stress
#   e2e       every README demo and Kafka drill against real processes, plus DeskFlow's live lab
#   live      DeskFlow's live lab against the demo cluster (protocol v1 interop)
#   sim       a day in the life of QA_USERS people (QA_DESKFLOW of them DeskFlow runtimes), healthy cluster
#   chaos     the same day with cs-2 and core-1 killed and restarted mid-peak
#   electron  DeskFlow's Electron e2e (opens windows; not in the default list)
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
DESKFLOW=${DESKFLOW_DIR:-$(cd .. && pwd)/deskflow}
OUT=.run/qa
mkdir -p "$OUT"
export ZALO_PG=postgres://zalo:zalo@localhost:55432/zalo ZALO_REDIS=localhost:56379
export ZALO_KAFKA=localhost:59092,localhost:59093,localhost:59094
export ZALO_PG_REPLICA=postgres://zalo:zalo@localhost:55433/zalo ZALO_ETCD=http://127.0.0.1:52379
USERS=${QA_USERS:-1000}
DF=${QA_DESKFLOW:-20}
stages=("$@")
if [[ ${#stages[@]} -eq 0 ]]; then stages=(gate deskflow e2e live sim chaos); fi
results=()

stage() { # stage <name> <command...>: run, log, record PASS/FAIL with the duration
  local name=$1; shift
  local start=$SECONDS
  echo "== $name: $*"
  if "$@" >"$OUT/$name.log" 2>&1; then
    results+=("PASS  $name  ($((SECONDS - start))s)  $OUT/$name.log")
  else
    results+=("FAIL  $name  ($((SECONDS - start))s)  $OUT/$name.log")
  fi
  echo "   ${results[${#results[@]}-1]}"
}

gate() {
  docker compose --profile kafka --profile replica --profile etcd up -d --wait
  go vet ./... && go test -p 1 -race -count=1 ./... 2>&1 | tee /dev/stderr | { ! grep -E '^(FAIL|--- SKIP)|SKIP:'; }
}
deskflow() { (cd "$DESKFLOW" && pnpm lint && pnpm typecheck && pnpm test && pnpm stress); }
e2e() { scripts/demo.sh down >/dev/null 2>&1; scripts/e2e.sh --fg; }
demo_up() { scripts/demo.sh status 2>/dev/null | grep "^cs-1 up" >/dev/null || scripts/demo.sh up || return; sleep 2; }
live() { demo_up && (cd "$DESKFLOW" && pnpm exec vitest run --config vitest.lab.config.ts tests/lab/zalo-live.lab.ts); }
sim() {
  demo_up && bin/zalo sim --users "$USERS" --deskflow "$DF" --deskflow-dir "$DESKFLOW" --out "$OUT/sim.json"
}
chaos() {
  demo_up && bin/zalo sim --users "$USERS" --deskflow "$DF" --deskflow-dir "$DESKFLOW" --out "$OUT/chaos.json" \
    --chaos "8s:kill cs-2,16s:start cs-2,30s:kill core-1,40s:start core-1" --max-log-errors 1000000
  local rc=$?
  scripts/demo.sh start cs-2 >/dev/null 2>&1; scripts/demo.sh start core-1 >/dev/null 2>&1
  return $rc
}
electron() { (cd "$DESKFLOW" && pnpm e2e); }

go build -o bin/zalo ./cmd/zalo || exit 1
for s in "${stages[@]}"; do
  case $s in
    gate|deskflow|e2e|live|sim|chaos|electron) stage "$s" "$s" ;;
    *) echo "unknown stage $s"; exit 2 ;;
  esac
done

{
  echo "QA $(date '+%Y-%m-%d %H:%M')  users=$USERS deskflow=$DF"
  printf '%s\n' "${results[@]}"
} | tee "$OUT/summary.txt"
! printf '%s\n' "${results[@]}" | grep -q '^FAIL'
