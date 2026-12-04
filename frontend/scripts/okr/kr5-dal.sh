#!/usr/bin/env bash
# KR5, DAL: conformance (vitest contract + IndexedDB in Chromium, no server) and no long task while the DAL writes (web and desktop,
# on the live stack: a real core/CS/account service, real members, real SEND and REACT frames).
set -euo pipefail
source "$(dirname "$0")/common.sh"
okr_build
pnpm vitest run tests/contract --reporter=json --outputFile=.run/okr-b/vitest-contract.json
PLAYWRIGHT_JSON_OUTPUT_NAME=.run/okr-b/idb.json pnpm test:idb-browser --reporter=json
okr_live tests/e2e/reaction/live-dal-longtask.spec.ts
node --experimental-strip-types scripts/okr-b-record.mjs
