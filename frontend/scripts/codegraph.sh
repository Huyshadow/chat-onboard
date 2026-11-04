#!/usr/bin/env bash
# Keep code exploration local to this teaching repo: the CLI lives under .run/,
# and the generated graph lives under .codegraph/. Neither belongs in source control.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
REPO_ROOT=$(pwd)
CODEGRAPH_PACKAGE=@colbymchenry/codegraph
CODEGRAPH_VERSION=1.6.2
TOOL_DIR="$REPO_ROOT/.run/codegraph/$CODEGRAPH_VERSION"
CLI="$TOOL_DIR/node_modules/.bin/codegraph"
export CODEGRAPH_TELEMETRY=0

if [[ $# -eq 0 || ${1:-} == help || ${1:-} == --help ]]; then
  cat <<'USAGE'
Usage: bash scripts/codegraph.sh <command> [arguments]

  setup                         Install the pinned CLI, then initialize or sync
  status                        Show index status
  sync                          Refresh after edits outside an MCP session
  query handleSend --limit 5     Find symbols without reading whole files
  callers Append --limit 10     Find callers
  callees handleSend --limit 10  Find callees
  impact Append --depth 2       Inspect the affected path
  serve --mcp                   Agent stdio entry point (not interactive)

Setup requires npm and network access. Later commands use the local installation.
See docs/codegraph.md for the retrieval workflow and limitations.
USAGE
  exit 0
fi

if [[ $1 == setup ]]; then
  if [[ $# -ne 1 ]]; then
    echo 'Usage: bash scripts/codegraph.sh setup' >&2
    exit 2
  fi
  if [[ ! -x "$CLI" ]]; then
    command -v npm >/dev/null 2>&1 || { echo 'Setup requires Node.js and npm.' >&2; exit 1; }
    npm install --prefix "$TOOL_DIR" --cache "$REPO_ROOT/.run/codegraph/npm-cache" \
      --no-audit --no-fund --fetch-retries=0 --fetch-timeout=20000 \
      "$CODEGRAPH_PACKAGE@$CODEGRAPH_VERSION"
  fi
  if [[ -f "$REPO_ROOT/.codegraph/codegraph.db" ]]; then
    exec "$CLI" sync "$REPO_ROOT"
  fi
  exec "$CLI" init "$REPO_ROOT"
fi

if [[ ! -x "$CLI" ]]; then
  echo 'CodeGraph is not installed here. Run: bash scripts/codegraph.sh setup' >&2
  exit 1
fi

# exec preserves stdin/stdout for MCP and lets the agent manage the server lifecycle.
exec "$CLI" "$@"
