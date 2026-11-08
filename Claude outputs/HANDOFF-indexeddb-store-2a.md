# Handoff: browser IndexedDB chat store (piece 2a)

## Where it stands

- Repo: `chat-onboard` on your Mac (`~/Desktop/Onboarding_Project/chat-onboard`), package dir `frontend/`.
- Branch `feat/browser-indexeddb-store`, local only and not pushed. It is based on `22ea4cc`, the last-fetched `origin/main` (merge of #32, the neutral-naming refactor). The fetch failed because there are no credentials.
- Commits on the branch:
  - `b11a7bf`: the spec, `frontend/docs/superpowers/specs/2026-11-06-browser-indexeddb-store-design.md`
  - `28ebf98`: the plan, `frontend/docs/superpowers/plans/2026-11-06-browser-indexeddb-store.md`. The same commit also updates the spec to add C16 and the tsconfig note.
- No code has been written yet. Both the spec and the plan are approved.
- Push from your Mac: `git push -u origin feat/browser-indexeddb-store`.

## What to do next

Execute the plan with **superpowers:subagent-driven-development**: Sonnet 5.5 implementers, a reviewer after each task, and an Opus review of the whole branch at the end. Start at Task 0.

| # | Task |
|---|---|
| 0 | Baseline: record which typecheck, lint and test failures already exist |
| 1 | `ChatHistory` port and blob source registry |
| 2 | IndexedDB schema and `tsconfig.browser-store.json` |
| 3 | `chat-session` store (tests S1–S5) |
| 4 | Conformance harness, SQLite and IndexedDB backends, adapter append path (C1–C5), IndexedDB-only tests |
| 5 | Cursor gap and paging (C6–C7) |
| 6 | Save and reopen (C8–C10) |
| 7 | Durability and write order (C11–C12), writes after close |
| 8 | Refused writes (C13) and unknown attachment source (C16) |
| 9 | Outbox attachments as Blobs (C14) |
| 10 | Coordinator end to end, 450 messages (C15) |
| 11 | The same 16 cases in real Chromium (`pnpm test:idb-browser`) |
| 12 | Final verification, then the Opus whole-branch review |
| K | Later, on the rebased `test/reaction-kr1-03-browser`: record `dal/conformance` for KR1 |

Rule: when SQLite and IndexedDB disagree, SQLite is correct, so change the IndexedDB adapter to match it.

## Decisions (brainstorm 2026-11-06)

1. Build the adapter and the suite now and test them in isolation. Piece 3 wires them into the browser engine.
2. `ChatPersistence` stays unchanged. The separate `ChatHistory.readHistory` mirrors SQLite's `listMessages`.
3. Bodies are stored as plain text in IndexedDB. This is a documented deviation from SQLite.
4. Each identity gets its own database, `chat-<user>-<deviceId>`. The `chat-session` database maps `user@server` to `deviceId` and holds no credentials.
5. Piece 2 is split into 2a and 2b:
   - **2a** is this plan.
   - **2b** gets its own spec later and covers the event cursor, frame fields, outbox ops with `kind`, the SQLite schema migration, and the 200-per-conversation bound.
6. Sequence keys are plain Numbers.

## Gotchas found while planning

- `tsconfig.json` typechecks `src/chat` without DOM types. The IndexedDB files and their tests go in the new `tsconfig.browser-store.json` and are excluded from `tsconfig.json`. That config is also added to the eslint `project` list and the `typecheck` script.
- `src/chat/adapters` must not import from the renderer, so `cache-db.ts` can't be reused. Copy its `done()`/`committed()` helpers instead.
- `tests/helpers/dal-link.ts` (`openDalLink`) already runs a real encrypted SQLite database behind a port, so the SQLite backend needs no new fakes.
- The SQLite storage rules the suite pins:
  - messages use `INSERT OR IGNORE`, so the first write wins
  - `conv_state` is upserted and never deleted by a save
  - the outbox is cleared and rewritten in `position` order
- **Where to run:** the Mac shell bridge is a Linux VM without `pnpm`, and `node_modules` were installed for macOS. Run tasks in your Mac terminal, or in a cloud clone with its own `pnpm install`.
- Commit trailers for the Sonnet commits:
  - `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`
  - `Claude-Session: https://claude.ai/code/session_016FQCbjCmixw85SaR4VTf7g`

## Still open from piece 1 (KR1 harness), not touched this session

- The harness is on origin as three stacked, unmerged branches: `test/reaction-kr1-01-server`, `-02-simulation` and `-03-browser`. They are 95 commits behind `main`, so rebase them.
- The review fixes from the previous handoff are still to do:
  - I1, the docs half: document `eventCursor` as the minimum over synced conversations
  - I2: label the reference-client rows, and say in the doc that they prove the harness, not the app
  - I3: WS bridge block/unblock and a true-navigation reload test
  - I4: assert the device appears in `connections()`
  - I5: call `takeRecords()` inside `readProbes`, with a selfcheck
  - M1, M3, M4, M5: doc wording, the fps window count, the 30 s quiesce timeout, and stricter `sync-p95`
- After those fixes, run `pnpm test:reaction`, the selfcheck e2e and `pnpm kr1`, then one scoped re-review.
- Task K of this plan depends on that rebase.

## Out of scope for 2a

Wiring into the web app and `window.__reactionHarness` (piece 3), removing `cache-db.ts` (piece 4), encryption, eviction, reaction contract fields (2b), drafts and search.
