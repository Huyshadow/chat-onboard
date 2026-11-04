# CodeGraph

The project wrapper installs the pinned `@colbymchenry/codegraph@1.6.2` under `.run/codegraph/` and indexes this frontend under `.codegraph/`. Both directories are ignored. Telemetry is disabled by the wrapper; no global installation is needed.

Run from the frontend package:

```sh
bash scripts/codegraph.sh setup
bash scripts/codegraph.sh status
bash scripts/codegraph.sh query createChatEngine --limit 5
bash scripts/codegraph.sh callers createChatEngine --limit 10
bash scripts/codegraph.sh impact createChatEngine --depth 2
bash scripts/codegraph.sh sync
```

`setup` requires npm and network access; it installs once and then initializes or refreshes the index. Each worktree has its own installation and index. Run `sync` after edits, then `status` to check freshness. The stdio MCP entry point is `bash scripts/codegraph.sh serve --mcp`; the CLI also works without an MCP connection.

Use symbol queries and callers to narrow the reading, then inspect the actual source and existing tests. The graph is a static aid: dynamic MessagePort routing, dependency injection, protocol traffic and external backend behavior need source inspection and runtime tests. Graph success is not application verification.
