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
// upgrade, with per-user reactions already in place.
//
//go:embed testdata/001_init_pre_frames.sql
var preFrames string

// heartID is the seeded 'heart' react; likeID is in reacts_test.go.
const heartID = "00000000-0000-7000-8000-000000000002"

// expectFail runs one statement that the schema must refuse.
func expectFail(t *testing.T, conn *pgx.Conn, why, sql string, args ...any) {
	t.Helper()
	if _, err := conn.Exec(context.Background(), sql, args...); err == nil {
		t.Errorf("%s: statement succeeded, want it refused:\n%s", why, sql)
	}
}

// frameEvent inserts one observation event about message (5, 1) by alice/phone.
func frameEvent(kind string, eventSeq int64, opID string, reactKey, reactID any, rev int64, noop bool) (string, []any) {
	return `INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		client_event_id, react_key, react_id, reaction_revision, is_noop)
		VALUES (5, $1, $2, 1, 'alice', 'phone', $3, $4, $5, $6, $7)`,
		[]any{eventSeq, kind, opID, reactKey, reactID, rev, noop}
}

// setupFramesDB applies the current schema twice to a fresh private schema, so every rule below
// is also checked after a rerun.
func setupFramesDB(t *testing.T) *pgx.Conn {
	t.Helper()
	conn := applyIn(t, schemaFor(t))
	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	return conn
}

// requireFramesSchema checks the RF-1 objects the frame store relies on.
func requireFramesSchema(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	requireConstraints(t, conn, map[string]string{
		"observation_events_kind_check":           "observation_events",
		"observation_events_frame_selected_check": "observation_events",
		"observation_events_frame_removed_check":  "observation_events",
	})
	for _, idx := range []string{"message_frames_pkey", "observation_events_frame_usage"} {
		var n int
		if err := conn.QueryRow(context.Background(),
			`SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1`,
			idx).Scan(&n); err != nil || n != 1 {
			t.Errorf("index %s: count=%d err=%v, want 1 in this schema", idx, n, err)
		}
	}
}

// TestFramesSchemaRules: a frame row and the frame_selected / frame_removed events follow the RF-1
// rules, and a frame op id shares one dedupe namespace with reaction ops.
func TestFramesSchemaRules(t *testing.T) {
	conn := setupFramesDB(t)
	requireFramesSchema(t, conn)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO conversations (conv_id) VALUES (5) ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES (5, 1, gen_random_uuid(), 'alice', 'phone', 'm-1', 'hi', 0)`)

	// The shared frame: one row per message, owned by updated_by.
	mustExec(t, conn, `INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		VALUES (5, 1, $1, 'like', 'alice')`, likeID)
	expectFail(t, conn, "second frame on one message",
		`INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		 VALUES (5, 1, $1, 'heart', 'bob')`, heartID)
	expectFail(t, conn, "react id of another key",
		`INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		 VALUES (5, 1, $1, 'like', 'alice') ON CONFLICT (conv_id, message_seq)
		 DO UPDATE SET react_id = EXCLUDED.react_id`, heartID)
	expectFail(t, conn, "frame on a message that does not exist",
		`INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		 VALUES (5, 99, $1, 'like', 'alice')`, likeID)
	expectFail(t, conn, "owner who is not a user",
		`INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		 VALUES (5, 1, $1, 'like', 'nobody') ON CONFLICT (conv_id, message_seq)
		 DO UPDATE SET updated_by = EXCLUDED.updated_by`, likeID)

	// Events: select carries the react, remove carries none, a no-op keeps the revision.
	q, args := frameEvent("frame_selected", 2, "op-1", "like", likeID, 1, false)
	mustExec(t, conn, q, args...)
	q, args = frameEvent("frame_selected", 3, "op-2", "like", likeID, 1, true)
	mustExec(t, conn, q, args...)
	q, args = frameEvent("frame_removed", 4, "op-3", nil, nil, 2, false)
	mustExec(t, conn, q, args...)

	q, args = frameEvent("frame_selected", 5, "op-4", nil, nil, 3, false)
	expectFail(t, conn, "frame_selected without a react", q, args...)
	q, args = frameEvent("frame_removed", 5, "op-4", "like", likeID, 3, false)
	expectFail(t, conn, "frame_removed naming a react", q, args...)
	q, args = frameEvent("frame_selected", 5, "op-4", "heart", heartID, 2, false)
	expectFail(t, conn, "a second real change at the same revision", q, args...)
	q, args = frameEvent("frame_removed", 5, "op-1", nil, nil, 3, false)
	expectFail(t, conn, "a retried frame op id becoming a second event", q, args...)
	q, args = frameEvent("reaction_added", 5, "op-1", "heart", heartID, 3, false)
	expectFail(t, conn, "a frame op id reused by a reaction op", q, args...)
	q, args = frameEvent("frame_moved", 5, "op-5", nil, nil, 3, false)
	expectFail(t, conn, "an unknown kind", q, args...)
}

// TestUpgradeKeepsReactionsAddsFrames: a database at the pre-frames schema with a per-user reaction
// and its event keeps both, unchanged; the old kinds stay writable; the frame objects appear.
func TestUpgradeKeepsReactionsAddsFrames(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preFrames)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO conversations (conv_id) VALUES (5) ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, reaction_revision) VALUES (5, 1, gen_random_uuid(), 'alice', 'phone', 'm-1', 'hi', 0, 1)`)
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id)
		VALUES (5, 1, 'alice', 'like', $1)`, likeID)
	q, args := frameEvent("reaction_added", 2, "r-1", "like", likeID, 1, false)
	mustExec(t, conn, q, args...)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	requireFramesSchema(t, conn)
	requireEventsTable(t, conn)

	ctx := context.Background()
	var reactions, events, rev int64
	if err := conn.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM message_reactions),
		(SELECT count(*) FROM observation_events WHERE kind = 'reaction_added' AND client_event_id = 'r-1'),
		(SELECT reaction_revision FROM messages WHERE conv_id = 5 AND seq = 1)`).Scan(&reactions, &events, &rev); err != nil {
		t.Fatal(err)
	}
	if reactions != 1 || events != 1 || rev != 1 {
		t.Fatalf("after upgrade: reactions=%d reaction_added events=%d revision=%d, want 1 1 1", reactions, events, rev)
	}
	// event_seq 3 is the message_created event the upgrade backfilled for (5, 1).
	q, args = frameEvent("reaction_removed", 10, "r-2", "like", nil, 2, false)
	mustExec(t, conn, q, args...)
	q, args = frameEvent("frame_selected", 11, "f-1", "heart", heartID, 3, false)
	mustExec(t, conn, q, args...)
}

// TestTestenvResetClearsFrames: the shared test reset must wipe message_frames with the messages it
// points at, or the next test's TRUNCATE of messages fails on the foreign key.
func TestTestenvResetClearsFrames(t *testing.T) {
	url := testenv.PGURL(t)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO conversations (conv_id) VALUES (5) ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch) VALUES (5, 1, gen_random_uuid(), 'alice', 'phone', 'm-1', 'hi', 0)`)
	mustExec(t, conn, `INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
		VALUES (5, 1, $1, 'like', 'alice')`, likeID)

	testenv.PGURL(t)
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM message_frames`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("message_frames after reset: %d rows (err %v), want 0", n, err)
	}
}
