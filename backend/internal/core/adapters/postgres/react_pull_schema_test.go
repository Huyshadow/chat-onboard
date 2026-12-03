package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5/pgconn"
)

// TestReactPullSchema: migration 002 takes reactions off the pts log. After the whole schema runs
// (a) user_updates refuses the react kinds, (b) react_ops no longer has effect, (c) the index
// latest_on_mine reads exists, and (d) running the schema twice changes nothing.
func TestReactPullSchema(t *testing.T) {
	ctx := context.Background()
	conn := applyIn(t, schemaFor(t), migrations.SQL)

	for _, kind := range []string{"react", "react_read"} {
		_, err := conn.Exec(ctx, `INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id) VALUES ('u', 1, 1, $1, 1)`, kind)
		var pe *pgconn.PgError
		if !errors.As(err, &pe) || pe.Code != "23514" {
			t.Errorf("insert kind %q: err = %v, want a check violation (23514)", kind, err)
		}
	}
	mustExec(t, conn, `INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id) VALUES ('u', 2, 1, 'message', 1)`)

	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = 'effect'`).Scan(&n); err != nil || n != 0 {
		t.Errorf("react_ops.effect columns = %d (err %v), want 0", n, err)
	}
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes
		WHERE schemaname = current_schema() AND indexname = 'message_reactions_by_user_time'
		  AND indexdef LIKE '%(conv_id, message_seq, updated_at)'`).Scan(&n); err != nil || n != 1 {
		t.Errorf("index message_reactions_by_user_time = %d (err %v), want 1", n, err)
	}

	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}

