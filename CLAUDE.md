# CLAUDE.md

## Secrets & DLP
- Never write literal connection strings, credentials or DSNs (a `scheme://user:password@host/db` URL of any kind) into plan files, docs or chat output.
- Refer to them by env var name only (e.g. `$DATABASE_URL`, defined in a gitignored `.env`).
- If a plan file already contains one, replace it with the env var placeholder before doing anything else.
- If a session gets DLP-blocked, start a fresh session. Retrying in the same context won't help.

## Git / Pull Requests
- When turning a multi-step refactor into PRs, default to one stacked draft PR per task/branch, each based on the previous branch, unless I explicitly ask for a single combined PR.
- Before creating PRs, run `gh pr list --head <branch>` for each branch and tell me what already exists.
- Never predict PR numbers. Create the PR, read the real number from the `gh pr create` output, then write the "Depends on #N" references.
- When I say mark PRs ready, mark them right away. Don't wait on local builds; verify afterwards (in the background if slow) and report.

## Shell & Tests
- When piping test output (e.g. `| tail`), use `set -o pipefail` or check `${PIPESTATUS[0]}`. A pipe must never hide a failing exit code before a commit.
- The shell is zsh: arrays are 1-based. Quote variables in bulk git/gh loops to avoid word-splitting.
- Never run `git stash`, `git reset --hard` or `git checkout .` unless I ask, and say so in every subagent prompt.
- Never drop or weaken test assertions to make a flaky test pass. Fix the cause or report it.
- Already-applied migrations are immutable; add a new migration instead.

## Explanations
- Lead with a 2-4 sentence plain-words answer. Put details after it, only if needed.
- Answer "how does X work" from the code on the branch/PR I mean. If it's unclear which one (e.g. PR #189 vs feat/chat-ui-v2), ask first.
- Zalo PC is the reference design for chat behavior (send status, retry, reactions, DB recovery). Check research_notes/ for the Zalo pattern before proposing your own. If I say "copy Zalo", copy it without further questions.

## Working Style
- For setup and ops tasks (git reset, creating a repo, running the app, disabling a service like Kafka), act immediately with minimal investigation. Run the obvious commands first and investigate only when something fails.
- State the plan in one or two lines, then execute, and report after each step.
- If a request is bundled into several goals, treat them as numbered steps and do them in order.
- If a session starts timing out, stop retrying. Suggest a fresh session with a narrow prompt, or `claude -p` for a one-shot check.
