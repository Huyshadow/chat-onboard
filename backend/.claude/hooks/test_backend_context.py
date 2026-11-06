import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("backend_context", Path(__file__).with_name("backend-context.py"))
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)


class BackendContextTests(unittest.TestCase):
    def test_start_events_supply_shared_output_and_test_isolation_context(self):
        for event in ("SessionStart", "SubagentStart"):
            output = hook.run({"hook_event_name": event})["hookSpecificOutput"]
            self.assertEqual(output["hookEventName"], event)
            self.assertIn("docs/agent-output.md", output["additionalContext"])
            self.assertIn("dedicated test DB", output["additionalContext"])

    def test_format_check_reads_without_rewriting_and_handles_spaces(self):
        with tempfile.TemporaryDirectory(prefix="chat hook ") as folder:
            root = Path(folder)
            (root / "go.mod").write_text("module example.com/test\n")
            (root / "CLAUDE.md").write_text("rules\n")
            target = root / "space file.go"
            original = "package main\nfunc main(){println(1)}\n"
            target.write_text(original)
            output = hook.run({"hook_event_name": "PostToolUse", "tool_name": "Write", "cwd": folder,
                               "tool_input": {"file_path": str(target)}})
            self.assertIn("formatting is needed", output["hookSpecificOutput"]["additionalContext"])
            self.assertEqual(target.read_text(), original)

    def test_nested_working_directory_resolves_relative_file(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "go.mod").write_text("module example.com/test\n")
            (root / "CLAUDE.md").write_text("rules\n")
            nested = root / "internal"
            nested.mkdir()
            (nested / "ok.go").write_text("package internal\n")
            self.assertEqual(hook.run({"hook_event_name": "PostToolUse", "tool_name": "Edit", "cwd": str(nested),
                                       "tool_input": {"file_path": "ok.go"}}), {})

    def test_symlink_escape_is_not_checked(self):
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as other:
            root = Path(folder)
            (root / "go.mod").touch()
            (root / "CLAUDE.md").touch()
            outside = Path(other) / "outside.go"
            outside.write_text("package outside\n")
            (root / "linked.go").symlink_to(outside)
            with patch.object(hook.subprocess, "run") as command:
                self.assertEqual(hook.run({"hook_event_name": "PostToolUse", "tool_name": "Edit", "cwd": folder,
                                           "tool_input": {"file_path": "linked.go"}}), {})
                command.assert_not_called()

    def test_unavailable_formatter_produces_actionable_context(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "go.mod").touch()
            (root / "CLAUDE.md").touch()
            (root / "file.go").write_text("package main\n")
            for failure in (FileNotFoundError(), subprocess.TimeoutExpired("gofmt", 5)):
                with patch.object(hook.subprocess, "run", side_effect=failure):
                    output = hook.run({"hook_event_name": "PostToolUse", "tool_name": "Edit", "cwd": folder,
                                       "tool_input": {"file_path": "file.go"}})
                    self.assertIn("could not be checked", output["hookSpecificOutput"]["additionalContext"])

    def test_unrelated_and_malformed_inputs_do_nothing(self):
        for payload in ({}, {"hook_event_name": "Stop"},
                        {"hook_event_name": "PostToolUse", "tool_name": "Bash"},
                        {"hook_event_name": "PostToolUse", "tool_name": "Edit", "cwd": None},
                        {"hook_event_name": "PostToolUse", "tool_name": "Write", "tool_input": "invalid"}):
            self.assertEqual(hook.run(payload), {})


if __name__ == "__main__":
    unittest.main()
