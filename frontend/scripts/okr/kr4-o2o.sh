#!/usr/bin/env bash
# KR4, O2O: catch-up after offline, no replay animation, own taps made offline. Usage: kr4-o2o.sh [live|fake]
#   live  (default)  the live stack
#   fake             the protocol-v11 fake server (develop the specs; records nothing: KR1_DIR points to a scratch dir)
set -euo pipefail
source "$(dirname "$0")/common.sh"
specs=(tests/e2e/reaction/live-o2o-catchup.spec.ts tests/e2e/reaction/live-o2o-offline-taps.spec.ts)
case ${1:-live} in
  live) okr_build; okr_live "${specs[@]}" ;;
  fake) KR1_DIR=.run/okr-b/scratch OKR_O2O_FAKE=1 pnpm exec playwright test "${specs[@]}" ;;
  *) echo 'usage: kr4-o2o.sh [live|fake]' >&2; exit 2 ;;
esac
