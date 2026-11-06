# Agents working on backend

Read [CLAUDE.md](CLAUDE.md) and use [.claude/skills/chat-backend/SKILL.md](.claude/skills/chat-backend/SKILL.md)
for backend changes. README.md and the matching milestone spec describe the intended behavior.

All agents use [docs/agent-output.md](docs/agent-output.md) for completed work, findings and handoffs.
Preserve existing dirty work and identify it separately from your edits. When asked to sync main,
fetch first and inspect divergence; a cached origin/main is not evidence of the latest remote state.

Project agents for explicitly delegated work live in `.claude/agents/`: `chat-backend-engineer`,
`chat-security-reviewer`, and `chat-qa`. Their definitions do not authorize running destructive drills
or changing unrelated work. The skill is also discoverable through `.agents/skills/chat-backend`.

Claude Code hooks in `.claude/settings.json` load context at session/subagent start and report Go
formatting issues after edits. They need Python 3 and Go; they neither start services nor run gates.
Codex and other tools read these instructions directly; Claude hooks do not run in those tools.

## Naming

Use neutral `chat` naming for code, tests, database names and accounts, environment variables,
HTTP headers, binaries, deployment resources, and local artifacts. Keep frontend and backend names aligned.
