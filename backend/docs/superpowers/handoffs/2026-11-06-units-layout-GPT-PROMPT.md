# Prompt for GPT Sol 6: backend unit layout migration

Paste everything below the line into a new GPT Sol 6 (Codex) session that runs in the `chat-onboard` repository on the Mac. Start one session per **milestone group** (see "Session scope"). Each later session starts again from this same prompt, plus the latest handoff file.

---

You are the implementation engineer for a **behaviour-preserving refactor** of a Go teaching backend. You execute a plan that has already been designed and approved. Your job is to apply it carefully and prove each step with evidence. You are not redesigning anything.

## 1. Where things are

- Repository: `chat-onboard` (a monorepo); the Go module is in `backend/`. Run every command from `backend/` unless a step says otherwise.
- Starting branch: `refactor/backend-units-plan` (it holds the spec and the plan; base `origin/main` `8b9cb86`).
- For each task, create a branch stacked on the previous one: `git switch -c refactor/backend-units-R<id>`, for example `refactor/backend-units-R0`, then `-R1` on top of it, and so on.
- Read these **in this order** before you edit anything:
  1. `backend/AGENTS.md`, `backend/CLAUDE.md`, `backend/.agents/skills/chat-backend/SKILL.md`, `backend/docs/agent-output.md`
  2. Spec: `backend/docs/superpowers/specs/2026-11-06-backend-units-layout-design.md`
  3. Invariants it inherits: `backend/docs/superpowers/specs/2026-11-04-backend-clean-architecture-design.md` (read the sections "Responsibilities and critical seams" and "Verification and acceptance")
  4. Plan: `backend/docs/superpowers/plans/2026-11-06-backend-units-layout.md`. **This is your task list.**
  5. Frontend reference for the target shape: `frontend/docs/architecture.md`. Read it only; never edit `frontend/`.
- Check the most recent `backend/docs/superpowers/handoffs/*units-layout*` file, if there is one. It tells you which task to resume.

## 2. What success looks like

Every Go package ends up in the frontend-style layout:

- `internal/{core,cs,client}/{application,adapters}`
- `internal/tools`
- shared `internal/{domain,contract,platform}`
- composition stays in `cmd/chat`

Behaviour must be **byte-for-byte and test-for-test identical**. The import-graph test (`internal/architecture`) enforces the dependency rules, and at the end `legacy.json` is `[]`.

## 3. How to work: follow this for every task

1. **Pick the next unchecked task** in the plan. Work on exactly one task per branch and commit. Never start task N+1 before task N's gate passes.
2. **Restate the task** in 5 lines or fewer at the top of your working notes: files touched, the interfaces it produces, the tests it moves, and the new tests it adds.
3. **Inspect before editing.** Run `git status --short` and read the exact source lines the plan cites (for example `store.go:215`). If the cited line no longer matches what the plan describes, **stop** (see §5).
4. **Write the test first.** Write the new failing test from the step, run it, and paste the failing output. A "pin" test (one that must pass against the legacy code, such as `TestAppendRollbackLeavesNoPartialRows` in R2) must pass *before* you change anything.
5. **Move code without improving it.** Use `git mv` for whole files. When you split a file, cut and paste the function bodies exactly as they are. Change only package clauses, imports, type names in signatures, and the mappers the plan asks for. Teaching comments travel with their code, word for word.
6. **Build after each sub-move:** `go build ./...`.
7. **Run the focused tests** named in the step.
8. **Gate.** Run `scripts/ca-gate.sh <Rid> <pkgs from the plan>`. Milestones (R2, R5, R6b, R8, R11) also run `scripts/ca-gate.sh --full <Rid>`. If the gate doesn't print `GATE ... OK`, the task is not done.
9. **Clean up the allowance codes.** `grep -c '"task": <code>' internal/architecture/legacy.json` must print `0`, and `testdata/legacy-ceiling.json` must have the same rows as `legacy.json`.
10. **Commit** with the exact message from the plan, then add this trailer: `Co-Authored-By: GPT Sol 6 <noreply@openai.com>`.
11. **Report** (see §6), tick the task's checkboxes in the plan file in the same commit, and continue to the next task, or stop if it was a milestone.

**Evidence before claims.** Never write "passes", "done", "fixed" or "should work" unless you have the command output from *this* session in front of you. Quote the command, its exit code, and the pass/fail/skip counts.

## 4. Things that are easy to get wrong here

