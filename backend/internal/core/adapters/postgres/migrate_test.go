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

// TestMigrateTwiceIsNoop: the single schema file is rerun on every `chat migrate` and every test
// reset, so a second run must change nothing, constraints and indexes included.
func TestMigrateTwiceIsNoop(t *testing.T) {
	conn := applyIn(t, schemaFor(t), migrations.SQL)
	requireConstraints(t, conn, map[string]string{
		"conv_members_user_fk":       "conv_members",
		"messages_sender_device_fk":  "messages",
		"conv_members_conv_fk":       "conv_members",
		"messages_conv_fk":           "messages",
		"conv_members_role_check":    "conv_members",
		"conv_members_left_check":    "conv_members",
		"conv_members_receipt_check": "conv_members",
	})
	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}

// TestMigration006Idempotent: after 006 has removed rev, the whole embedded SQL must still be
// safe to execute. The rerun preserves both the reaction log and the seeded catalogue.
func TestMigration006Idempotent(t *testing.T) {
	conn := applyIn(t, schemaFor(t), migrations.SQL)
	ctx := context.Background()
	for _, q := range []string{
		`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'reaction_revision'`,
		`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = 'rev'`,
		`SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'message_reactions'`,
		`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'conv_events' AND column_name = 'rev'`,
	} {
		var n int
		if err := conn.QueryRow(ctx, q).Scan(&n); err != nil || n != 0 {
			t.Fatalf("legacy schema object remains: %s => %d, %v", q, n, err)
		}
	}
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'conv_events' AND column_name = 'id'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("conv_events.id count = %d, %v; want 1", n, err)
	}
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'migration') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
		VALUES ('alice', 'migration', 'kept', 1, 1, 'like', 'add', 'ok', 1)`)
	var seeded int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE owner_id IS NULL`).Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	mustExec(t, conn, migrations.SQL)
	var kept, seededAfter int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM react_ops WHERE client_react_id = 'kept'`).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE owner_id IS NULL`).Scan(&seededAfter); err != nil {
		t.Fatal(err)
	}
	if kept != 1 || seededAfter != seeded {
		t.Fatalf("rerun changed data: kept ops=%d seed reacts=%d want 1/%d", kept, seededAfter, seeded)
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
		"conv_members_user_fk":       "conv_members",
		"messages_sender_device_fk":  "messages",
		"conv_members_conv_fk":       "conv_members",
		"messages_conv_fk":           "messages",
		"conv_members_role_check":    "conv_members",
		"conv_members_left_check":    "conv_members",
		"conv_members_receipt_check": "conv_members",
	})
}

// TestUpgradeBackfillsConversations: members and messages that predate the conversations table
// get a row each: exactly two members is a direct chat, anything else a group. The FKs are added
// after the backfill, or they would fail on this data.
func TestUpgradeBackfillsConversations(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES (5, 1, gen_random_uuid(), 'zed', 'tablet', 'z-1', 'hi', 0)`)
	mustExec(t, conn, `INSERT INTO conv_members (conv_id, user_id) VALUES (5, 'zed')`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	rows, err := conn.Query(context.Background(),
		`SELECT conv_id, kind FROM conversations ORDER BY conv_id`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var id int64
		var kind string
		if err := rows.Scan(&id, &kind); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%d/%s", id, kind))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := "1/direct 2/group 5/group"
	if strings.Join(got, " ") != want {
		t.Fatalf("conversations = %v, want %s", got, want)
	}
	requireConstraints(t, conn, map[string]string{
		"conv_members_conv_fk":       "conv_members",
		"messages_conv_fk":           "messages",
		"conv_members_role_check":    "conv_members",
		"conv_members_left_check":    "conv_members",
		"conv_members_receipt_check": "conv_members",
	})
}

// TestMigration006DropsTotals: the cutover removes old counts and revisions while preserving
// message recall state and the built-in catalogue.
func TestMigration006DropsTotals(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, recalled_at) VALUES (1, 1, gen_random_uuid(), 'alice', 'phone', 'r-1', '', 0,
		timestamptz '2026-01-02 03:04:05+00'), (1, 2, gen_random_uuid(), 'alice', 'phone', 'r-2', 'hi', 0, NULL)`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	var recalled1 *time.Time
	var recalled2 *time.Time
	ctx := context.Background()
	if err := conn.QueryRow(ctx, `SELECT recalled_at FROM messages WHERE server_id = 1`).Scan(&recalled1); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, `SELECT recalled_at FROM messages WHERE server_id = 2`).Scan(&recalled2); err != nil {
		t.Fatal(err)
	}
	if recalled1 == nil || !recalled1.Equal(time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)) || recalled2 != nil {
		t.Fatalf("recalled_at = %v, %v, want the original timestamp and NULL", recalled1, recalled2)
	}
	var seeded int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE status = 'published' AND asset_version = 1`).Scan(&seeded); err != nil || seeded != 26 {
		// 001 seeds six, 007 twenty more; running SQL twice adds none.
		t.Fatalf("seeded published reacts = %d (err %v), want 26", seeded, err)
	}
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'reaction_revision'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("reaction_revision columns = %d, %v, want 0", n, err)
	}
}

// TestUpgradeKeepsPendingOutbox: an outbox row still pending when the migration runs must survive
// the key change, not be dropped. After the migration the primary key is
// (conv_id, server_id, kind, rev), so a second row for the same message (a later react) no longer
// collides, and the partition index is back on (part, conv_id, server_id).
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
	var seq, rev int64
	var kind string
	if err := conn.QueryRow(ctx, `SELECT server_id, kind, rev FROM outbox WHERE conv_id = 5`).Scan(&seq, &kind, &rev); err != nil {
		t.Fatalf("pending outbox row lost by the migration: %v", err)
	}
	if seq != 2 || kind != "message" || rev != 0 {
		t.Fatalf("outbox row = (server_id %d, %s, rev %d), want (2, message, 0)", seq, kind, rev)
	}

	var pk string
	if err := conn.QueryRow(ctx,
		`SELECT string_agg(a.attname, ',' ORDER BY a.attname)
		   FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
		  WHERE i.indrelid = 'outbox'::regclass AND i.indisprimary`).Scan(&pk); err != nil {
		t.Fatal(err)
	}
	if pk != "conv_id,kind,rev,server_id" {
		t.Fatalf("outbox primary key = %s, want conv_id,kind,rev,server_id", pk)
	}

	var def string
	if err := conn.QueryRow(ctx, `SELECT pg_get_indexdef('outbox_part'::regclass)`).Scan(&def); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(def, "(part, conv_id, server_id)") {
		t.Fatalf("outbox_part = %s, want it to end in (part, conv_id, server_id)", def)
	}

	// The point of the key: a second row for message 2 (a later react row).
	mustExec(t, conn, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES (5, 2, 'react', 1)`)
}

