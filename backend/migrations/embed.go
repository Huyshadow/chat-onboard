// Package migrations ships the schema inside the binary, so `chat migrate` works from any
// directory and the tests can create the schema without knowing file paths.
package migrations

import _ "embed"

// Init is the first schema file: the whole schema as of protocol v9, plus seed data.
//
//go:embed 001_init.sql
var Init string

// ReactPull takes reactions off the pts log (protocol v10): no react / react_read kinds in
// user_updates, no react_ops.effect, one index for "latest reaction on my messages".
//
//go:embed 002_react_pull.sql
var ReactPull string

// ReactEmptyClear lets react_ops record a clear that removed nothing (status ok, rev 0), so its
// resend is a replay.
//
//go:embed 003_react_empty_clear.sql
var ReactEmptyClear string

// ReactLog is the additive half of the react log: react_ops gets its seq (id) and txid, two
// indexes, and may hold an ok row without a rev. Nothing the old write path uses is dropped.
//
//go:embed 004_react_log.sql
var ReactLog string

// ReactLogWatermark gives every conversation react_pruned_seq: the newest react_ops id the retention job
// deleted for it, so the log read can tell pruned rows from a cursor that never read anything.
//
//go:embed 005_react_log_watermark.sql
var ReactLogWatermark string

// SQL is the whole schema plus seed data. Every file is idempotent (IF NOT EXISTS, ON CONFLICT,
// guarded DO blocks), so running migrate twice is harmless.
var SQL = Init + "\n" + ReactPull + "\n" + ReactEmptyClear + "\n" + ReactLog + "\n" + ReactLogWatermark
