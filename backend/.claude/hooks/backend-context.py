import json
from pathlib import Path
import subprocess
import sys


def context(event, message):
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": message}}


def run(payload):
    event = payload.get("hook_event_name")
    if event in ("SessionStart", "SubagentStart"):
        return context(event, "Read AGENTS.md and CLAUDE.md. Use .claude/skills/chat-backend/SKILL.md for backend work. "
                       "All agents report using docs/agent-output.md: result, changes, command evidence with counts/skips, "
                       "and remaining work. Preserve dirty changes. Test packages serially against the dedicated test DB; "
                       "never overlap shared container chaos or packaged Electron runs.")
    if event != "PostToolUse" or payload.get("tool_name") not in ("Edit", "Write"):
        return {}
    cwd_value = payload.get("cwd", ".")
    tool_input = payload.get("tool_input", {})
    if not isinstance(cwd_value, str) or not isinstance(tool_input, dict):
        return {}
    cwd = Path(cwd_value).resolve()
    root = next((p for p in (cwd, *cwd.parents) if (p / "go.mod").is_file() and (p / "CLAUDE.md").is_file()), None)
    name = tool_input.get("file_path")
    if root is None or not isinstance(name, str):
        return {}
    path = (cwd / name).resolve()
    if not path.is_relative_to(root) or path.suffix != ".go" or not path.is_file():
        return {}
    try:
        result = subprocess.run(["gofmt", "-l", str(path)], capture_output=True, text=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return context(event, "Go formatting could not be checked. Run gofmt on changed Go files before verification.")
    if result.returncode != 0:
        return context(event, "gofmt could not parse " + str(path.relative_to(root)) + ". Resolve syntax before verification.")
    if result.stdout.strip():
        return context(event, "Go formatting is needed for " + str(path.relative_to(root)) + ". Format it before verification.")
    return {}


if __name__ == "__main__":
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        payload = {}
    print(json.dumps(run(payload) if isinstance(payload, dict) else {}))
