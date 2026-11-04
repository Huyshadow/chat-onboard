# Agent output contract

Use this format for final implementation reports and delegated handoffs. Short answers can compress
it to a few paragraphs; preserve the evidence fields that apply. Do not use it for routine progress
updates or force an empty section into a simple answer.

## Result

State what now works, or what remains incomplete. Name the repository, branch, base commit and dirty
state when reporting code or test results. Distinguish your edits from pre-existing changes.

## Changes

List the meaningful behavior changes with file links. For a bug, state the trigger, previous outcome,
new outcome and reproducing regression test. For a review, list findings before general observations:

`[severity] path:line — trigger → failure → impact; evidence; smallest recommended correction`

Use critical for data loss/exposure, important for incorrect/stuck behavior, and minor for limited
impact. Separate confirmed failures, plausible risks and deliberate documented limits. An empty
review says “No confirmed findings” and states what was inspected.

## Verification

| Command or check | Status | Evidence |
| --- | --- | --- |
| Exact command | passed / failed / blocked / not run | Exit code; passed, failed and skipped counts when available; log/artifact path |

Include runtime versions and relevant env-var names (never secrets), permissions and infrastructure.
Classify setup failures separately from application assertions. A command not reached is “not run”.
A successful exit with skipped integration tests proves only the cases that ran. Do not infer a pass
from absence of output, or claim a fresh benchmark using historical numbers.

## Remaining work

State skipped coverage, unresolved findings and concrete next commands. Say whether remote main was
freshly fetched, whether changes were committed/pushed and whether services remain running, when
relevant. Do not silently turn blocked coverage into a green result.

For a handoff, also include the user's active goal, decisions/assumptions, changed files, regression
test state, log locations and the next actionable step. A receiving agent should not need chat history.
