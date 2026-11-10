# Knowledge graph dashboard

The Understand-Anything plugin builds a knowledge graph of this repo (files, functions, layers, guided tour) and serves an interactive dashboard for it.

The graph is stored in `.ua/knowledge-graph.json` (gitignored). Generate or refresh it with the `/understand` command in Claude Code (`--full` forces a rebuild).

## Start the dashboard from the command line

Run from the repo (or worktree) root so `$GRAPH_DIR` points at the directory that contains `.ua/`:

```bash
export GRAPH_DIR="$(pwd)"
cd ~/.claude/plugins/cache/understand-anything/understand-anything/<version>/packages/dashboard
GRAPH_DIR="$GRAPH_DIR" npx vite --host 127.0.0.1 --port 5199 --strictPort
```

- Replace `<version>` with the installed plugin version (for example `2.9.8`).
- `--port` picks the port. Without it, Vite uses 5173 and moves to the next free port if it is taken. `--strictPort` fails instead of moving.
- The terminal prints `Dashboard URL: http://127.0.0.1:<port>/?token=<token>`. Open that full URL: the token is required to load the graph and may change on each start.
- Stop it with `Ctrl+C`.

Alternatively, run `/understand-anything:understand-dashboard` in Claude Code, which does the same and prints the URL.
