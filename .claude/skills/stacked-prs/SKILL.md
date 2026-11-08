---
name: stacked-prs
description: Push a chain of refactor branches and open one stacked draft PR per branch, each based on the previous one. Use when asked to turn a refactor into stacked PRs.
---

Arguments: the branch prefix or an explicit ordered list of branches. If none is given, ask once.

1. List the local branches in stack order (each branch is built on the previous one). Confirm the order with `git log --oneline --graph --decorate` if it is unclear.
2. For each branch run `gh pr list --head <branch> --state all` and report any existing PRs. Do not create duplicates. Tell me before touching an existing PR.
3. Push each branch: `git push -u origin <branch>`.
4. Create draft PRs: `gh pr create --draft --base <previous-branch> --head <branch>`. The first PR targets `main`. Title each PR after its task, and describe purpose, changes, testing, and the PR it depends on.
5. Finish with a table: PR number, branch, base, URL.

Rules:
- Draft PRs only. Never mark ready for review or merge.
- Stop and report if a push or PR creation fails. Do not force-push.
