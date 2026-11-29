package postgres

import (
	"context"
	_ "embed"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
)

// preFrames is the schema as it was before Reaction Framing (RF-1): the starting point of a real
// upgrade, with per-user reactions (no count yet) already in place.
//
//go:embed testdata/001_init_pre_frames.sql
var preFrames string

// rf1Draft is the schema of the unmerged RF-1 draft (one shared frame per message): test and e2e
// databases ran it, and MR-1 must turn them into multi-react databases.
//
//go:embed testdata/001_init_rf1_draft.sql
var rf1Draft string

// heartID is the seeded 'heart' react; likeID is in reacts_test.go.
const heartID = "00000000-0000-7000-8000-000000000002"

// expectFail runs one statement that the schema must refuse.
func expectFail(t *testing.T, conn *pgx.Conn, why, sql string, args ...any) {
	t.Helper()
	if _, err := conn.Exec(context.Background(), sql, args...); err == nil {
		t.Errorf("%s: statement succeeded, want it refused:\n%s", why, sql)
	}
}

// seedMessage5 adds alice/phone, conversation 5 and its message 1.
func seedMessage5(t *testing.T, conn *pgx.Conn, rev int64) {
	t.Helper()
	seedMessage5As(t, conn, rev, "server_id")
}

// seedMessage5As is seedMessage5 for a database still on an older schema, where the message's
// ordering column has an older name (before the v1 rename: seq).
func seedMessage5As(t *testing.T, conn *pgx.Conn, rev int64, idCol string) {
	t.Helper()
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO conversations (conv_id) VALUES (5) ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO messages (conv_id, `+idCol+`, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, reaction_revision) VALUES (5, 1, gen_random_uuid(), 'alice', 'phone', 'm-1', 'hi', 0, $1)`, rev)
}

// setupReactsDB applies the current schema twice to a fresh private schema, so every rule below
// is also checked after a rerun.
func setupReactsDB(t *testing.T) *pgx.Conn {
	t.Helper()
	conn := applyIn(t, schemaFor(t))
	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	return conn
}

// requireReactsSchema checks the objects the react store relies on, and that no RF-1 or MR-1 log
// object is left.
func requireReactsSchema(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	requireConstraints(t, conn, map[string]string{
		"message_reactions_count_check": "message_reactions",
	})
	for _, gone := range []string{"message_frames", "observation_events", "conv_event_counter"} {
		if regclass(t, conn, gone) {
			t.Errorf("%s is left over", gone)
		}
	}
	for _, there := range []string{"react_ops", "conv_events"} {
		if !regclass(t, conn, there) {
			t.Errorf("%s is missing", there)
		}
	}
}

// TestReactsSchemaRules: a member's count of a react is one row of at least one tap. (The rules of
// the ops log are in TestReactOpsKeepsRejectedWithCode.)
func TestReactsSchemaRules(t *testing.T) {
	conn := setupReactsDB(t)
	requireReactsSchema(t, conn)
	seedMessage5(t, conn, 0)

	// One row per member per react, at least one tap.
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
		VALUES (5, 1, 'alice', 'like', $1, 7)`, likeID)
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
		VALUES (5, 1, 'alice', 'heart', $1, 1)`, heartID)
	expectFail(t, conn, "a second row for the same member and react",
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count) VALUES (5, 1, 'alice', 'like', $1, 1)`, likeID)
	expectFail(t, conn, "a row with no taps",
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count) VALUES (5, 1, 'bob', 'like', $1, 0)`, likeID)
}

// TestUpgradeFromPreFramesCountsExistingReactions: a database from before RF-1 keeps its per-user
// reaction (counted as one tap). Its event log is dropped with the MR-1 log.
func TestUpgradeFromPreFramesCountsExistingReactions(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preFrames)
	seedMessage5As(t, conn, 1, "seq")
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id)
		VALUES (5, 1, 'alice', 'like', $1)`, likeID)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	requireReactsSchema(t, conn)

	var count int64
	if err := conn.QueryRow(context.Background(),
		`SELECT count FROM message_reactions WHERE user_id = 'alice' AND react_key = 'like'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("after upgrade: count=%d, want 1", count)
	}
}

// TestUpgradeFromRF1DraftDropsFrames: a database that ran the RF-1 draft loses its frame table and
// the outbox rows of its frame events, and keeps its messages.
func TestUpgradeFromRF1DraftDropsFrames(t *testing.T) {
	conn := applyIn(t, schemaFor(t), rf1Draft)
	seedMessage5As(t, conn, 1, "seq")
	mustExec(t, conn, `INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		VALUES (5, 1, $1, 'like', 'alice')`, likeID)
	mustExec(t, conn, `INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		client_event_id, react_key, react_id, reaction_revision) VALUES (5, 2, 'frame_selected', 1, 'alice', 'phone', 'f-1', 'like', $1, 1)`, likeID)
	mustExec(t, conn, `INSERT INTO outbox (conv_id, seq, event_seq) VALUES (5, 1, 2)`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	requireReactsSchema(t, conn)

	var messages, outbox int64
	if err := conn.QueryRow(context.Background(), `SELECT
		(SELECT count(*) FROM messages WHERE conv_id = 5),
		(SELECT count(*) FROM outbox WHERE conv_id = 5)`).Scan(&messages, &outbox); err != nil {
		t.Fatal(err)
	}
	if messages != 1 || outbox != 0 {
		t.Fatalf("after upgrade: %d messages, %d frame outbox rows; want 1 0", messages, outbox)
	}
}

// TestTestenvResetClearsReactions: the shared test reset must wipe message_reactions with the
// messages they point at, or the next test's TRUNCATE of messages fails on the foreign key.
func TestTestenvResetClearsReactions(t *testing.T) {
	url := testenv.PGURL(t)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	seedMessage5(t, conn, 0)
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
		VALUES (5, 1, 'alice', 'like', $1, 2)`, likeID)

	testenv.PGURL(t)
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM message_reactions`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("message_reactions after reset: %d rows (err %v), want 0", n, err)
	}
}
