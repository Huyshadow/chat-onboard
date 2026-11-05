#!/usr/bin/env bash
# KR1 report: runs the unit/stress and Playwright tiers, then summarizes. Run via `pnpm kr1` from frontend/.
# No `set -e`: both tiers must run even when the first fails.
set -u
cd "$(dirname "$0")/.."

rm -rf .run/kr1

pnpm test:reaction
unit=$?
pnpm e2e:reaction
e2e=$?

node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/helpers/reaction/report.ts --out .run
report=$?

echo "test:reaction exit $unit, e2e:reaction exit $e2e, report exit $report"
if [ "$unit" -ne 0 ] || [ "$e2e" -ne 0 ] || [ "$report" -ne 0 ]; then exit 1; fi
