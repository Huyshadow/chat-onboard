#!/usr/bin/env bash
# KR2, spam: 20 taps a second for 10 s on one message (requests per second, taps counted, fps). Live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_live tests/e2e/reaction/live-spam.spec.ts
