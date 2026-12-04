#!/usr/bin/env bash
# KR2, spam: 20 taps a second for 10 s on one message (requests per second, taps counted, fps), then 60 a second for 4 s
# to run the device bucket dry (RATE_LIMITED, the wait honoured, every tap counted once). Live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_live tests/e2e/reaction/live-spam.spec.ts tests/e2e/reaction/live-ratelimit.spec.ts
