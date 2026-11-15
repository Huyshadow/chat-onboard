# Reaction Framing migration: handoff (15 Nov 2026)

Worktree `.claude/worktrees/reaction-spec`, clean, on `feat/offline-chat-list`. Nothing pushed, no PRs.
Spec/plan: `docs/superpowers/specs/2026-11-14-reaction-framing-migration-design.md`, `docs/superpowers/plans/2026-11-14-reaction-framing-migration.md` (has a "Status (15 Nov)" section).
Table comparison: `research_notes/2026-11-15-current-db-vs-reaction-framing-proposal.md` (not yet in Notion).

## Stack (each branch based on the previous)

| Branch | Commit | What |
|---|---|---|
| `feat/client-schema-v4` | 4188438 | client SQLite v4 / IndexedDB v2 |
| `feat/server-schema-frames` | 8a0d576, 6222e3b | `message_frames` etc. in `001_init.sql` (guarded RF-1 section), docs fix |
| `test/reaction-harness-owner-rule` | 33ef0ea | harness owner rule + one CONFLICT retry |
| `feat/reaction-wire-domain` | 1175428 | proto v4 frames, `Decide`, application service, `/frames` `/events`, CS routing |
| `feat/reaction-postgres` | f5d7862 | Postgres frame store, outbox → EVENT fan-out, history carries frames |
| `feat/reaction-engine` | 0d6ef16, c0a8df9 | fan-out to actor device fix; client frame engine (harness reference client moved to `src/chat/application/frames.ts`), frames-link, frames-wiring, real-server e2e |
| `feat/reaction-picker-ui` | 941ef7a | web picker + frame chip |
| `feat/parallel-send` | c7c794d | window of 8, `dev_seq`/`inc`, go-back-N |
| `feat/offline-chat-list` | c0ce688, 6b34f96 | web offline chat list; plan status |

Note: `feat/reaction-postgres` and `feat/reaction-engine` were rebuilt once (local only) to move three frontend renames out of 6b; trees unchanged.

## Verified (15 Nov)

- Real-server e2e 6/6: `cd frontend && set -a; . ../backend/.env; set +a; bash scripts/reaction-e2e.sh` (own DB `chat_reaction_e2e`, Redis DB 5, auth off). Report `.run/reaction-e2e/report.json`, `parallel-send.json`. Concurrency 20×6 converge (2 confirmed / 4 failed per round), 125 events no hole, offline catch-up of 50 + cut-off op once, click→ACK p95 8 ms, click→peer p95 9 ms, spam 7 ops / 3.7 s, burst 30: 99 ms vs 133 ms. Loopback only.
- Backend: vet + `go test -p 1 ./internal/... ./cmd/chat/corewire ./cmd/chat/clientwire` green with `CHAT_TEST_DB=chat_test_rfbranch`. `cmd/chat` 4 failures are baseline when `CHAT_TEST_DB` is overridden.
- Frontend: typecheck, lint, all vitest projects (1491); `upload-manager.test.ts` and `browser-runtime.test.ts` are flaky under full load only.

## Open (in this order)

1. **Desktop durable frames + offline list.** Was starting: add DAL channels (`dal:frame`, `dal:setFrame`, `dal:eventCursor`, `dal:advanceEventCursor`, `dal:upsertConversations`, `dal:conversations`, `dal:upsertReacts`, `dal:reacts`) in `src/shared/ipc/dal.ts` → `DAL_CHAT_CHANNELS`; handle them in `src/db/runtime.ts` chatRouter via `database.reactions.*` (already exists, `src/db/adapters/sqlite/reactions.ts`); make `openChatPersistence` (`src/chat/adapters/storage/dal-store.ts`) also implement `ReactionStorage` — `frames-wiring.ts` then picks it up by duck type. Test first: add a `dal` harness to `tests/contract/chat-persistence/reaction-storage.test.ts` using `tests/helpers/dal-link.ts`. Desktop offline titles: window channels + `withOfflineTitles` around `createDesktopDirectory` (make `TitleCache.load` async-capable).
2. **Client `reacts` table is empty.** Server has no catalogue call. Proposal: append `Reacts`/`ReactsResult` frame types (23/24, v4) → core `POST /reacts` → `Pool.Reacts`; client stores via `ReactionStorage.upsertReacts` on connect. Picker uses the six seeded reacts (`FramePicker.tsx`) meanwhile.
3. **Decision for Huy:** send before the outbox save (spec) vs keep save-then-send (kept; `docs/architecture.md` guarantee, 12 tests). Only the ACK wait was removed.
4. **Notion:** publish the table comparison under the v2 hub (`plugin:engineering:notion`, needs OAuth by Huy).
5. Not confirmed by PO: owner left → frame open; recall clears frame; receiver no autoplay.
6. Then: `gh pr list --head <branch>` for each branch, report, and open stacked draft PRs (`stacked-prs` skill) when Huy says go.

## Side effects to know

- Shared `chat_test` now has `message_frames`; older branches can't reset it (use their own `CHAT_TEST_DB`). Leftover conv 77 members in `chat_test` make `TestDeliverRoundTrips` fail there.
- Extra test DBs: `chat_test_rfbase`, `chat_test_rfbranch`, `chat_reaction_e2e`. Not dropped.
