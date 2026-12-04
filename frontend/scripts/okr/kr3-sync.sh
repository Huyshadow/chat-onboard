#!/usr/bin/env bash
# KR3, multi-device sync: four devices tap at once; lost, doubled, wrong-mine, screen differences, p95 convergence. Live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_live tests/e2e/reaction/live-sync.spec.ts
