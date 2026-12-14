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

// ReactLogDrop removes the message totals after all application readers have moved to react_ops.
//
//go:embed 006_react_totals_drop.sql
var ReactLogDrop string

// MoreBuiltinReacts seeds twenty more builtin reacts. It runs on every migrate, after the historical
// block below, and inserts nothing that is already there.
//
//go:embed 007_more_builtin_reacts.sql
var MoreBuiltinReacts string

// ReactParts adds reacts.parts (the files of a react version, by part name) with a GIN index, and
// backfills custom reacts from still_media_id / media_id. Idempotent, so it runs on every migrate.
//
//go:embed 008_react_parts.sql
var ReactParts string

// SixMoreBuiltinReacts seeds the last six builtin reacts (ids ...0027-0032). Like 007 it runs on every
// migrate and inserts nothing that is already there.
//
//go:embed 009_six_more_builtin_reacts.sql
var SixMoreBuiltinReacts string

// LegacySQL is the historical schema prefix. Keep these files intact so upgrade tests can apply
// the exact schema that existed before reaction totals were removed.
var LegacySQL = Init + "\n" + ReactPull + "\n" + ReactEmptyClear + "\n" + ReactLog + "\n" + ReactLogWatermark

// SQL applies the historical schema and cutover only until 006 has removed react_ops.rev. A later
// run sees the final schema and skips the whole historical prefix, avoiding temporary DDL and
// preserving the final conv_events view and its grants. The unique outer dollar tag lets the
// embedded files keep their own DO $$ blocks. The statements after it (007 on) are idempotent and always run.
var SQL = `DO $chat_migrate$
BEGIN
    IF NOT (EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = 'id')
            AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                             WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = 'rev')) THEN
        EXECUTE $chat_schema$` + LegacySQL + "\n" + ReactLogDrop + `$chat_schema$;
    END IF;
END $chat_migrate$;
` + MoreBuiltinReacts + "\n" + ReactParts + "\n" + SixMoreBuiltinReacts