// TestMigrate008ReactParts: 008 adds reacts.parts (default {}), indexes it, and backfills a custom
// react written before 008 (still_media_id -> idle, media_id -> center) with the media rows' hash
// and size. Builtin rows keep {}, and running Migrate again changes nothing.
func TestMigrate008ReactParts(t *testing.T) {
	ctx := context.Background()
	before := strings.TrimSuffix(migrations.SQL, migrations.ReactParts)
	if before == migrations.SQL {
		t.Fatal("migrations.SQL does not end with ReactParts")
	}
	conn := applyIn(t, schemaFor(t), before)

	const stillID, fileID = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	stillSha, fileSha := strings.Repeat("a", 64), strings.Repeat("b", 64)
	mustExec(t, conn, `INSERT INTO users (user_id, display_name) VALUES ('owner', 'Owner')`)
	mustExec(t, conn, `INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size, complete) VALUES
		($1, 'owner', $2, 111, 'image/png', 'still.png', 1024, true),
		($3, 'owner', $4, 2222, 'application/json', 'file.json', 1024, true)`, stillID, stillSha, fileID, fileSha)
	mustExec(t, conn, `INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path,
		content_sha256, owner_id, media_id, still_media_id)
		VALUES (gen_random_uuid(), 'custom-1', 1, 'Custom', 'lottie', 'media/x', $1, 'owner', $2, $3)`, fileSha, fileID, stillID)

	mustExec(t, conn, migrations.SQL)

	var colDefault string
	if err := conn.QueryRow(ctx, `SELECT column_default FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = 'reacts' AND column_name = 'parts'`).Scan(&colDefault); err != nil {
		t.Fatalf("reacts.parts missing: %v", err)
	}
	if !strings.Contains(colDefault, "'{}'") {
		t.Fatalf("parts default = %q, want {}", colDefault)
	}
	var idx int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema()
		AND indexname = 'reacts_parts' AND indexdef LIKE '%gin%jsonb_path_ops%'`).Scan(&idx); err != nil || idx != 1 {
		t.Fatalf("reacts_parts gin index count = %d, %v; want 1", idx, err)
	}
	var builtinNonEmpty int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE owner_id IS NULL AND parts <> '{}'`).Scan(&builtinNonEmpty); err != nil || builtinNonEmpty != 0 {
		t.Fatalf("builtin reacts with parts = %d, %v; want 0", builtinNonEmpty, err)
	}

	wantParts := func() string {
		var got string
		if err := conn.QueryRow(ctx, `SELECT parts::text FROM reacts WHERE react_key = 'custom-1'`).Scan(&got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	var ok bool
	if err := conn.QueryRow(ctx, `SELECT parts = jsonb_build_object(
			'idle',   jsonb_build_object('media_id', $1::text, 'sha256', $2::text, 'bytes', 111),
			'center', jsonb_build_object('media_id', $3::text, 'sha256', $4::text, 'bytes', 2222))
		FROM reacts WHERE react_key = 'custom-1'`, stillID, stillSha, fileID, fileSha).Scan(&ok); err != nil || !ok {
		t.Fatalf("custom react parts = %s (%v), want idle=still and center=file with sha256/bytes", wantParts(), err)
	}

	first := wantParts()
	mustExec(t, conn, migrations.SQL)
	if second := wantParts(); second != first {
		t.Fatalf("second Migrate changed parts:\n%s\n%s", first, second)
	}
}
