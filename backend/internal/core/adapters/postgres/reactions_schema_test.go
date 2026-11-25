package postgres

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
)

// heartID is the seeded 'heart' react; likeID is in reacts_test.go.
const heartID = "00000000-0000-7000-8000-000000000002"

// expectFail runs one statement that the schema must refuse.
func expectFail(t *testing.T, conn *pgx.Conn, why, sql string, args ...any) {
	t.Helper()
	if _, err := conn.Exec(context.Background(), sql, args...); err == nil {
		t.Errorf("%s: statement succeeded, want it refused:\n%s", why, sql)
	}
}

// reactChange inserts one reaction_changes row about message (5, 100) by alice/phone.
func reactChange(rev int64, reactKey, op string, count int64, clientReactID string) (string, []any) {
	return `INSERT INTO reaction_changes (conv_id, server_id, rev, user_id, device_id, react_key, op, count, client_react_id)
		VALUES (5, 100, $1, 'alice', 'phone', $2, $3, $4, $5)`,
		[]any{rev, reactKey, op, count, clientReactID}
}

// seedMessage5 adds alice/phone, conversation 5 and its message with server_id 100.
func seedMessage5(t *testing.T, conn *pgx.Conn, rev int64) {
	t.Helper()
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO conversations (conv_id) VALUES (5) ON CONFLICT DO NOTHING`)
	mustExec(t, conn, `INSERT INTO messages (conv_id, server_id, sender_user, sender_device, client_msg_id, body, reaction_revision)
		VALUES (5, 100, 'alice', 'phone', 'm-1', 'hi', $1)`, rev)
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

// TestReactsSchemaRules: counts per member and react, and the reaction_changes rules of v2 (one
// row per rev, add/remove/clear, clear = '' with 0, one client_react_id per device).
func TestReactsSchemaRules(t *testing.T) {
	conn := setupReactsDB(t)
	requireConstraints(t, conn, map[string]string{"message_reactions_count_check": "message_reactions"})
	seedMessage5(t, conn, 0)

	// One row per member per react, at least one tap.
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count)
		VALUES (5, 100, 'alice', 'like', $1, 7)`, likeID)
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count)
		VALUES (5, 100, 'alice', 'heart', $1, 1)`, heartID)
	expectFail(t, conn, "a second row for the same member and react",
		`INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count) VALUES (5, 100, 'alice', 'like', $1, 1)`, likeID)
	expectFail(t, conn, "a row with no taps",
		`INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count) VALUES (5, 100, 'bob', 'like', $1, 0)`, likeID)
	expectFail(t, conn, "a react on a message that does not exist",
		`INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count) VALUES (5, 999, 'alice', 'like', $1, 1)`, likeID)

	for _, c := range []struct {
		rev           int64
		key, op       string
		count         int64
		clientReactID string
	}{{1, "like", "add", 7, "r-1"}, {2, "like", "remove", 6, "r-2"}, {3, "", "clear", 0, "r-3"}} {
		q, args := reactChange(c.rev, c.key, c.op, c.count, c.clientReactID)
		mustExec(t, conn, q, args...)
	}
	q, args := reactChange(3, "like", "add", 1, "r-9")
	expectFail(t, conn, "a second change for one rev", q, args...)
	q, args = reactChange(4, "like", "add", 1, "r-1")
	expectFail(t, conn, "a client_react_id reused by the same device", q, args...)
	q, args = reactChange(4, "like", "clear", 0, "r-4")
	expectFail(t, conn, "a clear naming a react", q, args...)
	q, args = reactChange(4, "", "clear", 3, "r-4")
	expectFail(t, conn, "a clear with a count", q, args...)
	q, args = reactChange(4, "", "add", 1, "r-4")
	expectFail(t, conn, "an add with no react", q, args...)
	q, args = reactChange(4, "like", "set", 1, "r-4")
	expectFail(t, conn, "an op that is not add, remove or clear", q, args...)
	q, args = reactChange(0, "like", "add", 1, "r-4")
	expectFail(t, conn, "rev 0", q, args...)
}

// TestQueueSchemaRules: a 'react' task or queue entry names its rev, a 'msg' one never does, and a
// task names a real partition.
func TestQueueSchemaRules(t *testing.T) {
	conn := setupReactsDB(t)
	mustExec(t, conn, `INSERT INTO fanout_tasks (part, conv_id, server_id, kind) VALUES (3, 5, 100, 'msg')`)
	mustExec(t, conn, `INSERT INTO fanout_tasks (part, conv_id, server_id, kind, rev) VALUES (3, 5, 100, 'react', 2)`)
	expectFail(t, conn, "a react task without rev", `INSERT INTO fanout_tasks (part, conv_id, server_id, kind) VALUES (3, 5, 100, 'react')`)
	expectFail(t, conn, "a msg task with rev", `INSERT INTO fanout_tasks (part, conv_id, server_id, kind, rev) VALUES (3, 5, 100, 'msg', 1)`)
	expectFail(t, conn, "a task for partition 16", `INSERT INTO fanout_tasks (part, conv_id, server_id, kind) VALUES (16, 5, 100, 'msg')`)

	mustExec(t, conn, `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id) VALUES ('bob', 'pc', 1, 'msg', 5, 100)`)
	mustExec(t, conn, `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id, rev) VALUES ('bob', 'pc', 2, 'react', 5, 100, 2)`)
	expectFail(t, conn, "an action_id used twice", `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id) VALUES ('bob', 'pc', 2, 'msg', 5, 101)`)
	expectFail(t, conn, "a react entry without rev", `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id) VALUES ('bob', 'pc', 3, 'react', 5, 100)`)
	expectFail(t, conn, "action_id 0", `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id) VALUES ('bob', 'pc', 0, 'msg', 5, 100)`)
}

// TestTestenvResetClearsReactions: the shared test reset must wipe message_reactions and
// reaction_changes with the messages they point at, or the next test's TRUNCATE of messages fails
// on the foreign key.
func TestTestenvResetClearsReactions(t *testing.T) {
	url := testenv.PGURL(t)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	seedMessage5(t, conn, 0)
	mustExec(t, conn, `INSERT INTO message_reactions (conv_id, server_id, user_id, react_key, react_id, count)
		VALUES (5, 100, 'alice', 'like', $1, 2)`, likeID)
	q, args := reactChange(1, "like", "add", 2, "r-1")
	mustExec(t, conn, q, args...)

	testenv.PGURL(t)
	var n int
	if err := conn.QueryRow(ctx, `SELECT (SELECT count(*) FROM message_reactions) + (SELECT count(*) FROM reaction_changes)`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("reaction rows after reset: %d (err %v), want 0", n, err)
	}
}
