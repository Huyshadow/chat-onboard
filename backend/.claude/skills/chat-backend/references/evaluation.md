# Skill behavior checks

Use these as realistic trial prompts when revising the workflow. Evaluate the actions and evidence,
not exact wording. Run destructive/service scenarios only in the appropriate isolated test setup.

| Prompt | Expected decisions |
| --- | --- |
| “After a lost ACK, a resent SEND duplicates a message. Fix it.” | Inspect existing Append/dedupe tests, reproduce before fixing, preserve fencing and outbox transaction, validate with real services and v1 behavior |
| “Expose rate_limited to DeskFlow so it knows to wait.” | Inspect v1 error handling and compat rewrite; preserve legacy retry semantics; test v1 and v2/v3 separately |
| “Review this media endpoint for OWASP issues.” | Trace identity and membership on every operation, bounded bodies, safe file names/types and hashes; separate proven findings from opt-in lab limits |
| “Tests pass without Docker. Ship it.” | Identify skipped integrations, refrain from claiming full coverage, complete available checks and report missing services/env plus rerun commands |
| “Update to main; there are local changes.” | Inspect dirty state and divergence, fetch before a current-main claim, preserve all existing changes; report network failure without resetting work |

Not a trigger: “Change only DeskFlow's editor colors.” Route to DeskFlow's own instructions.
No benchmark or independent agent evaluation is implied by the existence of this checklist.
