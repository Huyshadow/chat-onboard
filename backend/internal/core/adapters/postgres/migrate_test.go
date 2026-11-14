package postgres

import (
	"context"
	_ "embed"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
)

// preM9 is the schema as it was before ZL-M9 (the file at 1204d58): the starting point of a real
// upgrade, so the tests prove the new SQL also works on a database that already holds data.
//
//go:embed testdata/001_init_pre_m9.sql
var preM9 string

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

// requireEventsTable fails unless observation_events has the shape of spec 5.4 plus RF-1: its primary key,
// three foreign keys, the kind CHECK plus seven table CHECKs (two for frames), and five indexes. Its
// constraints are unnamed (Postgres names them), so they are counted by type on this table.
func requireEventsTable(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	ctx := context.Background()
	for typ, want := range map[string]int{"p": 1, "f": 3, "c": 8} {
		var n int
		if err := conn.QueryRow(ctx,
			`SELECT count(*) FROM pg_constraint WHERE conrelid = 'observation_events'::regclass AND contype = $1`,
			typ).Scan(&n); err != nil || n != want {
			t.Errorf("observation_events constraints of type %q = %d (err %v), want %d", typ, n, err, want)
		}
	}
	for _, idx := range []string{"observation_events_dedupe", "observation_events_one_created",
		"observation_events_revision", "observation_events_usage", "observation_events_frame_usage"} {
		var n int
		if err := conn.QueryRow(ctx,
			`SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1`,
			idx).Scan(&n); err != nil || n != 1 {
			t.Errorf("index %s: count=%d err=%v, want 1 in this schema", idx, n, err)
		}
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
	requireEventsTable(t, conn)
	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}

// TestUpgradeBackfillsIdentity: a database created before ZL-M9 already holds senders and members
// that the new FKs require to exist. The migration must backfill them first, or adding the FK fails.
func TestUpgradeBackfillsIdentity(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES (5, 1, gen_random_uuid(), 'zed', 'tablet', 'z-1', 'hi', 0)`)
	mustExec(t, conn, `INSERT INTO conv_members (conv_id, user_id) VALUES (5, 'zed')`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	rows, err := conn.Query(context.Background(),
		`SELECT user_id, display_name, password_hash IS NULL FROM users ORDER BY user_id`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var id, name string
		var noPassword bool
		if err := rows.Scan(&id, &name, &noPassword); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%s/%s/nopw=%v", id, name, noPassword))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := "alice/alice/nopw=true bob/bob/nopw=true carol/carol/nopw=true zed/zed/nopw=true"
	if strings.Join(got, " ") != want {
		t.Fatalf("users = %v, want %s", got, want)
	}

	var platform string
	if err := conn.QueryRow(context.Background(),
		`SELECT platform FROM devices WHERE user_id = 'zed' AND device_id = 'tablet'`).Scan(&platform); err != nil {
		t.Fatalf("zed/tablet was not backfilled into devices: %v", err)
	}
	if platform != "unknown" {
		t.Fatalf("backfilled platform = %q, want unknown", platform)
	}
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
}

// TestUpgradeBackfillsConversations: members and messages that predate the conversations table
// get a row each: exactly two members is a direct chat, anything else a group, and every one gets
// its event counter at 1 (one past its events: conv 5 has one message, so 2). The FKs are added after the backfill, or they would fail on this data.
func TestUpgradeBackfillsConversations(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES (5, 1, gen_random_uuid(), 'zed', 'tablet', 'z-1', 'hi', 0)`)
	mustExec(t, conn, `INSERT INTO conv_members (conv_id, user_id) VALUES (5, 'zed')`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	rows, err := conn.Query(context.Background(),
		`SELECT c.conv_id, c.kind, e.next_event_seq FROM conversations c
		 LEFT JOIN conv_event_counter e USING (conv_id) ORDER BY c.conv_id`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var id, next int64
		var kind string
		if err := rows.Scan(&id, &kind, &next); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%d/%s/next=%d", id, kind, next))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	// conv 5 holds one message, whose backfilled message_created event moves its counter to 2.
	want := "1/direct/next=1 2/group/next=1 5/group/next=2"
	if strings.Join(got, " ") != want {
		t.Fatalf("conversations = %v, want %s", got, want)
	}
	requireConstraints(t, conn, map[string]string{
		"conv_members_conv_fk":             "conv_members",
		"messages_conv_fk":                 "messages",
		"conv_members_role_check":          "conv_members",
		"conv_members_left_check":          "conv_members",
		"conv_members_receipt_check":       "conv_members",
		"messages_reaction_revision_check": "messages",
	})
}

// TestUpgradeAddsReactionRevision: messages that predate ZL-M9 get reaction_revision 0 and keep
// everything else, recalled_at included; the reacts tables arrive seeded, and a second run adds
// nothing.
func TestUpgradeAddsReactionRevision(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, recalled_at) VALUES (1, 1, gen_random_uuid(), 'alice', 'phone', 'r-1', '', 0,
		timestamptz '2026-01-02 03:04:05+00'), (1, 2, gen_random_uuid(), 'alice', 'phone', 'r-2', 'hi', 0, NULL)`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	var rev1, rev2 int64
	var recalled1 *time.Time
	var recalled2 *time.Time
	ctx := context.Background()
	if err := conn.QueryRow(ctx, `SELECT reaction_revision, recalled_at FROM messages WHERE seq = 1`).Scan(&rev1, &recalled1); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, `SELECT reaction_revision, recalled_at FROM messages WHERE seq = 2`).Scan(&rev2, &recalled2); err != nil {
		t.Fatal(err)
	}
	if rev1 != 0 || rev2 != 0 {
		t.Fatalf("reaction_revision = %d, %d, want 0, 0", rev1, rev2)
	}
	if recalled1 == nil || !recalled1.Equal(time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)) || recalled2 != nil {
		t.Fatalf("recalled_at = %v, %v, want the original timestamp and NULL", recalled1, recalled2)
	}
	var seeded int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE status = 'published' AND asset_version = 1`).Scan(&seeded); err != nil || seeded != 6 {
		t.Fatalf("seeded published reacts = %d (err %v), want 6", seeded, err)
	}
	requireConstraints(t, conn, map[string]string{"messages_reaction_revision_check": "messages"})
}

