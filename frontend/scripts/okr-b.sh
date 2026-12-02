#!/usr/bin/env bash
# OKR harness, part B: criterion 4 (O2O) and criterion 5 (DAL). Run from frontend/ or anywhere.
#   bash scripts/okr-b.sh build   private copy of the web client (.run/okr-b/web-client), so another runner's `pnpm web:build` cannot change it
#   bash scripts/okr-b.sh dal     conformance (vitest contract + IndexedDB in Chromium) and no-longtask-during-writes (web, and desktop when built)
#   bash scripts/okr-b.sh o2o     the live O2O specs on the isolated live stack (starts it, runs them, stops it). ONE live runner at a time!
#   bash scripts/okr-b.sh fake    the O2O specs on the protocol-v10 fake server (develop them; records nothing: KR1_DIR points to a scratch dir)
#   bash scripts/okr-b.sh report  prints the KR1 summary
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
cd "$APP"
mkdir -p .run/okr-b
case ${1:-} in
  build)
    pnpm exec vite build --config vite.browser.config.ts --outDir "$APP/.run/okr-b/web-client" --emptyOutDir
    ;;
  dal)
    bash "$APP/scripts/okr-b.sh" build
    pnpm vitest run tests/contract --reporter=json --outputFile=.run/okr-b/vitest-contract.json
    PLAYWRIGHT_JSON_OUTPUT_NAME=.run/okr-b/idb.json pnpm test:idb-browser --reporter=json
    pnpm exec playwright test tests/e2e/reaction/live-dal-longtask.spec.ts
    node --experimental-strip-types scripts/okr-b-record.mjs
    ;;
  o2o)
    bash "$APP/scripts/okr-b.sh" build
    bash scripts/test-live.sh up
    trap 'bash "$APP/scripts/test-live.sh" down' EXIT
    bash scripts/test-live.sh ui tests/e2e/reaction/live-o2o-catchup.spec.ts tests/e2e/reaction/live-o2o-offline-taps.spec.ts
    ;;
  fake)
    KR1_DIR=.run/okr-b/scratch OKR_O2O_FAKE=1 pnpm exec playwright test tests/e2e/reaction/live-o2o-catchup.spec.ts tests/e2e/reaction/live-o2o-offline-taps.spec.ts
    ;;
  report)
    node --experimental-strip-types tests/helpers/reaction/report.ts
    ;;
  *) echo 'usage: bash scripts/okr-b.sh build|dal|o2o|fake|report' >&2; exit 2 ;;
esac
