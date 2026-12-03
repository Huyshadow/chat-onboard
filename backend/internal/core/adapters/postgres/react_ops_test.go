package postgres

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// regclass reports whether a table or view of that name exists in the connection's schema.
func regclass(t *testing.T, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, name string) bool {
	t.Helper()
	var reg *string
	if err := q.QueryRow(context.Background(), `SELECT to_regclass($1)::text`, name).Scan(&reg); err != nil {
		t.Fatal(err)
	}
	return reg != nil
}

// reactOp inserts one react_ops row of alice/phone. rev 0 and a code make a rejected row.
func reactOp(t *testing.T, st fixture, id string, conv, serverID, rev int64, status, code string) error {
	t.Helper()
	var revArg any
	if rev > 0 {
		revArg = rev
	}
	var codeArg any
	if code != "" {
		codeArg = code
	}
	_, err := st.pgx.Exec(context.Background(),
		`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, status, code, count, created_at)
		 VALUES ('alice', 'phone', $1, $2, $3, $4, 'heart', 'add', $5, $6, 1, clock_timestamp())`,
		id, conv, serverID, revArg, status, codeArg)
	return err
}

// TestSendWritesNoEventRow (v1/4 Task 0): a send writes the message, its outbox row and its pts
// rows, and nothing else. The MR-1 event log and its per-conversation counter are gone, so
// AppendBatch has no counter lock to wait on and the outbox row says only (message, rev 0).
func TestSendWritesNoEventRow(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "ne-1")); err != nil {
		t.Fatal(err)
	}
	for _, tbl := range []string{"observation_events", "conv_event_counter"} {
		if regclass(t, st.pgx, tbl) {
			t.Errorf("table %s still exists; v1 removed the MR-1 event log", tbl)
		}
	}
	var kind string
	var rev int64
	if err := st.pgx.QueryRow(ctx, `SELECT kind, rev FROM outbox WHERE conv_id = 1 AND server_id = 1`).Scan(&kind, &rev); err != nil {
		t.Fatalf("outbox row of the send: %v", err)
	}
	if kind != "message" || rev != 0 {
		t.Fatalf("outbox row = (%s, rev %d), want (message, 0)", kind, rev)
	}
}

// TestOutboxKeyedByServerIDKindRev: the key is (conv_id, server_id, kind, rev). A message and the
// react rows about it (one per rev) are separate rows, a duplicate key is refused, and finishing
// one row deletes only that row (Ruling R2).
func TestOutboxKeyedByServerIDKindRev(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "key-1")); err != nil {
		t.Fatal(err)
	}
	for _, rev := range []int64{1, 2} {
		if _, err := st.pgx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES (1, 1, 'react', $1)`, rev); err != nil {
			t.Fatalf("react row rev %d beside the message row: %v", rev, err)
		}
	}
	_, err := st.pgx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES (1, 1, 'react', 2)`)
	var pgErr *pgconn.PgError
	if err == nil || !errorsAs(err, &pgErr) || pgErr.Code != "23505" {
		t.Fatalf("duplicate (conv, server_id, kind, rev) = %v, want unique_violation", err)
	}
	var pk string
	if err := st.pgx.QueryRow(ctx,
		`SELECT string_agg(a.attname, ',' ORDER BY a.attname)
		   FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
		  WHERE i.indrelid = 'outbox'::regclass AND i.indisprimary`).Scan(&pk); err != nil {
		t.Fatal(err)
	}
	if pk != "conv_id,kind,rev,server_id" {
		t.Fatalf("outbox primary key = %s, want conv_id,kind,rev,server_id", pk)
	}
	if err := st.DoneOutbox(ctx, 1, 1, "react", 1); err != nil {
		t.Fatal(err)
	}
	if n, _ := st.OutboxSize(ctx); n != 2 {
		t.Fatalf("outbox rows after finishing (react, rev 1) = %d, want 2", n)
	}
	var left int
	if err := st.pgx.QueryRow(ctx, `SELECT count(*) FROM outbox WHERE kind = 'react' AND rev = 1`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("react rev 1 rows left = %d (%v), want 0", left, err)
	}
}

