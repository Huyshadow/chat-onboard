# Verification record

> **Historical record.** The results below are from the date in the title and are not rerun. Some commands have since gone (`pnpm stress`, `pnpm kr1`). Current checks: `pnpm lint && pnpm typecheck && pnpm test`, `pnpm test:transport`, `pnpm e2e`, and the reaction OKRs in [verification-reaction.md](verification-reaction.md).

## Legacy cleanup follow-up — 2026-11-04

Verified on macOS arm64, Node 24.22.2, pnpm 10.33.0. Applied the supplied
`8a8a837` patch as `edd0b17`. Its new settings-write race test failed on the
old handler (Alice incorrectly started), then passed with the patch.

Branch review found an additional DAL publication race: DB link-up reconnects
windows before `open()` resolves, bypassing the handler's final generation
check. DAL publication now requires an accepted configuration generation.
Two composition/broker regression cases failed with Alice ports on the patched
code, then passed with the gate, including ordinary DB reconnects.

| Check | Actual result |
| --- | --- |
| `corepack pnpm lint` | Passed |
| `corepack pnpm typecheck` | Passed, all three configs |
| Startup/draft/broker/composition tests | 22 passed |
| `corepack pnpm test --maxWorkers=2` | 610 passed, 51 files |
| `corepack pnpm test:transport` | 33 passed |
| `corepack pnpm stress` | 61 passed |
| `corepack pnpm web:build` | Passed |
| Renderer Vite build to `.run/renderer-check` | Passed |
| `pnpm package` with Node 24 and local pnpm shim on PATH | Passed, unsigned macOS arm64 |
| ASAR inspection | 14 entries; neither `sqlite.html` nor `preload-sqlite` present |
| Standard Electron: `db.spec.ts`, `chat.spec.ts`, `web-chat.spec.ts`, `chat-patterns.spec.ts` | 20 passed, zero skips |
| `DESKFLOW_WEB_E2E_SERVER=localhost:7001` web-chat test | 1 passed, zero skips, standard Electron and Chromium |
| Native packaged real-backend smoke test | Sign-in, history, send/ACK, normal quit/relaunch, history and composer draft retention passed |
| Packaged Playwright fixture suites | 20 failed at launch; zero skips; details below |
| Packaged Playwright real-backend web-chat test | 1 failed at Electron launch, same debug-switch guard |
| CodeGraph sync/status; `git diff --check` | Passed; graph fresh |

The profile-relaunch test now passes under standard Electron. Its first run
preserved the SQLite history, outbox and draft but failed the composer draft
assertion: the test quit before the separate IndexedDB debounce committed.
The fixture now polls the actual IndexedDB transaction before quitting; all
SQLite, composer, upgrade, send and untouched-source-file assertions remain.
The suite also verifies sign-out, worker crashes, encrypted bodies, key reset,
offline sends through full app restart, and request-key reuse after delivery.

The first sandboxed unit run had six loopback `EPERM` failures; the permitted
rerun passed 608/608 before the two additional regressions. A later fully
concurrent run hit the existing upload-manager abort test's timing race
(`signal` undefined); its isolated rerun passed 16/16, and the final full suite
with two workers passed 610/610. Packaging initially failed fetching resources
inside the sandbox and passed with network/cache access.

Packaged Playwright injects `--inspect=0 --remote-debugging-port=0`; the existing
packaged startup guard deliberately exits with “refuses to start with debugging
switches”. No guard or fuse was weakened. Each requested packaged test failed
at this common launch boundary, before its behavior assertions:

| Spec | Failed test |
| --- | --- |
| chat | Sign-in, history, send and server restart |
| chat | Port reads/sends and recovery after chat crash |
| chat | Renderer crash reload |
| chat | Photo upload, inline display, range read and save |
| chat | Media resolution after chat kill |
| db | Supported SQLite profile history/outbox/draft relaunch |
| db | DB process lifecycle and sign-out |
| db | Reads after DB kill |
| db | Message listed once after DB restart |
| db | Reads and commands after chat kill |
| db | No plaintext message bodies |
| db | Lost-key reset |
| db | Isolation after identity switch |
| db | Brokered ports never reach page |
| web-chat | Browser/Electron ping-pong, refresh and bridge shutdown |
| chat-patterns | Monotonic IDs and request-key reuse |
| chat-patterns | Send stages and body-free logs |
| chat-patterns | Offline message survives chat-process crash |
| chat-patterns | Offline message survives full app restart |
| chat-patterns | Chat/DB brokered ports and replacement |

