#!/usr/bin/env bash
# KR5, DAL: conformance (vitest contract + IndexedDB in Chromium) and no long task while the DAL writes. No live stack.
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_build
pnpm vitest run tests/contract --reporter=json --outputFile=.run/okr-b/vitest-contract.json
PLAYWRIGHT_JSON_OUTPUT_NAME=.run/okr-b/idb.json pnpm test:idb-browser --reporter=json
pnpm exec playwright test tests/e2e/reaction/live-dal-longtask.spec.ts
node --experimental-strip-types scripts/okr-b-record.mjs
