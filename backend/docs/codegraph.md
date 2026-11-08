# Selective code context

This repo uses [CodeGraph](https://github.com/colbymchenry/codegraph) to search Go
symbols and their static relationships before reading implementations. The wrapper
installs `@colbymchenry/codegraph@1.6.2` and disables its usage telemetry. It does not change the Go app
or install the tool globally.

## Setup

From the repo root, with Node.js/npm and access to the npm registry:

```bash
bash scripts/codegraph.sh setup
bash scripts/codegraph.sh status
bash scripts/codegraph.sh query handleSend --limit 5
```

`setup` installs into `.run/codegraph/1.6.2/` and initializes `.codegraph/`; running
it again syncs the existing graph. Both locations are gitignored. CodeGraph honors
gitignore, so `.run/` logs, the downloaded tool, and `bin/` stay out of exploration.
Source and tests remain indexed. No database, Redis, Kafka, or running demo is
needed to index source.

The first setup downloads the tool and dependencies. Once installed, graph queries
run locally. If setup fails because npm is unreachable, fix connectivity and rerun
the same command. The presence of MCP configuration alone does not mean the graph
is installed or indexed.

The previous installer used `@andysom25/codegraph@1.1.1`, which returned npm E404.
The [upstream installation docs](https://colbymchenry.github.io/codegraph/getting-started/quickstart/)
name `@colbymchenry/codegraph`; the pinned version matches upstream's
[v1.6.2 release](https://github.com/colbymchenry/codegraph/releases/tag/v1.6.2).
Rerun `setup` with the corrected script; no global installation or cache cleanup is needed.

## Claude Code and Codex

After setup, start a new agent session in this repo. Both configurations launch
the same wrapper:

- Claude Code: `.mcp.json`; check `/mcp` for the `codegraph` server. The launcher
  uses Claude's `CLAUDE_PROJECT_DIR` server environment variable.
- Codex: `.codex/config.toml`; check `codex mcp list` from this repo. Project config
  is loaded for trusted projects. The launcher finds the repo root through Git and
  checks its `backend/` directory for the wrapper, since this backend lives inside
  the `chat-onboard` repository. It also supports a standalone backend checkout.

If Codex reports `No MCP server named 'codegraph' found`, open this repo in Codex
and complete its project trust flow, then check again. Parsing the config does not
establish that a server has connected; confirm the server and a symbol query in the
new session.

Normal project trust/server approval prompts may appear on first use. These configs
do not change global agent settings. `CLAUDE.md` and `AGENTS.md` direct exploration
to short graph results, followed by targeted source inspection.

Auto-sync works while the MCP server's watcher is running. Outside an MCP session,
or if watching is unavailable, explicitly refresh after edits, pulls, or switches:

```bash
bash scripts/codegraph.sh sync
```

## Example: investigate SEND

Start with one symbol and a small result set, then inspect only the necessary edges:

```bash
bash scripts/codegraph.sh query handleSend --limit 5
bash scripts/codegraph.sh callees handleSend --limit 10
bash scripts/codegraph.sh callers Append --limit 10
bash scripts/codegraph.sh impact Append --depth 2
```

These are starting queries, not captured results. Check returned paths to distinguish
same-named methods. Relevant source entry points include `Handler.handleSend` in
`internal/core/adapters/http/chat/handler.go`, `Messages.Append` in
`internal/core/adapters/postgres/messages.go`, and `Fanout.Deliver` in
`internal/core/application/delivery/fanout.go`. Read the returned line ranges when
you need transaction ordering, error handling, or delivery behavior. Keep initial
traversal to 1–2 hops and avoid requesting the entire graph or all source bodies.

The graph is a navigation aid. Static call edges can miss or misresolve dynamic
dispatch, callbacks, and cross-process connections. In particular, follow `/send`,
`cs:<node>`, `msg.committed`, SQL/outbox behavior, and v1/v2/v3 compatibility in
source and tests. Fall back to targeted `rg` whenever a graph result is insufficient
or stale. The normal validation gate in `CLAUDE.md` still applies to changes.

## Check whether it helps

Compare equivalent sessions on the same revision, asking, for example:
“Trace SEND through dedupe, epoch fencing, persistence, and delivery; name the tests.”
Use graph-first retrieval in one session and targeted file search in the other.
Record input/context tokens, tool output size, elapsed time, and whether both answers
identify the same behavior and tests. No percentage saving is assumed for this repo.

## References

- [CodeGraph setup, indexing, and watcher behavior](https://github.com/colbymchenry/codegraph#readme)
- [CodeGraph telemetry controls](https://github.com/colbymchenry/codegraph/blob/main/TELEMETRY.md)
- [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)
- [OpenAI documentation: Codex MCP configuration](https://developers.openai.com/codex/mcp/)