// errorsAs is errors.As without a second import line in every test.
func errorsAs(err error, target any) bool {
	for err != nil {
		if reflect.TypeOf(err).AssignableTo(reflect.TypeOf(target).Elem()) {
			reflect.ValueOf(target).Elem().Set(reflect.ValueOf(err))
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

// TestDupAnswerHasNoEventSeq: a duplicate SEND still returns the original row and per-user pts,
// and neither the stored message nor the wire types have an event_seq any more.
func TestDupAnswerHasNoEventSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, _, err := st.Append(ctx, msg(1, 1, "dup-1"))
	if err != nil {
		t.Fatal(err)
	}
	again, dup, err := st.Append(ctx, msg(2, 1, "dup-1"))
	if err != nil || !dup || again.ServerID != first.ServerID || len(again.Pts) == 0 || again.Pts["alice"] != first.Pts["alice"] {
		t.Fatalf("dup = %+v dup=%v err=%v, want the original %+v", again, dup, err, first)
	}
	for _, typ := range []reflect.Type{reflect.TypeOf(chat.Message{}), reflect.TypeOf(proto.Message{}), reflect.TypeOf(proto.AckItem{})} {
		if _, has := typ.FieldByName("EventSeq"); has {
			t.Errorf("%s still has an EventSeq field", typ)
		}
	}
}

// TestHistoryRowsWithoutEventSeq: history rows keep their reactions and reaction_revision (F8)
// and carry no event_seq.
func TestHistoryRowsWithoutEventSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "hist-1")); err != nil {
		t.Fatal(err)
	}
	exec(t, `UPDATE messages SET reaction_revision = 3 WHERE conv_id = 1 AND server_id = 1`)
	exec(t, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	         VALUES (1, 1, 'bob', 'heart', '00000000-0000-7000-8000-000000000002', 2)`)
	rows, err := st.History(ctx, 1, 0, 10)
	if err != nil || len(rows) != 1 {
		t.Fatalf("history = %+v, %v", rows, err)
	}
	if rows[0].ReactionRevision != 3 || len(rows[0].Reactions) != 1 || rows[0].Reactions[0].Count != 2 {
		t.Fatalf("history row = rev %d reactions %+v, want rev 3 and bob's 2 hearts", rows[0].ReactionRevision, rows[0].Reactions)
	}
	if _, has := reflect.TypeOf(rows[0]).FieldByName("EventSeq"); has {
		t.Fatal("a history row still has an EventSeq")
	}
}

// TestReactOpsKeepsRejectedWithCode: react_ops holds every decided op. An applied one has a rev (or,
// since migration 004, none: a react-log row), a rejected one a code and never a rev, and the schema
// refuses that mix. A rev is used once per message and an id once per device.
func TestReactOpsKeepsRejectedWithCode(t *testing.T) {
	st := open(t)
	if _, _, err := st.Append(context.Background(), msg(1, 1, "ops-1")); err != nil {
		t.Fatal(err)
	}
	if err := reactOp(t, st, "r-ok", 1, 1, 1, "ok", ""); err != nil {
		t.Fatalf("applied op: %v", err)
	}
	if err := reactOp(t, st, "r-no1", 1, 1, 0, "rejected", "unknown_message"); err != nil {
		t.Fatalf("rejected op: %v", err)
	}
	if err := reactOp(t, st, "r-no2", 1, 1, 0, "rejected", "limit"); err != nil {
		t.Fatalf("a second rejected op on the same message (both rev NULL): %v", err)
	}
	// Migration 004 (react log): an ok op may carry no rev; it replaces the rule that forced one.
	if err := reactOp(t, st, "r-ok-log", 1, 1, 0, "ok", ""); err != nil {
		t.Fatalf("an ok op with no rev after migration 004: %v", err)
	}
	for why, fn := range map[string]func() error{
		"a rejected op with a rev":    func() error { return reactOp(t, st, "x2", 1, 1, 9, "rejected", "limit") },
		"a rev used twice":            func() error { return reactOp(t, st, "x3", 1, 1, 1, "ok", "") },
		"the same id again":           func() error { return reactOp(t, st, "r-ok", 1, 1, 2, "ok", "") },
		"a status that is not listed": func() error { return reactOp(t, st, "x4", 1, 1, 0, "maybe", "") },
	} {
		if err := fn(); err == nil {
			t.Errorf("%s was accepted, want it refused", why)
		}
	}
	var rejected, code = 0, ""
	if err := st.pgx.QueryRow(context.Background(),
		`SELECT count(*), max(code) FILTER (WHERE client_react_id = 'r-no1') FROM react_ops WHERE status = 'rejected'`).Scan(&rejected, &code); err != nil {
		t.Fatal(err)
	}
	if rejected != 2 || code != "unknown_message" {
		t.Fatalf("rejected rows = %d, code of r-no1 = %q; want 2 and unknown_message", rejected, code)
	}
}

// TestConvEventsViewListsMessagesRecallsAndReacts: one conversation with 2 messages, 1 recall and 3
// taps (one rejected) reads as 6 rows in time order, with each row's own kind.
func TestConvEventsViewListsMessagesRecallsAndReacts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for _, m := range []chat.NewMessage{msg(1, 1, "ev-1"), msg(2, 1, "ev-2"), recall(3, 1, "ev-3")} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond)
	}
	for _, op := range []struct {
		id         string
		rev        int64
		status     string
		code       string
		serverID   int64
		wantClient string
	}{{"t-1", 1, "ok", "", 2, "t-1"}, {"t-2", 0, "rejected", "unknown_message", 9, "t-2"}, {"t-3", 2, "ok", "", 2, "t-3"}} {
		if err := reactOp(t, st, op.id, 1, op.serverID, op.rev, op.status, op.code); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond)
	}
	// another conversation's rows never show up
	if _, _, err := st.Append(ctx, ptsMsg(2, 1, "other")); err != nil {
		t.Fatal(err)
	}

	rows, err := st.pgx.Query(ctx, `SELECT kind, server_id, COALESCE(rev, 0), actor_user, actor_device, client_id,
	                                      COALESCE(react_key, ''), COALESCE(op, ''), status, COALESCE(code, '')
	                                 FROM conv_events WHERE conv_id = 1 ORDER BY at`)
	if err != nil {
		t.Fatal(err)
	}
	type ev struct {
		Kind                      string
		ServerID, Rev             int64
		User, Device, Client, Key string
		Op, Status, Code          string
	}
	got, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ev, error) {
		var e ev
		err := r.Scan(&e.Kind, &e.ServerID, &e.Rev, &e.User, &e.Device, &e.Client, &e.Key, &e.Op, &e.Status, &e.Code)
		return e, err
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []ev{
		{"message", 1, 0, "alice", "phone", "ev-1", "", "", "ok", ""},
		{"message", 2, 0, "alice", "phone", "ev-2", "", "", "ok", ""},
		{"recall", 3, 0, "alice", "phone", "ev-3", "", "", "ok", ""},
		{"react", 2, 1, "alice", "phone", "t-1", "heart", "add", "ok", ""},
		{"react", 9, 0, "alice", "phone", "t-2", "heart", "add", "rejected", "unknown_message"},
		{"react", 2, 2, "alice", "phone", "t-3", "heart", "add", "ok", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("conv_events has %d rows, want %d: %+v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("row %d = %+v, want %+v", i, got[i], want[i])
		}
	}
	// read-only: the view takes no writes.
	if _, err := st.pgx.Exec(ctx, `DELETE FROM conv_events`); err == nil {
		t.Error("DELETE on conv_events succeeded; it must be a read-only view")
	}
}

// TestMigrationFreshHasNoObservationEvents: a fresh database has neither MR-1 table, has the new
// react_ops table and conv_events view, and a second run changes nothing.
func TestMigrationFreshHasNoObservationEvents(t *testing.T) {
	conn := applyIn(t, schemaFor(t))
	mustExec(t, conn, migrations.SQL)
	first := constraintSnapshot(t, conn)
	mustExec(t, conn, migrations.SQL)
	if second := constraintSnapshot(t, conn); first != second {
		t.Fatalf("a second migration changed the schema:\nfirst:\n%s\nsecond:\n%s", first, second)
	}
	for _, gone := range []string{"observation_events", "conv_event_counter"} {
		if regclass(t, conn, gone) {
			t.Errorf("%s exists on a fresh database", gone)
		}
	}
	for _, there := range []string{"react_ops", "conv_events", "react_ops_conv"} {
		if !regclass(t, conn, there) {
			t.Errorf("%s is missing on a fresh database", there)
		}
	}
	var hasRev bool
	if err := conn.QueryRow(context.Background(),
		`SELECT EXISTS (SELECT 1 FROM information_schema.columns
		                 WHERE table_schema = current_schema() AND table_name = 'user_updates' AND column_name = 'rev')`).Scan(&hasRev); err != nil || !hasRev {
		t.Fatalf("user_updates.rev exists = %v (%v), want true", hasRev, err)
	}
}
