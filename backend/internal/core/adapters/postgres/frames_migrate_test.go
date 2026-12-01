package postgres

import (
	"context"
	_ "embed"
	"strings"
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

// reactEvent inserts one observation event about message (5, 1) by alice/phone.
func reactEvent(kind string, eventSeq int64, opID string, reactKey, reactID any, count, delta, rev int64, noop bool) (string, []any) {
	return `INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		client_event_id, react_key, react_id, count, delta, reaction_revision, is_noop)
		VALUES (5, $1, $2, 1, 'alice', 'phone', $3, $4, $5, $6, $7, $8, $9)`,
		[]any{eventSeq, kind, opID, reactKey, reactID, count, delta, rev, noop}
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

// requireReactsSchema checks the MR-1 objects the react store relies on, and that no RF-1 object
// is left.
func requireReactsSchema(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	requireConstraints(t, conn, map[string]string{
		"observation_events_kind_check":        "observation_events",
		"observation_events_cleared_check":     "observation_events",
		"observation_events_added_count_check": "observation_events",
		"message_reactions_count_check":        "message_reactions",
	})
	ctx := context.Background()
	var frames, frameChecks int
	var dedupe string
	if err := conn.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'message_frames'),
		(SELECT count(*) FROM pg_constraint WHERE conrelid = 'observation_events'::regclass
		    AND (conname LIKE '%frame%' OR pg_get_constraintdef(oid) LIKE '%frame%')),
		pg_get_indexdef('observation_events_dedupe'::regclass)`).Scan(&frames, &frameChecks, &dedupe); err != nil {
		t.Fatal(err)
	}
	if frames != 0 || frameChecks != 0 {
		t.Errorf("RF-1 left over: %d message_frames tables, %d frame constraints", frames, frameChecks)
	}
	for _, kind := range []string{"reaction_added", "reactions_cleared"} {
		if !strings.Contains(dedupe, kind) {
			t.Errorf("dedupe index %q does not cover %s", dedupe, kind)
		}
	}
}

// TestReactsSchemaRules: counts and the reaction_added / reactions_cleared events follow the MR-1
// rules, and an op id is one dedupe namespace across both kinds.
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

	q, args := reactEvent("reaction_added", 2, "op-1", "like", likeID, 7, 5, 1, false)
	mustExec(t, conn, q, args...)
	q, args = reactEvent("reaction_added", 3, "op-2", "like", likeID, 10, 3, 1, true)
	mustExec(t, conn, q, args...)
	q, args = reactEvent("reactions_cleared", 4, "op-3", nil, nil, 0, 0, 2, false)
	mustExec(t, conn, q, args...)
	q, args = reactEvent("reactions_cleared", 5, "op-4", nil, nil, 0, 0, 2, true)
	mustExec(t, conn, q, args...)

	q, args = reactEvent("reaction_added", 6, "op-5", "like", likeID, 0, 1, 3, false)
	expectFail(t, conn, "an add with no count", q, args...)
	q, args = reactEvent("reaction_added", 6, "op-5", "like", likeID, 1, 0, 3, false)
	expectFail(t, conn, "an add with no taps asked for", q, args...)
	q, args = reactEvent("reactions_cleared", 6, "op-5", "like", likeID, 0, 0, 3, false)
	expectFail(t, conn, "a clear naming a react", q, args...)
	q, args = reactEvent("reactions_cleared", 6, "op-5", nil, nil, 3, 0, 3, false)
	expectFail(t, conn, "a clear with a count", q, args...)
	q, args = reactEvent("reactions_cleared", 6, "op-1", nil, nil, 0, 0, 3, false)
	expectFail(t, conn, "an add's op id reused by a clear", q, args...)
	q, args = reactEvent("reaction_added", 6, "op-3", "like", likeID, 1, 1, 3, false)
	expectFail(t, conn, "a clear's op id reused by an add", q, args...)
	q, args = reactEvent("frame_selected", 6, "op-6", "like", likeID, 1, 1, 3, false)
	expectFail(t, conn, "an RF-1 kind", q, args...)
}

// TestUpgradeFromPreFramesCountsExistingReactions: a database from before RF-1 keeps its per-user
// reaction (counted as one tap) and its event.
func TestUpgradeFromPreFramesCountsExistingReactions(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preFrames)
	seedMessage5As(t, conn, 1, "seq")
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id)
		VALUES (5, 1, 'alice', 'like', $1)`, likeID)
	mustExec(t, conn, `INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		client_event_id, react_key, react_id, reaction_revision) VALUES (5, 2, 'reaction_added', 1, 'alice', 'phone', 'r-1', 'like', $1, 1)`, likeID)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)
	requireReactsSchema(t, conn)
	requireEventsTable(t, conn)

	var count, events int64
	if err := conn.QueryRow(context.Background(), `SELECT
		(SELECT count FROM message_reactions WHERE user_id = 'alice' AND react_key = 'like'),
		(SELECT count(*) FROM observation_events WHERE kind = 'reaction_added' AND client_event_id = 'r-1')`).Scan(&count, &events); err != nil {
		t.Fatal(err)
	}
	if count != 1 || events != 1 {
		t.Fatalf("after upgrade: count=%d reaction_added events=%d, want 1 1", count, events)
	}
}

// TestUpgradeFromRF1DraftDropsFrames: a database that ran the RF-1 draft loses its frame table,
// its frame events and their outbox rows, and keeps everything else.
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

	var frameEvents, created, outbox int64
	if err := conn.QueryRow(context.Background(), `SELECT
		(SELECT count(*) FROM observation_events WHERE kind LIKE 'frame%'),
		(SELECT count(*) FROM observation_events WHERE kind = 'message_created'),
		(SELECT count(*) FROM outbox WHERE event_seq = 2)`).Scan(&frameEvents, &created, &outbox); err != nil {
		t.Fatal(err)
	}
	if frameEvents != 0 || created != 1 || outbox != 0 {
		t.Fatalf("after upgrade: %d frame events, %d message_created, %d frame outbox rows; want 0 1 0", frameEvents, created, outbox)
	}
	q, args := reactEvent("reaction_added", 10, "r-1", "heart", heartID, 2, 2, 2, false)
	mustExec(t, conn, q, args...)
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
