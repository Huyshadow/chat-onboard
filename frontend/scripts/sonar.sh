#!/usr/bin/env bash
# SonarQube on this machine: `pnpm sonar` starts SonarQube Community in Docker (kept between runs), scans src/ and prints the open
# issues by severity; `pnpm sonar:down` stops it. Coverage is sent when coverage/lcov.info exists (`pnpm vitest run --coverage`).
# The admin password is made on the first run and kept in .run/sonar/admin.pw (gitignored); the dashboard is http://localhost:9000.
# SONAR_GATE=1 exits non-zero when any Blocker or Critical is open.
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
NAME=chat-onboard-sonar
NET=chat-onboard-sonar
PORT=${SONAR_PORT:-9000}
URL="http://localhost:$PORT"
KEY=chat-onboard-frontend
STATE="$APP/.run/sonar"
mkdir -p "$STATE"

if [[ ${1:-} == down ]]; then
  docker rm -f "$NAME" >/dev/null 2>&1 && echo "sonar: stopped" || echo "sonar: not running"
  exit 0
fi

docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "sonar: starting SonarQube on $URL"
  docker run -d --name "$NAME" --network "$NET" -p "$PORT:9000" -e SONAR_ES_BOOTSTRAP_CHECKS_DISABLE=true \
    -v chat-onboard-sonar-data:/opt/sonarqube/data sonarqube:community >/dev/null
fi
status=
for _ in $(seq 1 90); do
  # Refused or reset connections while it boots: keep waiting.
  status=$(curl -s "$URL/api/system/status" 2>/dev/null | sed -n 's/.*"status":"\([A-Z_]*\)".*/\1/p' || true)
  [[ $status == UP ]] && break
  sleep 2
done
[[ $status == UP ]] || { echo "sonar: SonarQube did not come up (status: ${status:-none})" >&2; exit 1; }

# The first run swaps the default admin/admin for a generated password; later runs read it back.
pw_file="$STATE/admin.pw"
login_ok() { curl -s -u "admin:$1" "$URL/api/authentication/validate" | grep -q '"valid":true'; }
if [[ -f $pw_file ]] && login_ok "$(cat "$pw_file")"; then
  pw=$(cat "$pw_file")
else
  pw="Sq$(openssl rand -hex 10)!a"
  code=$(curl -s -o /dev/null -w '%{http_code}' -u admin:admin -X POST "$URL/api/users/change_password" \
    --data-urlencode login=admin --data-urlencode previousPassword=admin --data-urlencode "password=$pw")
  [[ $code == 204 ]] || { echo "sonar: cannot log in as admin; run 'pnpm sonar:down' and 'docker volume rm chat-onboard-sonar-data'" >&2; exit 1; }
  umask 077; printf '%s' "$pw" > "$pw_file"
fi
token=$(curl -s -u "admin:$pw" -X POST "$URL/api/user_tokens/generate" -d "name=scan-$(date +%s)" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[[ -n $token ]] || { echo "sonar: no scan token" >&2; exit 1; }

lcov=-Dsonar.javascript.lcov.reportPaths=
coverage="no coverage (run 'pnpm vitest run --coverage' first to send it)"
if [[ -f $APP/coverage/lcov.info ]]; then
  lcov=-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info
  coverage="with coverage/lcov.info"
fi
echo "sonar: scanning src/, $coverage; a few minutes"
rm -f "$STATE/scannerwork/report-task.txt"
if ! docker run --rm --network "$NET" -e SONAR_HOST_URL="http://$NAME:9000" -e SONAR_TOKEN="$token" -v "$APP:/usr/src" \
  sonarsource/sonar-scanner-cli -Dsonar.projectKey="$KEY" -Dsonar.projectName="chat-onboard frontend" \
  -Dsonar.sources=src -Dsonar.exclusions='**/*.test.ts,**/*.test.tsx' -Dsonar.scm.disabled=true \
  -Dsonar.working.directory=.run/sonar/scannerwork "$lcov" > "$STATE/scan.log" 2>&1; then
  grep -E 'ERROR' "$STATE/scan.log" | tail -5 >&2
  echo "sonar: the scan failed, full log in .run/sonar/scan.log" >&2
  exit 1
fi

# The server files the report a few seconds after the scan; wait for it before reading the counts.
task=$(sed -n 's/^ceTaskId=//p' "$APP/.run/sonar/scannerwork/report-task.txt")
for _ in $(seq 1 60); do
  ce=$(curl -s -u "admin:$pw" "$URL/api/ce/task?id=$task" | sed -n 's/.*"status":"\([A-Z_]*\)".*/\1/p')
  [[ $ce == SUCCESS || $ce == FAILED || $ce == CANCELED ]] && break
  sleep 2
done
[[ $ce == SUCCESS ]] || { echo "sonar: report processing $ce" >&2; exit 1; }

curl -s -u "admin:$pw" "$URL/api/issues/search?componentKeys=$KEY&issueStatuses=OPEN,CONFIRMED&facets=severities&ps=100" |
  node -e '
    const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const by = Object.fromEntries(d.facets[0].values.map((v) => [v.val, v.count]));
    const order = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
    console.log(`sonar: ${d.total} open issues: ` + order.map((s) => `${s.toLowerCase()} ${by[s] ?? 0}`).join(", "));
    for (const i of d.issues.filter((i) => i.severity === "BLOCKER" || i.severity === "CRITICAL"))
      console.log(`  ${i.severity} ${i.component.split(":")[1]}:${i.line ?? "-"} ${i.message} (${i.rule})`);
    process.exitCode = process.env.SONAR_GATE === "1" && (by.BLOCKER || by.CRITICAL) ? 1 : 0;
  '
echo "sonar: $URL/dashboard?id=$KEY (admin password in .run/sonar/admin.pw)"
