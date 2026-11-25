package postgres

import (
	"context"
	_ "embed"
	"regexp"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
)

// applyIn creates a fresh schema for this test, opens a dedicated connection whose search_path is
// ONLY that schema, runs each sql string on it, and returns the connection. The schema is dropped
// when the test ends.
//
// Why a private schema: migration tests need an empty database, but the shared test tables hold
// every other test's rows. Because the path names no other schema, every unqualified CREATE,
// ALTER and lookup in the migration lands here, and the shared tables are never touched.
// (The public schema DOES already hold the same objects, constraints included; the migration's
// guards must therefore look at the right table, see the ZL-M9 header in 001_init.sql.)
func applyIn(t *testing.T, schema string, sql ...string) *pgx.Conn {
	t.Helper()
	if !regexp.MustCompile(`^[a-z0-9_]+$`).MatchString(schema) {
		t.Fatalf("schema name %q must be lowercase letters, digits and underscores", schema)
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		conn.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
		conn.Close(context.Background())
	})
	// A crashed earlier run may have left the schema behind; start clean.
	for _, q := range []string{
		"DROP SCHEMA IF EXISTS " + schema + " CASCADE",
		"CREATE SCHEMA " + schema,
		"SET search_path TO " + schema,
	} {
		if _, err := conn.Exec(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	for _, q := range sql {
		if _, err := conn.Exec(ctx, q); err != nil {
			t.Fatalf("apply sql in %s: %v", schema, err)
		}
	}
	return conn
}

// schemaFor names the private schema of a test.
func schemaFor(t *testing.T) string {
	return "m9_" + strings.ToLower(strings.TrimPrefix(t.Name(), "Test"))
}

// constraintSnapshot lists every constraint (name and definition) and every index definition of
// the connection's schema, sorted. Two snapshots being equal means a second migration run
// changed nothing.
func constraintSnapshot(t *testing.T, conn *pgx.Conn) string {
	t.Helper()
	ctx := context.Background()
	var lines []string
	for _, q := range []string{
		`SELECT conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
		 WHERE connamespace = current_schema()::regnamespace ORDER BY 1`,
		`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY 1`,
	} {
		rows, err := conn.Query(ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var s string
			if err := rows.Scan(&s); err != nil {
				t.Fatal(err)
			}
			lines = append(lines, s)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
	}
	return strings.Join(lines, "\n")
}

// mustExec runs one statement and fails the test on error.
func mustExec(t *testing.T, conn *pgx.Conn, sql string, args ...any) {
	t.Helper()
	if _, err := conn.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// requireConstraints fails unless every named constraint exists in the connection's schema, on
// the table it belongs to. A guard that skips every ADD CONSTRAINT would otherwise let the
// migration tests pass without the constraints being there at all.
func requireConstraints(t *testing.T, conn *pgx.Conn, want map[string]string) {
	t.Helper()
	for name, table := range want {
		var n int
		err := conn.QueryRow(context.Background(),
			`SELECT count(*) FROM pg_constraint
			 WHERE conname = $1 AND conrelid = $2::regclass`, name, table).Scan(&n)
		if err != nil || n != 1 {
			t.Errorf("constraint %s on %s: count=%d err=%v, want exactly 1 in this schema", name, table, n, err)
		}
	}
}

// requireQueueTables fails unless the v2 fan-out objects exist: 16 fanout_partition rows (one
// per queue.Partitions) and the tables the save and the fan-out worker write.
func requireQueueTables(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	var parts, tables int
	if err := conn.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM fanout_partition),
		(SELECT count(*) FROM pg_tables WHERE schemaname = current_schema()
		  AND tablename IN ('fanout_tasks', 'device_queue', 'device_queue_head', 'reaction_changes'))`).Scan(&parts, &tables); err != nil {
		t.Fatal(err)
	}
	if parts != 16 || tables != 4 {
		t.Fatalf("fanout_partition rows = %d (want 16), v2 tables = %d (want 4)", parts, tables)
	}
}

// TestMigrateTwiceIsNoop: the single schema file is rerun on every `chat migrate` and every test
// reset, so a second run must change nothing, constraints and indexes included.
func TestMigrateTwiceIsNoop(t *testing.T) {
	conn := applyIn(t, schemaFor(t), migrations.SQL)
	requireConstraints(t, conn, map[string]string{
		"conv_members_user_fk":             "conv_members",
		"messages_sender_device_fk":        "messages",
		"conv_members_conv_fk":             "conv_members",
		"messages_conv_fk":                 "messages",
		"conv_members_role_check":          "conv_members",
		"conv_members_left_check":          "conv_members",
		"conv_members_receipt_check":       "conv_members",
		"messages_reaction_revision_check": "messages",
	})
	requireQueueTables(t, conn)
	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}




