# Pre-extraction client contracts

Captured from the existing State and keyFile JSON tags in Task 1. These are synthetic test records, never live user files. Key bytes are deliberately short codec samples, not usable cryptographic keys. Tests exercise JSON persistence, not cryptographic validity. Client state includes pending ciphertext, attachment and recall, ordered across conversations, with stable incarnation and device sequences. Task 12 must keep these files readable and preserve their encoded fields.

## Client state goldens (R9a)

`client-state-goldens/` holds the exact bytes the ORIGINAL `cli.State` wrote, so `TestClientStateFileRoundTrip` (in `internal/client/adapters/filesystem`) compares against something the new code did not produce.

How they were generated: the untouched `internal/cli/state.go` from branch `refactor/backend-units-R8` (the last commit before R9a) was built as a stand-alone `package main` with a tiny driver (copy the input to a temp file, `LoadState(temp)`, `Save()`, print `st.Inc`), once per input. Inputs: `../client-state.json` (an existing incarnation), `legacy-upgrade.in.json` (no `inc`, no `dev_seqs`, three pending messages in two conversations, one with `"sealed":""`), `outbox-null.in.json` and `outbox-empty.in.json`. Outputs: the `*.golden.json` files. In `legacy-upgrade.golden.json` the one freshly generated incarnation (a random UUID) was replaced everywhere with `00000000-0000-4000-8000-000000000001`; the test applies the same replacement to its own output and, separately, asserts the incarnation is fresh (not that value, different on every load) and equal on every upgraded pending message.

### v6 (v1/2): dev_seq and incarnations are gone

Protocol v6 removed `dev_seq` and the client incarnation (one SEND_BATCH in flight per conversation keeps the order). The goldens were then rewritten BY HAND from the legacy ones by deleting exactly the `dev_seq`, `inc` and `dev_seqs` fields (and the `"sealed":""` the M1 input carried, which the legacy code already omitted); every other byte is the legacy output. `existing-incarnation.golden.json` became `v5-file.golden.json` (input `../client-state.json`, a v5 file whose dev_seq/inc must load and be dropped on save), and `legacy-upgrade.*` became `m1-file.*` (an M1 file with neither, which now loads unchanged instead of being numbered).
