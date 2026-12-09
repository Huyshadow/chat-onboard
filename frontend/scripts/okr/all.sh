#!/usr/bin/env bash
# KR1..KR5 one after another, then the KR report and its HTML page (.run/okr-runs/<id>/report.html, latest at .run/okr-report.html). The live KRs share one stack, so they never overlap.
# A KR that fails does not stop the run: every KR runs, the KR table and the ledger line always print, and the script
# exits non-zero when any KR script or the report failed (the failing KRs are named on stderr).
# OKR_KRS="kr1-animation kr3-sync" runs only those (the report then names the KRs that did not run as missing).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/common.sh"
trap 'bash "$APP/scripts/test-live.sh" down; okr_observe_stop' EXIT
export OKR_KEEP_STACK=1
echo "okr: client $OKR_CLIENT, react format $OKR_REACT_FORMAT, run $OKR_RUN_ID"
krs=(${OKR_KRS:-kr1-animation kr2-spam kr3-sync kr4-o2o kr5-dal})
# What the HTML report says about the run (scripts/okr/report-html.mjs).
node -e '
  const [file, client, format, renderer, krs, command] = process.argv.slice(1);
  require("fs").writeFileSync(file, JSON.stringify({ client, format, ...(renderer && { renderer }), krs: krs.split(" "), command, startedAt: Date.now() }) + "\n");
' ".run/okr-runs/$OKR_RUN_ID/meta.json" "$OKR_CLIENT" "$OKR_REACT_FORMAT" "${OKR_RENDERER:-}" "${krs[*]}" \
  "OKR_CLIENT=$OKR_CLIENT ${OKR_KRS:+OKR_KRS=\"$OKR_KRS\" }pnpm test:okr"
failed=()
for kr in "${krs[@]}"; do
  okr_mark "$kr" running
  rc=0
  bash "$here/$kr.sh" || rc=$?
  okr_mark "$kr" done "$rc"
  ((rc == 0)) || failed+=("$kr")
done
report_rc=0
node --experimental-strip-types tests/helpers/reaction/report.ts || report_rc=$?
# The HTML page of the run, also when a KR failed; a broken page does not fail the run (the KR table above is the verdict).
node scripts/okr/report-html.mjs "$OKR_RUN_ID" || echo "okr: the HTML report was not written" >&2
if ((${#failed[@]} > 0)); then
  echo "okr: KR scripts that failed: ${failed[*]}" >&2
fi
if ((${#failed[@]} > 0 || report_rc != 0)); then exit 1; fi
