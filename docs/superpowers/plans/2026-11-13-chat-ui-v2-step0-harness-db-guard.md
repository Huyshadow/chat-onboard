# Chat UI v2, Step 0: Harness DB Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code `PreToolUse` hook that refuses edits to the Postgres/Redis access code and migrations, so a session cannot change them by accident.

**Architecture:** One bash script reads the hook JSON from stdin, finds the target path(s) for file tools or scans the command for Bash, and exits 2 with a fixed message when a guarded folder is hit. It is registered in the repo's `.claude/settings.json` beside `block-connection-strings.sh`. A plain bash test feeds sample JSON and checks exit codes.

**Tech Stack:** bash, jq (already used by `block-connection-strings.sh`).

**Spec:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md` (Step 0). Steps 1–5 get their own plan each, written when their branch starts, because each builds on code the previous step changes.

## Global Constraints

- Guarded folders: `backend/internal/core/adapters/postgres/`, `backend/internal/core/adapters/redis/`, `backend/internal/cs/adapters/redis/`, `backend/migrations/`.
- Block message, verbatim: `Postgres/Redis access is owner-reviewed: write the proposed change into a doc and ping the user instead.`
- Blocking = exit code 2 with the message on stderr; allowing = exit 0 with no output.
- No literal connection strings in any file (existing `block-connection-strings.sh` rule).
- Branch `chore/harness-db-guard` from `origin/main`; one draft PR; run `gh pr list --head chore/harness-db-guard` before creating it.

## Review Focus

1. Paths given absolute, relative, or inside a worktree (`.claude/worktrees/x/backend/migrations/…`) are all blocked.
2. Reading a guarded file in Bash (`cat`, `grep`, `go test ./internal/core/adapters/postgres/...`) is allowed: the guard must not stop investigation or tests.
3. A redirect out of a guarded file into somewhere else (`cat backend/migrations/001_init.sql > /tmp/x`) is allowed; a redirect into one is blocked.
4. `git apply some.patch` is blocked when the patch touches a guarded folder, even though the command itself names no guarded path.
5. Similar names outside the folders (`backend/internal/core/adapters/postgresx/`, `docs/migrations.md`) are allowed.

---

### Task 1: Guard script, test and registration

**Files:**
- Create: `.claude/hooks/block-db-adapter-edits.sh` (executable)
- Create: `.claude/hooks/block-db-adapter-edits.test.sh` (executable)
- Modify: `.claude/settings.json` (add a second `PreToolUse` entry)

**Interfaces:**
- Consumes: hook stdin JSON `{ "tool_name": string, "tool_input": { "file_path"?, "notebook_path"?, "command"? } }`.
- Produces: exit 0 (allow) or exit 2 + the block message on stderr.

- [ ] **Step 1: Write the failing test** `.claude/hooks/block-db-adapter-edits.test.sh`

A `check <expected-exit> <json>` helper pipes JSON into the hook, compares the exit code, prints `ok`/`FAIL` per case, and exits 1 if any case fails. For blocked cases it also asserts stderr contains `owner-reviewed`. Cases:

| Expect | tool | input |
|---|---|---|
| 2 | Write | `file_path` = `/repo/backend/internal/core/adapters/postgres/messages.go` |
| 2 | Edit | `file_path` = `backend/internal/core/adapters/redis/receipts.go` |
| 2 | Edit | `file_path` = `/repo/.claude/worktrees/x/backend/internal/cs/adapters/redis/pub.go` |
| 2 | NotebookEdit | `notebook_path` = `backend/migrations/n.ipynb` |
| 2 | Write | `file_path` = `backend/migrations/002_x.sql` |
| 0 | Edit | `file_path` = `backend/internal/core/adapters/http/chat/handler.go` |
| 0 | Edit | `file_path` = `backend/internal/core/adapters/postgresx/a.go` |
| 0 | Write | `file_path` = `docs/migrations.md` |
| 2 | Bash | `echo x > backend/migrations/002.sql` |
| 2 | Bash | `echo x >> backend/internal/core/adapters/redis/a.go` |
| 2 | Bash | `sed -i '' 's/a/b/' backend/internal/core/adapters/postgres/cursors.go` |
| 2 | Bash | `rm backend/migrations/001_init.sql` |
| 2 | Bash | `mv /tmp/a.go backend/internal/cs/adapters/redis/a.go` |
| 2 | Bash | `tee backend/migrations/002.sql < /tmp/x` |
| 2 | Bash | `git checkout -- backend/migrations/001_init.sql` |
| 2 | Bash | `git apply $TMP/p.patch` where the patch has `+++ b/backend/migrations/002.sql` |
| 0 | Bash | `git apply $TMP/q.patch` where the patch touches only `frontend/src/a.ts` |
| 0 | Bash | `cat backend/migrations/001_init.sql` |
| 0 | Bash | `grep -n GREATEST backend/internal/core/adapters/postgres/cursors.go > /tmp/out` |
| 0 | Bash | `cd backend && go test ./internal/core/adapters/postgres/...` |
| 0 | Read | `file_path` = `backend/migrations/001_init.sql` |

- [ ] **Step 2: Run it, expect failure**

Run: `bash .claude/hooks/block-db-adapter-edits.test.sh`
Expected: fails (hook script missing).

- [ ] **Step 3: Implement `.claude/hooks/block-db-adapter-edits.sh`**

Header comment in the style of `block-connection-strings.sh`. One regex for guarded paths:
`(^|[/[:space:]"'=])backend/(internal/core/adapters/(postgres|redis)|internal/cs/adapters/redis|migrations)(/|$)`
- `Write|Edit|MultiEdit`: test `.tool_input.file_path`; `NotebookEdit`: `.tool_input.notebook_path`.
- `Bash`: block when the command (a) redirects into a guarded path (`>`/`>>` followed by a guarded path), or (b) names a guarded path and uses a writing verb: `sed -i`, `perl -i`, `tee`, `rm`, `mv`, `cp`, `truncate`, `git checkout`, `git restore`, `patch`; or (c) runs `git apply`/`patch` with a patch file whose contents name a guarded path (read each existing file argument).
- Any other tool: exit 0.

- [ ] **Step 4: Run the test, expect pass**

Run: `bash .claude/hooks/block-db-adapter-edits.test.sh`
Expected: every line `ok`, exit 0.

- [ ] **Step 5: Register the hook** in `.claude/settings.json`: a second `PreToolUse` entry, matcher `Write|Edit|MultiEdit|NotebookEdit|Bash`, command `"$CLAUDE_PROJECT_DIR"/.claude/hooks/block-db-adapter-edits.sh`. Leave the connection-string entry as it is. Check: `jq . .claude/settings.json` parses.

- [ ] **Step 6: Commit**

```bash
git add .claude/hooks/block-db-adapter-edits.sh .claude/hooks/block-db-adapter-edits.test.sh .claude/settings.json
git commit -m "chore(harness): block Claude edits to the Postgres/Redis adapters and migrations"
```
