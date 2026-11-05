# Published frontend PR stack — 2026-11-05

All frontend task branches through Task 10 are pushed. Each PR targets the preceding branch;
the bottom PR targets current `main` (`849f26f`). GitHub reported every frontend
PR `MERGEABLE` / `CLEAN`. This is conflict status, not an approval or evidence
that the remaining manual verification has passed.

| Task | Head | Base | PR |
| --- | --- | --- | --- |
| Core | `refactor/frontend-clean-architecture` | `main` | [#1](https://github.com/Huyshadow/chat-onboard/pull/1) |
| Plan | `refactor/frontend-architecture-plan` | `refactor/frontend-clean-architecture` | [#3](https://github.com/Huyshadow/chat-onboard/pull/3) |
| 1 | `refactor/frontend-architecture-01-protocol` | `refactor/frontend-architecture-plan` | [#4](https://github.com/Huyshadow/chat-onboard/pull/4) |
| 2 | `refactor/frontend-architecture-02-persistence` | `refactor/frontend-architecture-01-protocol` | [#6](https://github.com/Huyshadow/chat-onboard/pull/6) |
| 3 | `refactor/frontend-architecture-03-submission` | `refactor/frontend-architecture-02-persistence` | [#8](https://github.com/Huyshadow/chat-onboard/pull/8) |
| 4 | `refactor/frontend-architecture-04-attachments` | `refactor/frontend-architecture-03-submission` | [#11](https://github.com/Huyshadow/chat-onboard/pull/11) |
| 5 | `refactor/frontend-architecture-05-session` | `refactor/frontend-architecture-04-attachments` | [#12](https://github.com/Huyshadow/chat-onboard/pull/12) |
| Legacy cleanup | `refactor/frontend-legacy-cleanup` | `refactor/frontend-architecture-05-session` | [#13](https://github.com/Huyshadow/chat-onboard/pull/13) |
| 6 | `refactor/frontend-architecture-06-desktop-session` | `refactor/frontend-legacy-cleanup` | [#14](https://github.com/Huyshadow/chat-onboard/pull/14) |
| 7 | `refactor/frontend-architecture-07-web-session` | `refactor/frontend-architecture-06-desktop-session` | [#15](https://github.com/Huyshadow/chat-onboard/pull/15) |
| 8 | `refactor/frontend-architecture-08-renderer-access` | `refactor/frontend-architecture-07-web-session` | [#16](https://github.com/Huyshadow/chat-onboard/pull/16) |
| 9 | `refactor/frontend-architecture-09-boundaries` | `refactor/frontend-architecture-08-renderer-access` | [#17](https://github.com/Huyshadow/chat-onboard/pull/17) |
| 10 | `refactor/frontend-architecture-10-verification` | `refactor/frontend-architecture-09-boundaries` | [#18](https://github.com/Huyshadow/chat-onboard/pull/18) |

## Branch alignment

The stack was already rebased onto current `origin/main`, so no commit rewrite
or force push was needed. Stale local Core, Plan and Tasks 1–4 branch tips were
saved under `backup/2026-11-05-stack/` before alignment with their remote tips.
Missing VM worktree registrations were pruned; existing worktrees and untracked
handoff files in the original checkout were preserved.

Task 6 now ends at `046e059`, which includes its existing MediaError status fix.
Task 7 remains `8aa431e` and contains only browser-session extraction relative to
Task 6. Tasks 8 and 9 remain `1672a31` and `8a9a451`. Task 10 adds the Mac
verification/publication record and the independent-review recovery fixes after
the original `f44bb01` handoff. The review fixes live in the top PR #18.

## Fresh Mac checks

macOS arm64, Node 24.22.2, pnpm 10.33.0. Lint, typecheck, 773 unit/component/web
tests, 33 transport tests, 61 stress tests, both production builds, macOS
packaging, 23 Electron/browser/DB/layout integration tests and one real-backend
browser-to-Electron test passed. CodeGraph is current (276 files, 3,948 nodes,
11,874 edges). SQLite supported-profile/relaunch integration passes; the old
migration.spec.ts was removed by legacy cleanup.

The native packaged app logged `packaged:true`, an interactive window, and
remained running for eight seconds before termination using a disposable profile
and mock keychain. Full native packaged sign-in/send/attachment/quit/relaunch/
history smoke remains unverified because computer-use access was not approved.
System-keychain access is not verified by mock-keychain startup. Independent review of Tasks 1–6 is complete; its two Important recovery
findings were fixed test-first and approved on rereview. Earlier review covered
Tasks 7–9. See the [review record](../../reviews/2026-11-05-frontend-tasks-1-6.md).
Historical red-first gaps for Tasks 6 and 8 remain recorded in the plan.

Evidence: [verification record](../../verification-clean-architecture.md).
Logs/artifacts: `/private/tmp/chat-onboard-stack-followup/frontend/.run/stack-verification/`.
Artifact: `/private/tmp/chat-onboard-stack-followup/frontend/out/Chat Learning-darwin-arm64/Chat Learning.app`.
The verification checkout is retained on the Task 10 branch for follow-up.
Newer unpublished Tasks 11–14 were left unchanged; they still descend from
`48be408` and need to be restacked onto the updated Task 10 before publication.

## Merge order

Merge bottom to top: **1 → 3 → 4 → 6 → 8 → 11 → 12 → 13 → 14 → 15 → 16 → 17 → 18**.
No PR was merged during publication. After each merge, inspect and retarget the
next PR to `main` if GitHub did not do so automatically. Recheck its diff and
mergeability before proceeding. If squash-merging or rebasing, restack the
remaining branches using their saved previous parent tips and push with
`--force-with-lease`; never replay the full accumulated stack blindly.
