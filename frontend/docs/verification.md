# Verification record

For the later real-backend runs, see [Zalo live verification](verification-live.md).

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
