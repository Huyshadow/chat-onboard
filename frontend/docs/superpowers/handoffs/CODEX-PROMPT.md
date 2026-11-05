# Legacy cleanup Mac verification follow-up

Branch: `refactor/frontend-legacy-cleanup`, stacked above
`refactor/frontend-architecture-05-session` (PR #12).

The supplied patch from commit `8a8a837` is applied as `edd0b17`. Its regression
failed on old code and passed with the patch. Review then found automatic DB
link-up could still publish a superseded identity's DAL port before `open()`
resolved. An accepted-generation gate now covers that path; two regression
cases failed before the gate and passed afterward, including normal reconnects.

Mac results: lint/typecheck passed; 610 unit, 33 transport, 61 stress tests passed;
web/renderer builds and unsigned arm64 packaging passed. The archive excludes
`sqlite.html` and `preload-sqlite`. All 20 standard Electron integration tests
passed, including the corrected profile-relaunch fixture, with zero skips.
Real-backend browser/Electron ping-pong passed on existing localhost:7001.
Native packaged sign-in/send/ACK/quit/relaunch preserved history and composer
draft in a disposable profile with Electron's mock keychain.

Packaged Playwright is still blocked: all 20 fixture tests and the separate
real-backend test failed at launch because production rejects Playwright's
debugging switches. The production guard and fuses remain intact. Actual system
keychain access returned `keystore_unavailable`; it was not verified by the
mock-keychain tests. Task 4 remains partially open for those checks. Do not
interpret native smoke coverage as the full packaged automated suite.

Full results, individual packaged failures, and local log paths:
[docs/verification.md](../../verification.md#legacy-cleanup-follow-up--2026-11-04).
The temporary `_verify-frontend-8a8a837.tgz` in the main checkout was deleted as
requested; the supplied patch file there was preserved.