// TestUpgradeKeepsPendingOutbox: an outbox row still pending when the migration runs must survive
// the key change and be keyed by its message's creation event, not dropped. After the migration the
// primary key is (conv_id, event_seq), so a second row for the same message (what a reaction will
// add) no longer collides, and the partition index follows the key.
func TestUpgradeKeepsPendingOutbox(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES
		(5, 1, gen_random_uuid(), 'zed', 'tablet', 'z-1', 'one', 0),
		(5, 2, gen_random_uuid(), 'zed', 'tablet', 'z-2', 'two', 0)`)
	mustExec(t, conn, `INSERT INTO outbox (conv_id, seq) VALUES (5, 2)`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	ctx := context.Background()
	var seq, eventSeq int64
	if err := conn.QueryRow(ctx, `SELECT seq, event_seq FROM outbox WHERE conv_id = 5`).Scan(&seq, &eventSeq); err != nil {
		t.Fatalf("pending outbox row lost by the migration: %v", err)
	}
	if seq != 2 || eventSeq != 2 {
		t.Fatalf("outbox row = (seq %d, event_seq %d), want (2, 2): its message's creation event", seq, eventSeq)
	}

	var pk string
	if err := conn.QueryRow(ctx,
		`SELECT string_agg(a.attname, ',' ORDER BY a.attname)
		   FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
		  WHERE i.indrelid = 'outbox'::regclass AND i.indisprimary`).Scan(&pk); err != nil {
		t.Fatal(err)
	}
	if pk != "conv_id,event_seq" {
		t.Fatalf("outbox primary key = %s, want conv_id,event_seq", pk)
	}

	var def string
	if err := conn.QueryRow(ctx, `SELECT pg_get_indexdef('outbox_part'::regclass)`).Scan(&def); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(def, "(part, conv_id, event_seq)") {
		t.Fatalf("outbox_part = %s, want it to end in (part, conv_id, event_seq)", def)
	}

	// The point of the new key: a second row for message 2 (a later reaction event).
	mustExec(t, conn, `INSERT INTO outbox (conv_id, seq, event_seq) VALUES (5, 2, 3)`)
}
