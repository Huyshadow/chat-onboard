# Source notes

Reviewed 2026-10-25. This is an original repo-specific workflow informed by these upstream sources;
their full skills are not vendored or required. No third-party hooks or install scripts are executed.

- [Superpowers brainstorming](https://github.com/obra/superpowers/blob/main/skills/brainstorming/SKILL.md):
  inspect context first and resolve consequential design ambiguity. Local adaptation keeps routine,
  already authorized fixes moving without adding a universal design-approval gate.
- [Anthropic skill creator](https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md):
  precise skill triggers, progressive references and realistic behavior checks.
- [OWASP REST security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html),
  [authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html), and
  [file upload](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html): boundary-specific
  review prompts, scoped to this repo's deliberate learning defaults.
- [Claude Code hooks](https://code.claude.com/docs/en/hooks) and
  [subagents](https://code.claude.com/docs/en/sub-agents): project settings, JSON context output,
  project agent files and preloaded skills. Hooks supplement agent instructions; they do not prove tests ran.
