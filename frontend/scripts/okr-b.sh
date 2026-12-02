#!/usr/bin/env bash
# OKR harness, part B: criterion 4 (O2O) and criterion 5 (DAL). Run from frontend/ or anywhere.
# dal/o2o/fake now delegate to scripts/okr/kr5-dal.sh and kr4-o2o.sh; each KR has its own file there (all.sh runs KR1..KR5).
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
  dal) bash "$APP/scripts/okr/kr5-dal.sh" ;;
  o2o) bash "$APP/scripts/okr/kr4-o2o.sh" live ;;
  fake) bash "$APP/scripts/okr/kr4-o2o.sh" fake ;;
  report)
    node --experimental-strip-types tests/helpers/reaction/report.ts
    ;;
  *) echo 'usage: bash scripts/okr-b.sh build|dal|o2o|fake|report' >&2; exit 2 ;;
esac
