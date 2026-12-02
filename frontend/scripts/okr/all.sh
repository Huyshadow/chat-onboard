#!/usr/bin/env bash
# KR1..KR5 one after another, then the KR report. The live KRs share one stack, so they never overlap.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/common.sh"
trap 'bash "$APP/scripts/test-live.sh" down; okr_observe_stop' EXIT
export OKR_KEEP_STACK=1
for kr in kr1-animation kr2-spam kr3-sync kr4-o2o; do bash "$here/$kr.sh"; done
bash "$here/kr5-dal.sh"
node --experimental-strip-types tests/helpers/reaction/report.ts
