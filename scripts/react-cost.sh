#!/usr/bin/env bash
# Server cost of one hot message: 49 members tap one message 20 times each (scripts/react-crowd.mjs, 980 taps) and this script
# measures what the server paid for it. Run it on two branches with the same stack and seed and compare the two reports:
#   bash scripts/react-cost.sh baseline      -> reports/react-cost-baseline.json
#   bash scripts/react-cost.sh react-log     -> reports/react-cost-react-log.json
# Needs the ./run.sh stack started with CHAT_LOG=debug (the core writes react.applied with db_ms at debug for an OK batch) and the
# named users from ./scripts/seed-named-users.sh. It changes no Postgres setting: pg_stat_statements is used only when it is
# already loaded, else the per-batch db_ms from the core logs is the source. Lock waits are sampled from pg_locks every 50 ms.
# psql goes through `docker compose exec` as run.sh does, so no connection string is printed.
set -euo pipefail
LABEL=${1:?usage: react-cost.sh <label>}
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OUT=$ROOT/reports/react-cost-$LABEL.json
TMP=$(mktemp -d)
trap 'kill "${SAMPLER:-}" 2>/dev/null || true; rm -rf "$TMP"' EXIT

psql_q() { (cd "$ROOT/backend" && docker compose exec -T postgres psql -U chat -d chat -qAt -c "$1"); }

has_pss=$(psql_q "SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements'" 2>/dev/null || echo 0)
[[ $has_pss == 1 ]] && psql_q "SELECT pg_stat_statements_reset()" >/dev/null
psql_q "SELECT coalesce(sum(n_tup_ins),0)||','||coalesce(sum(n_tup_upd),0) FROM pg_stat_user_tables WHERE relname IN ('react_ops','messages','message_reactions')" > "$TMP/tup0"

# Core CPU (all core processes, seconds) before the run.
core_cpu() { ps -axo time=,command= | awk '/bin\/chat core/ && !/awk/ {split($1,t,":"); s=0; for(i=1;i<=length(t);i++) s=s*60+t[i]; sum+=s} END {printf "%.2f", sum+0}'; }
cpu0=$(core_cpu)

# Lock-wait sampler: one line per sample with the number of ungranted locks.
( while :; do psql_q "SELECT count(*) FROM pg_locks WHERE NOT granted" 2>/dev/null || echo 0; sleep 0.05; done ) > "$TMP/locks" &
SAMPLER=$!

start_ms=$(node -e 'console.log(Date.now())')
summary=$(cd "$ROOT" && CONV=${CONV:-3} SERVER_ID=${SERVER_ID:-1} MEMBERS=${MEMBERS:-49} TAPS=${TAPS:-20} CHAT_ENV_FILE=${CHAT_ENV_FILE:-$ROOT/../../../backend/.env} node scripts/react-crowd.mjs | tail -1)
end_ms=$(node -e 'console.log(Date.now())')
kill "$SAMPLER" 2>/dev/null || true; SAMPLER=

cpu1=$(core_cpu)
psql_q "SELECT coalesce(sum(n_tup_ins),0)||','||coalesce(sum(n_tup_upd),0) FROM pg_stat_user_tables WHERE relname IN ('react_ops','messages','message_reactions')" > "$TMP/tup1"
pss_ms=null
[[ $has_pss == 1 ]] && pss_ms=$(psql_q "SELECT round(coalesce(sum(total_exec_time),0)::numeric,1) FROM pg_stat_statements WHERE query ILIKE '%react%' OR query ILIKE '%messages%'")

# db_ms of every react.applied line written during the run (core logs, JSON or key=value).
cat "$ROOT"/backend/.run/core-*.log 2>/dev/null | node -e '
  const [start, end] = process.argv.slice(1).map(Number);
  const ms = [];
  for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
    if (!line.includes("react.applied")) continue;
    let at, db;
    try { const o = JSON.parse(line); at = Date.parse(o.time); db = Number(o.db_ms); }
    catch { at = Date.parse((line.match(/time=(\S+)/) || [])[1]); db = Number((line.match(/db_ms=(\d+)/) || [])[1]); }
    if (at >= start && at <= end + 2000 && Number.isFinite(db)) ms.push(db);
  }
  console.log(JSON.stringify(ms));
' "$start_ms" "$end_ms" > "$TMP/dbms"

node -e '
  const fs = require("fs");
  const [label, out, tmp, summary, cpu0, cpu1, pss, hasPss, start, end] = process.argv.slice(1);
  const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : null;
  const db = JSON.parse(fs.readFileSync(tmp + "/dbms", "utf8")).sort((a, b) => a - b);
  const locks = fs.readFileSync(tmp + "/locks", "utf8").split("\n").filter(Boolean).map(Number);
  const [i0, u0] = fs.readFileSync(tmp + "/tup0", "utf8").trim().split(",").map(Number);
  const [i1, u1] = fs.readFileSync(tmp + "/tup1", "utf8").trim().split(",").map(Number);
  let crowd = {}; try { crowd = JSON.parse(summary); } catch { crowd = { raw: summary }; }
  const taps = crowd.taps ?? crowd.sent ?? null;
  const sum = db.reduce((s, x) => s + x, 0);
  const report = {
    label, at: new Date().toISOString(), wall_ms: Number(end) - Number(start), crowd,
    tx_ms: { batches: db.length, p50: pct(db, 0.5), p95: pct(db, 0.95), max: db.at(-1) ?? null, sum },
    db_ms_per_tap: taps ? +(sum / taps).toFixed(3) : null,
    pg_stat_statements_ms: hasPss === "1" ? Number(pss) : null,
    rows: { inserted: i1 - i0, updated: u1 - u0 },
    lock_waits: { samples: locks.length, samples_waiting: locks.filter((n) => n > 0).length, max_waiting: Math.max(0, ...locks) },
    core_cpu_s: +(Number(cpu1) - Number(cpu0)).toFixed(2),
    source: hasPss === "1" ? "pg_stat_statements+core-log" : "core-log",
  };
  fs.mkdirSync(require("path").dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
' "$LABEL" "$OUT" "$TMP" "$summary" "$cpu0" "$cpu1" "$pss_ms" "$has_pss" "$start_ms" "$end_ms"
