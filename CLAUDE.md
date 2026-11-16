# CLAUDE.md

## Secrets & DLP
- Never write literal connection strings, credentials or DSNs (a `scheme://user:password@host/db` URL of any kind) into plan files, docs or chat output.
- Refer to them by env var name only (e.g. `$DATABASE_URL`, defined in a gitignored `.env`).
- If a plan file already contains one, replace it with the env var placeholder before doing anything else.
- If a session gets DLP-blocked, start a fresh session. Retrying in the same context won't help.

## Git / Pull Requests
- When turning a multi-step refactor into PRs, default to one stacked draft PR per task/branch, each based on the previous branch, unless I explicitly ask for a single combined PR.
- Before creating PRs, run `gh pr list --head <branch>` for each branch and tell me what already exists.

## Working Style
- For setup and ops tasks (git reset, creating a repo, running the app, disabling a service like Kafka), act immediately with minimal investigation. Run the obvious commands first and investigate only when something fails.
- State the plan in one or two lines, then execute, and report after each step.
- If a request is bundled into several goals, treat them as numbered steps and do them in order.
- If a session starts timing out, stop retrying. Suggest a fresh session with a narrow prompt, or `claude -p` for a one-shot check.
