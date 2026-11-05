# PR 4 rejection guards

Goal: consume each active rejection once, without changing the server protocol.

Scope: PR 4 owns Task 1 only. Tasks 2–3 remain on later branches. User reiterated proceeding on PR 4.

- [x] Add regressions for duplicate SEND errors, queued-message errors, terminal errors during backoff and unrelated SYNC errors; verify failures.
- [x] Guard SEND rejection ownership with an active-response set; consume once and re-arm only on actual transmission. Clear on disconnect/acceptance.
- [x] Ignore catch-up errors outside active conversations or after a restart has already been scheduled.
- [x] Run lint, typecheck, full unit suite and web build; inspect diff.
- [ ] Push only this change to PR 4.

Protocol limitation: ERROR has only ref/conv_id. An error arriving after a new attempt of the same operation starts is indistinguishable from a current error. A strict attempt-level guarantee requires server-echoed attempt identity or isolating attempts on separate connections; this patch must not claim that guarantee.

Verification: 547 tests passed with two workers; default parallel rerun exposed an unrelated upload-manager timing flake. TCP/HTTP transport: 33 passed. Lint, typecheck and web build passed. Independent review: no scoped correctness findings.
