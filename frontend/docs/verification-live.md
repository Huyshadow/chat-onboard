# Chat live verification — 2026-10-27

> **Historical record.** The results below are from the date in the title and are not rerun. Some commands have since gone (`pnpm stress`, `pnpm kr1`). Current checks: `pnpm lint && pnpm typecheck && pnpm test`, `pnpm test:transport`, `pnpm e2e`, and the reaction OKRs in [verification-reaction.md](verification-reaction.md).

Tested chat-learning `main` at `ec0d13a` and the external backend `main`
at `c768ae6`, both with existing uncommitted changes. No remote fetch, commit
or push was performed. Runtime: macOS arm64, Node 24.14.1, pnpm 10.33.0.

The runner uses Docker project `chat-learning-live`, separate host ports,
Postgres databases `chat_test`, `chat_e2e`, and `chat_ui_test`, and Redis
databases 1, 2, and 4. Outage drills affect only this isolated stack.

## Added coverage

`tests/lab/chat-live.lab.ts` now has 11 real-backend cases. The three additions
verify encrypted SQLite reopen with the same device/key, request-key deduplication
after restart and missed-history catch-up; forbidden SEND rejection without
blocking an allowed conversation; and forbidden stale inbox entries without
history disclosure or stalled catch-up. The restart case reads SQLite while the
runtime is stopped, so backend SYNC cannot hide a missing local commit.

The UI runner seeds an empty Conversation 1 inbox entry for Alice and Bob in
its own Redis database. Backend migrations seed membership only; without the
inbox seed, the first live UI run timed out with an empty sidebar.

## Checks

| Command | Result | Local evidence |
| --- | --- | --- |
| `pnpm lint && pnpm typecheck` | Passed | Exit 0 after QA additions |
| `pnpm test` | 473 passed | `.run/live/client-unit-final.log` |
| `pnpm test:transport` | 33 passed | `.run/live/client-transport.log` |
| `pnpm stress` | 61 passed | `.run/live/client-stress.log` |
| `pnpm web:build` | Passed | Exit 0 |
| `pnpm package` | Passed | `.run/live/package.log`; unsigned macOS arm64 |
| `bash scripts/test-live.sh gate` | Vet and race gate passed; 462 test events passed | `.run/live/backend-gate.jsonl` |
| `bash scripts/test-live.sh backend` | 32 passed, no failed/skipped tests | `.run/live/backend-e2e.jsonl`; includes original 8-case client lab |
| Targeted `TestDeskFlowLive` rerun with the runner environment | Expanded 11-case lab passed | `.run/live/backend-lab-qa.jsonl` |
| `bash scripts/test-live.sh ui` | 28 passed | `.run/live/electron-direct-e2e.log` |

*2026-11-05: the Kafka live run (`CHAT_LIVE_BUS=kafka bash scripts/test-live.sh ui`, 28 passed on the earlier run) was retired because the backend no longer has a Kafka mode. Direct delivery is the only path, so `scripts/test-live.sh` no longer starts brokers.*

The UI suite contains fixture-backed desktop cases as well as the browser ↔
Electron test using the real backend selected by `DESKFLOW_WEB_E2E_SERVER`.
The latter checks Unicode messages, ACK state, recipient display, refresh,
full app restart/history recovery, sign-out, and bridge shutdown.

One intermediate QA unit run hit the existing upload-manager retry timing test
(8 upload calls instead of 9). Its targeted retry passed 13/13 and the final
full suite passed 473/473. The initial sandbox package fetch was retried with
network permission; HTTP tests, Docker and Electron required tool escalation.

The new runtime restart test covers a clean stop/reopen, not a crash during a
commit. The membership test starts with a cold membership cache and does not
claim immediate invalidation within the backend's documented cache window.
No signed/notarized distribution or DMG verification was performed.

The runner stopped its core and CS processes after each UI run. The isolated
Docker services remain running, as they were at the start of this session.
This session changed only the live lab, its runner's inbox setup, and these
verification notes; other working-tree changes were already present.
