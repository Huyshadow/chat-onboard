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