The native packaged check ran the unmodified artifact without debugging flags,
using disposable `/private/tmp/chat-legacy-packaged-20261104` and
`--use-mock-keychain`, as the Electron tests do. A launch using the actual
system keychain showed `keystore_unavailable`; real-keychain access remains
unverified. The native run logged `packaged:true`, message sequence 8 ACK, and
a distinct process on relaunch; UI inspection confirmed the message and draft.
The mock keychain does not verify OS keychain integration. The backend was
already running; no service was started, stopped, reset or migrated.

Local logs/artifacts are under ignored `.run/legacy-cleanup/mac-*.log`,
`mac-electron-results/`, `mac-packaged-results/`, `real-backend-results/` and
`real-backend-packaged-results/`. Packaged Playwright coverage remains open;
native smoke coverage and standard Electron tests are separate evidence.

For the later real-backend runs, see [Chat live verification](verification-live.md).

Verified on 2026-10-26 on macOS arm64, Node v24.14.1 and pnpm 10.33.0.
The standalone source was extracted from DeskFlow branch `feat/web-chat-pingpong`,
base `7aef51237719f570bc212c3a5afc1d15286b5962`, including its uncommitted browser
chat work. This repository starts with a new history; the source provenance is
recorded rather than importing DeskFlow history.

The browser and Mac app now load the same theme and chat CSS in the same order.
The browser uses the desktop layout, message styles and composer; its temporary
session notice remains browser-specific. The separate browser stylesheet was
removed. Shared responsive spacing supports narrow windows.

| Command | Result | Evidence |
| --- | --- | --- |
| `pnpm lint` | Passed | Exit 0 |
| `pnpm typecheck` | Passed | Exit 0; main, browser and E2E configs |
| `pnpm test` | Passed | 473 tests across 33 files; exit 0 |
| `pnpm test:transport` | Previously passed | 33 real TCP/HTTP tests; not rerun for shared CSS |
| `pnpm stress` | Previously passed | 61 tests; not rerun for shared CSS |
| `pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check` | Passed | Desktop renderer build |
| `pnpm package` | Passed | Unsigned macOS arm64 package |
| `pnpm exec playwright test tests/e2e/web-chat.spec.ts` | Passed | Browser/Electron ping-pong, refresh, sign-out and bridge outage; mobile and dark screenshots |

The initial sandbox run could not bind loopback listeners (`listen EPERM`);
full tests and transport tests were rerun successfully with listener access.
Electron ran as a background job with GUI and local-socket access.

Local execution logs (not distributed with the repo):

- `/tmp/chat-learning-shared-css-tests.log`
- `/tmp/chat-learning-sidebar-transport.log`
- `/tmp/chat-learning-sidebar-stress.log`
- `/tmp/chat-learning-shared-css-e2e.log`
- `/tmp/chat-learning-shared-css-package.log`

E2E screenshots and the browser trace are generated under `test-results/`.
The integration uses a real TCP fixture and HTTP bridge, not the external Go
backend. Actual backend backend coverage, signed/notarized distribution and
DMG creation were not run. The successful Electron package is an unsigned local
learning build. No benchmark claim is made.

The backend remains external and must be running separately; see the README.
Browser sessions use memory; desktop history uses encrypted SQLite. No backend
service was started, stopped, reset or migrated during verification.


## Source aliases — 2026-11-05

On PR #24, 212 module specifiers traversing two or more parent folders were
replaced with direct source aliases. Nearby imports and resource URLs stay
relative. TypeScript owns the mappings; Vite and Vitest read the same mappings.
ESLint checks both path forms, with 17 additional boundary fixtures. A read-only
review confirmed that all 92 changed source/script files retain their module
targets and contain no other code changes.

Fresh checks on macOS arm64, Node 24.22.2 and pnpm 10.33.0:

- `pnpm lint` and `pnpm typecheck` passed.
- `pnpm test --maxWorkers=2`: 831 tests passed. Loopback HTTP tests required
  execution outside the sandbox after `EPERM` in the sandbox.
- `pnpm test:transport`: 33 passed; `pnpm stress`: 61 passed.
- `pnpm web:build` and the standalone renderer build passed, including the
  search worker bundle.
- `pnpm e2e:quick`: 23 browser/Electron integration tests passed, with seven
  existing reaction placeholders skipped. These use development Electron and TCP
  fixtures, including message exchange, attachments, recovery and relaunch.
- `pnpm package` passed after allowing its network fetch; normal packaged
  startup reached ready/interactive and stayed alive for eight seconds using a
  disposable profile and mock keychain.

`DESKFLOW_E2E_PACKAGED=1` cannot run the Playwright suite: the package correctly
rejects Playwright's `--inspect` and `--remote-debugging-port` switches (21 launch
failures, two browser passes, seven existing skips). This does not verify packaged
messaging; normal packaged startup was checked separately as described above.
External-backend messaging and the system keychain remain unverified.