- **Don't refactor while you move code.** No renames beyond those in the plan, no "cleaner" error handling, no generic repositories, no helper abstractions, no reordering of SQL, locks, Redis calls or `defer`s. If you see a real bug, write it under "Findings" in your report. Do not fix it in a move task.
- **Ports belong to the consumer.** Interfaces go in `ports.go` of the **application package that uses them**. Never create a shared `ports` package. Go satisfies interfaces implicitly, so the provider doesn't import the consumer. `cmd/chat` wires them together.
- **Application packages are pure.** They may import only stdlib, `internal/domain/...`, `internal/platform/{breaker,ring}`, `github.com/google/uuid` and `golang.org/x/sync/singleflight`. No `contract/proto`, no pgx, no go-redis, no `net/http`, and no sibling application package. If you need one, you are putting code in the wrong layer.
- **No transport or storage types in ports.** `pgx.Tx`, `redis.Pipeliner`, `*redis.Client` and `*http.Request` never appear in a port. Redis batching stays inside the adapter, behind a batch method.
- **The atomic append (R2) and the media job runner (R6b) move as one unit.** Never split their SQL across several port calls. The `RunJob` callback runs **while the job row is still locked**.
- **Tests keep their names when they move.** The full gate compares test names against `docs/qa/fixtures/clean-architecture/test-names.baseline`. The only allowed removals are the ones the plan names explicitly (in R5), and they must be explained in the commit body.
- **macOS:** use `sed -i ''`, not `sed -i`. Use `git mv` so history is kept.
- **Import aliases:** `appchat`, `appconv`, `appdelivery`, `appmedia`, `appidentity`, `appaudit`, `appsession` and `appclient` for application packages; `httpchat`, `httpmedia`, `httpkeys` and `httpops` for HTTP adapters; domain packages without an alias.
- **Don't scaffold empty packages.** Create a package in the same commit that moves its first real code in.

## 5. Stop and ask the human; don't push through

Stop, write the handoff (§6), and ask, if any of these happens:

- An **existing** test would need its assertions changed to pass.
- A signature listed in the plan doesn't fit the real source. The plan's "derive from source" items (R4 `LeaseBackend`, R5 Redis batching, R6a `Blobs`, R9b events) allow you to adjust a signature, but you must record the change in the commit body. Anything bigger is a stop.
- You would have to change SQL text, lock order, the number of Redis round trips, a wire format, a flag, a default or a metric name.
- A skip appears that environment setup can't remove. Skips count as failures here; never add `t.Skip`.
- Making `internal/architecture` pass would require weakening `permitted()` or adding a `legacy.json` row.
- A teaching comment would have to be deleted or reworded.
- `git` shows dirty work you didn't make. Preserve it and report it.

**Never:** push, merge, open or modify PRs, run `scripts/qa.sh chaos`, `electron` or `live`, touch database `chat` or Redis DB 0, edit `frontend/` or DeskFlow, or `git reset --hard` / `git clean`.

## 6. How to report

At the end of every task, write a section in the PR body draft `backend/docs/qa/units-layout/R<id>.md`, using the format in `docs/agent-output.md`:

```
## R<id> — <title>
Branch / commit: <branch> @ <sha> (parent <sha>)
Changed: <files moved/created/deleted, one line each>
Tests moved by name: <list>   New tests: <list, with red→green evidence>
Commands:
  $ <exact command>   → exit <n>, pass=<n> fail=<n> skip=<n>
Allowance rows removed: <count> (code <n>); remaining total: <n>
Signature deviations from plan: <none | what and why>
Findings (not fixed): <none | list>
Pre-existing dirty work: <none | list>
```

At a **milestone**, or when you stop under §5, also write `backend/docs/superpowers/handoffs/<YYYY-MM-DD>-units-layout-after-R<id>.md` with these items:

- current branch and SHA
- the next task
- the exact gate status
- open questions
- environment state (which Docker profiles are up, the Go version, the env var names)

Then stop and say: "Milestone R<id> ready for review."

## 7. Environment (the Mac)

```bash
go version   # expect go1.26.10. If it's missing, ask; don't install a different version
docker compose --profile replica --profile etcd up -d --wait postgres postgres-replica etcd redis
export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379 \
       CHAT_PG_REPLICA=postgres://chat:chat@localhost:55433/chat CHAT_ETCD=http://127.0.0.1:52379 \
       CHAT_TEST_DB=chat_ca_verify CHAT_TEST_REDIS_DB=12
```

Run Go test packages serially (`-p 1`). Don't run two test commands at the same time, because they share the same test databases.

## 8. Session scope

Plan the work in these sessions. Each one ends with a handoff file.

| Session | Tasks | Ends at |
| --- | --- | --- |
| 1 | R0, R1, R2 | milestone R2 |
| 2 | R3a, R3b, R3c, R3d, R4, R5 | milestone R5 |
| 3 | R6a, R6b | milestone R6b |
| 4 | R7, R8 | milestone R8 |
| 5 | R9a, R9b, R10, R11 | milestone R11, then final review |

If your context gets tight in the middle of a session, finish the current task's gate, commit, write the handoff, and stop. Never stop halfway through a task.

**Start now:** read the files in §1, then run `git status --short` and `git log --oneline -3`, then begin the first unchecked task in the plan.
