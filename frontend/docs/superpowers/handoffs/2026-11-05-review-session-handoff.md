# Review session handoff — 2026-11-05

Read this first. It covers where the frontend clean-architecture work stands, what to review, and the next goal: restructure the folders so the layers are easy to see.

## Where things stand

The PR stack #1 to #18 is pushed (see `2026-11-05-stacked-pr-handoff.md` for the table). One new local branch sits on top of Task 10 and is **not pushed**:

| Branch | Head | Base | What it holds |
| --- | --- | --- | --- |
| `refactor/frontend-architecture-11-domain-folder` | `db1f4a9` | `refactor/frontend-architecture-10-verification` (`48be408`) | The four plain value files moved into `src/shared/domain/` |

Checks on this branch (Linux VM, Node 22): typecheck clean, ESLint clean, 55 of 55 boundary tests pass. A run of `tests/unit/{extraction,scripts,chat}` and `tests/web` gave 631 passed and 2 failed in `upload-manager.test.ts`. Those two are the known load-sensitive tests that also fail on unchanged code; run with `pnpm test --no-file-parallelism`. The full suite did not finish in the VM, so run it on the Mac before opening a PR.

Branch 11 was rebuilt on `48be408` after you pushed Task 10; the first attempt sat on an older tip and was moved with `git branch -f` (it had no commits of its own).

## Decision already made

You chose "layer folders per process": keep `src/chat`, `src/main`, `src/renderer`, and put `application/` and `adapters/` inside each. Plain values live in one shared `domain/` folder. The three application folders stay separate and never import each other.

## Goal for the next session: make the tree show the layers

Your screenshot shows `src/chat` with 12 loose files next to `application/` and `media/`, and `src/db` with 10 loose files. Nobody can tell which file is a rule, which is a socket, and which is wiring. Group them by role.

Proposed `src/chat` (confirm before moving):

```
src/chat/
  application/            unchanged: the rules and their ports
  adapters/
    server/               client.ts, frame.ts, protocol.ts, engine.ts   (talk to the chat server)
    port/                 port-ops.ts, port-protocol.ts, port-server.ts (talk to the main process)
    storage/              dal-store.ts
    media/                existing media/ files, plus attachment-source-registry.ts
  chat-worker.ts          worker entry
  runtime.ts              composition root
```

Open question: `upload-manager.ts` mixes upload policy with I/O. Decide whether it splits (policy into `application/`, I/O into `adapters/media/`) or moves whole into `adapters/media/`. Do not guess; read it and its two importers first.

Proposed `src/db` (needs the same check): `worker/` (db-worker, control-protocol, runtime), `crypto/` (aad, crypto), `schema/` (schema, queries), `repositories/` (database, drafts, message-search).

Importer counts, so you can judge effort: `frame` 18, `engine` 13, `client` 12, `port-protocol` 11, `runtime` 10, `dal-store` 6, `protocol` 6, `attachment-source-registry` 4, `upload-manager` 2, `port-ops` 1, `port-server` 1, `chat-worker` 0.

### How to do it safely

1. Branch from branch 11 as `refactor/frontend-architecture-12-chat-adapters`.
2. Move with `git mv`, then rewrite every relative import with one script: for each import, resolve the target from the file's old location, map it if it moved, then recompute the path from the file's new location. Cover `src`, `tests`, `scripts`, `vi.mock` strings and `import()` calls. Do not use blind `sed`.
3. Check non-TypeScript references: `forge.config.ts` points at `src/chat/chat-worker.ts` (keep that file in place), and the docs name many paths.
4. Add ESLint rules first and watch them fail: `application/` must not import `adapters/`; an adapter may import `application/` and `shared/domain/` but not another process. Add fixtures to `architecture-boundaries.test.ts` at real module paths.
5. Run `pnpm typecheck`, `pnpm exec eslint src tests scripts eslint.config.mjs`, then the full tests with `--no-file-parallelism`. One commit per folder moved so the diff is a pure rename.
6. Update `docs/architecture.md` (ownership table), `docs/message-flow.md`, `docs/codegraph.md` and the README tree. Refresh CodeGraph on the Mac.
7. Do `src/main` and `src/renderer` the same way only after `src/chat` is merged; ask first.

### Test quirk to know about

`architecture-boundaries.test.ts` lints fixtures at real paths such as `src/shared/domain/chat-domain.ts`. If the "repository itself" check runs after them it reports fixture imports as repository violations, so it runs first on purpose. The cause is the linter keeping the last text it saw for a path. Worth a proper fix if you have time: lint fixtures at paths that do not exist on disk, or isolate the instance.

## Review checklist

- Tasks 1 to 6 have had no independent review. Tasks 6 and 8 also have no recorded red run.
- Task 10 verification record says what was not run; reread `docs/verification-clean-architecture.md` before trusting any "done".
- Mac-only checks still open: package, Electron Playwright, packaged-app launch, real-backend run, database migration tests, CodeGraph refresh.
- Review branch 11 as a pure rename: no behaviour change is expected, only import paths, ESLint patterns and docs.

## Environment notes

- The VM is Linux aarch64 with Node 22; the plan wants Node 24 on macOS. pnpm lives at `$HOME/pnpm/bin`.
- There are no GitHub credentials in the VM. Push and PR creation happen from the Mac.
- Worktrees: `$HOME/wt/t11` is branch 11. The old `$HOME/wt/t7` registration was pruned; its files are only a copy now.
- Git deletes need permission on the connected folder; I only removed my own lock files.
- Commit trailers: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_016FQCbiRbsa9ghmacqvtfme`.

## Summary page

A task-by-task summary with the layer diagram is published as a private Artifact titled "Chat Architecture Refactor".
