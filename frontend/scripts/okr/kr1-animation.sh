#!/usr/bin/env bash
# KR1, animation under load: fps and long tasks while other devices flood the conversation with messages (window A), then with
# reactions on the viewer's own messages (window B, the reaction storm). Live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_live tests/e2e/reaction/live-animation-noise.spec.ts
