// Records the two criterion-5 (DAL) checks of the OKR harness from what the runs left behind. Run by scripts/okr-b.sh dal.
//   conformance                 .run/okr-b/vitest-contract.json (vitest --reporter=json) and .run/okr-b/idb.json (playwright --reporter=json)
//   no-longtask-during-writes   .run/kr1/dal--no-longtask-during-writes-{web,desktop}.json (written by live-dal-longtask.spec.ts)
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordCheck } from '../tests/helpers/reaction/report.ts';

const dir = process.env.KR1_DIR ?? '.run/kr1';
const read = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);

const v = read('.run/okr-b/vitest-contract.json');
const idb = read('.run/okr-b/idb.json');
if (v && idb) {
  const files = v.testResults.length;
  const vPass = v.numPassedTests, vFail = v.numFailedTests, vSkip = v.numPendingTests + (v.numTodoTests ?? 0), vTotal = v.numTotalTests;
  const iPass = idb.stats.expected, iFail = idb.stats.unexpected, iSkip = idb.stats.skipped;
  // The browser spec asserts all 47 chat-persistence cases ran on Chromium IndexedDB; one passing test means 47/47.
  const ok = vFail === 0 && vSkip === 0 && vPass === vTotal && vTotal > 0 && iFail === 0 && iSkip === 0 && iPass === 1;
  recordCheck({
    row: 'dal', name: 'conformance', tier: 'vitest',
    measured: `pnpm vitest run tests/contract: ${files} files, ${vPass}/${vTotal} tests passed, ${vFail} failed, ${vSkip} skipped (the chat-persistence cases run on SQLite, fake-indexeddb and the desktop DAL link); `
      + `pnpm test:idb-browser: ${iPass} test passed, ${iFail} failed, ${iSkip} skipped (it asserts all 47 chat-persistence cases pass on real Chromium IndexedDB)`,
    threshold: 'every case passes on every adapter (SQLite, IndexedDB), no skips',
    status: ok ? 'pass' : 'fail',
  });
} else {
  console.error('conformance: missing .run/okr-b/vitest-contract.json or idb.json (run scripts/okr-b.sh dal)');
}

const web = read(join(dir, 'dal--no-longtask-during-writes-web.json'));
const desktop = read(join(dir, 'dal--no-longtask-during-writes-desktop.json'));
if (web) {
  const any = [web, desktop].filter(Boolean);
  const status = any.some((c) => c.status === 'fail') ? 'fail' : 'pass';
  recordCheck({
    row: 'dal', name: 'no-longtask-during-writes', tier: 'playwright',
    measured: `WEB: ${web.measured} || DESKTOP: ${desktop ? desktop.measured : 'not measured in this run (no desktop build, or DAL_DESKTOP=0)'}`,
    threshold: web.threshold.replace(/ \(web\)$/, ''),
    status,
  });
} else {
  console.error('no-longtask-during-writes: no web result (run the dal spec)');
}
