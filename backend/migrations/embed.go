// Package migrations ships the schema inside the binary, so `zalo migrate` works from any
// directory and the tests can create the schema without knowing file paths.
package migrations

import _ "embed"

// SQL is the whole schema plus seed data. It is idempotent (IF NOT EXISTS, ON CONFLICT),
// so running migrate twice is harmless.
//
//go:embed 001_init.sql
var SQL string