// TestReactPullUpgradeDeletesOldRows: a database that still holds react / react_read log rows,
// react outbox rows and react_ops.effect (the state after 001 alone) loses exactly those.
func TestReactPullUpgradeDeletesOldRows(t *testing.T) {
	ctx := context.Background()
	conn := applyIn(t, schemaFor(t), migrations.Init)
	mustExec(t, conn, `INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id, server_id, rev) VALUES
		('u', 1, 1, 'message', 1, 5, NULL), ('u', 2, 1, 'react', 1, 5, 1), ('u', 3, 1, 'react_read', 1, 5, 1), ('u', 4, 1, 'read', 1, NULL, NULL)`)
	mustExec(t, conn, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES (1, 5, 'message', 0), (1, 5, 'react', 1)`)

	mustExec(t, conn, migrations.ReactPull)

	var kinds string
	if err := conn.QueryRow(ctx, `SELECT string_agg(kind, ',' ORDER BY pts) FROM user_updates`).Scan(&kinds); err != nil || kinds != "message,read" {
		t.Errorf("user_updates kinds = %q (err %v), want message,read", kinds, err)
	}
	if err := conn.QueryRow(ctx, `SELECT string_agg(kind, ',' ORDER BY kind) FROM outbox`).Scan(&kinds); err != nil || kinds != "message" {
		t.Errorf("outbox kinds = %q (err %v), want message", kinds, err)
	}
}

// TestReactEmptyClearSchema: migration 003 lets react_ops hold a clear that removed nothing (status ok,
// rev 0) many times per message, while a real revision stays unique; a rerun changes nothing and a
// database that stopped at 002 upgrades.
func TestReactEmptyClearSchema(t *testing.T) {
	conn := applyIn(t, schemaFor(t), migrations.Init, migrations.ReactPull)
	mustExec(t, conn, `INSERT INTO users (user_id, display_name) VALUES ('u', 'u') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('u', 'd') ON CONFLICT DO NOTHING`)
	insert := func(id string, rev int) error {
		_, err := conn.Exec(context.Background(),
			`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, op, status)
			 VALUES ('u', 'd', $1, 1, 5, $2, 'clear', 'ok')`, id, rev)
		return err
	}
	if err := insert("a", 0); err == nil {
		t.Fatal("002 alone accepted rev 0")
	}
	mustExec(t, conn, migrations.ReactEmptyClear)
	if err := insert("a", 0); err != nil {
		t.Fatalf("rev 0 after 003: %v", err)
	}
	if err := insert("b", 0); err != nil {
		t.Fatalf("a second rev 0 on the same message: %v", err)
	}
	if err := insert("c", 3); err != nil {
		t.Fatal(err)
	}
	var pe *pgconn.PgError
	if err := insert("d", 3); !errors.As(err, &pe) || pe.Code != "23505" {
		t.Fatalf("a repeated real rev: err = %v, want a unique violation", err)
	}
	if err := insert("e", -1); !errors.As(err, &pe) || pe.Code != "23514" {
		t.Fatalf("rev -1: err = %v, want a check violation", err)
	}
	// This database stopped at 003; bring it to the latest schema first (004 adds columns and
	// indexes), so the snapshot below compares two runs of the SAME, complete schema.
	mustExec(t, conn, migrations.SQL)
	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}

// TestMigration004Idempotent: migration 004 gives react_ops the log's order (id, a global sequence
// that is ordered inside one chat) and the transaction id the pull reads by (txid), plus the two
// indexes the log reads use. Running the whole schema twice changes nothing.
func TestMigration004Idempotent(t *testing.T) {
	ctx := context.Background()
	conn := applyIn(t, schemaFor(t), migrations.SQL)

	for _, col := range []string{"id", "txid"} {
		var n int
		if err := conn.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns
			WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = $1`, col).Scan(&n); err != nil || n != 1 {
			t.Errorf("react_ops.%s columns = %d (err %v), want 1", col, n, err)
		}
	}
	for name, cols := range map[string]string{
		"react_ops_conv_id":  "(conv_id, id)",
		"react_ops_user_msg": "(conv_id, server_id, user_id, id)",
	} {
		var n int
		if err := conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes
			WHERE schemaname = current_schema() AND tablename = 'react_ops' AND indexname = $1
			  AND indexdef LIKE '%' || $2`, name, cols).Scan(&n); err != nil || n != 1 {
			t.Errorf("index %s on %s = %d (err %v), want 1", name, cols, n, err)
		}
	}

	before := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if after := constraintSnapshot(t, conn); after != before {
		t.Fatalf("second migration run changed the schema:\n--- before\n%s\n--- after\n%s", before, after)
	}
}

// TestMigration004Upgrade: a database that stopped at 003 and already holds ops upgrades. Old rows
// get ids in created_at order (not insert order), new rows continue after them, id is NOT NULL and
// UNIQUE, an ok row without a rev is accepted (the log's shape), and the rev rules that still
// matter to the old write path (rev >= 0, a real rev unique per message) are untouched.
func TestMigration004Upgrade(t *testing.T) {
	ctx := context.Background()
	conn := applyIn(t, schemaFor(t), migrations.Init, migrations.ReactPull, migrations.ReactEmptyClear)
	mustExec(t, conn, `INSERT INTO users (user_id, display_name) VALUES ('u', 'u') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('u', 'd') ON CONFLICT DO NOTHING`)
	// Inserted newest first, so physical order is the reverse of time order.
	mustExec(t, conn, `INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, status, created_at) VALUES
		('u', 'd', 'c', 1, 5, 3, 'x', 'add', 'ok', now() - interval '1 minute'),
		('u', 'd', 'b', 1, 5, 2, 'x', 'add', 'ok', now() - interval '2 minutes'),
		('u', 'd', 'a', 1, 5, 1, 'x', 'add', 'ok', now() - interval '3 minutes')`)

	mustExec(t, conn, migrations.ReactLog)

	var order string
	if err := conn.QueryRow(ctx, `SELECT string_agg(client_react_id || id::text, ',' ORDER BY id) FROM react_ops`).Scan(&order); err != nil || order != "a1,b2,c3" {
		t.Errorf("backfilled ids = %q (err %v), want a1,b2,c3 (created_at order)", order, err)
	}

	insert := func(id string, rev any, status string) error {
		_, err := conn.Exec(ctx,
			`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, status)
			 VALUES ('u', 'd', $1, 1, 5, $2, 'x', 'add', $3)`, id, rev, status)
		return err
	}
	// The log writes an ok row with no rev: 001's (status = ok) = (rev IS NOT NULL) is gone.
	if err := insert("d", nil, "ok"); err != nil {
		t.Fatalf("ok row with rev NULL after 004: %v", err)
	}
	if err := insert("e", nil, "ok"); err != nil {
		t.Fatalf("a second ok row with rev NULL on the same message: %v", err)
	}
	var next, nullTx int
	if err := conn.QueryRow(ctx, `SELECT id FROM react_ops WHERE client_react_id = 'd'`).Scan(&next); err != nil || next != 4 {
		t.Errorf("first new id = %d (err %v), want 4 (the sequence continues after the backfill)", next, err)
	}
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM react_ops WHERE txid IS NULL`).Scan(&nullTx); err != nil || nullTx != 0 {
		t.Errorf("rows without txid = %d (err %v), want 0", nullTx, err)
	}

	var pe *pgconn.PgError
	if err := insert("f", 3, "ok"); !errors.As(err, &pe) || pe.Code != "23505" {
		t.Errorf("a repeated real rev: err = %v, want a unique violation (react_ops_rev_unique kept)", err)
	}
	if err := insert("h", 9, "rejected"); !errors.As(err, &pe) || pe.Code != "23514" {
		t.Errorf("a rejected row with a rev: err = %v, want a check violation (react_ops_rejected_no_rev)", err)
	}
	if err := insert("g", -1, "ok"); !errors.As(err, &pe) || pe.Code != "23514" {
		t.Errorf("rev -1: err = %v, want a check violation (rev >= 0 kept)", err)
	}
	if _, err := conn.Exec(ctx, `UPDATE react_ops SET id = 1 WHERE client_react_id = 'b'`); !errors.As(err, &pe) || pe.Code != "23505" {
		t.Errorf("a duplicate id: err = %v, want a unique violation", err)
	}
	if _, err := conn.Exec(ctx, `UPDATE react_ops SET id = NULL WHERE client_react_id = 'b'`); !errors.As(err, &pe) || pe.Code != "23502" {
		t.Errorf("a NULL id: err = %v, want a not-null violation", err)
	}
}
