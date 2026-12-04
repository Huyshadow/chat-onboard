#!/usr/bin/env bash
# KR1, animation under noise: fps and long tasks while other devices flood the conversation. Live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_live tests/e2e/reaction/live-animation-noise.spec.ts
