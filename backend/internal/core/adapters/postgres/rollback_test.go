package postgres_test

import (
	"context"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// execSQL runs one statement on the test database without resetting it (testenv.PGURL would
// erase the rows the test is looking at).
func execSQL(t *testing.T, sql string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, sql); err != nil {
		t.Fatal(err)
	}
}

// TestSaveRollbackLeavesNoPartialRows: if the fanout_tasks insert fails inside Save (here during a
// recall, the widest transaction), the whole transaction rolls back. There is no recall row, the
// original is not blanked, no audit row is left, no task appears, and the same recall then
// succeeds.
func TestSaveRollbackLeavesNoPartialRows(t *testing.T) {
	ctx := context.Background()
	pool, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	msgs := postgres.NewMessages(pool)

	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)

	if _, _, err := msgs.Save(ctx, chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "m-1", Body: "hi"}, 1, nil); err != nil {
		t.Fatalf("first save: %v", err)
	}
	count := func(query string) int {
		t.Helper()
		var n int
		if err := conn.QueryRow(ctx, query).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	auditBefore := count(`SELECT count(*) FROM audit_log`)

	execSQL(t, `CREATE OR REPLACE FUNCTION chat_test_fail_tasks() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected'; END$$`)
	execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_tasks ON fanout_tasks`)
	execSQL(t, `CREATE TRIGGER chat_test_fail_tasks BEFORE INSERT ON fanout_tasks FOR EACH ROW WHEN (NEW.conv_id = 1) EXECUTE FUNCTION chat_test_fail_tasks()`)
	t.Cleanup(func() {
		execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_tasks ON fanout_tasks`)
		execSQL(t, `DROP FUNCTION IF EXISTS chat_test_fail_tasks()`)
	})

	recall := chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "r-1", Kind: proto.KindRecall, RefServerID: 1}
	_, _, err = msgs.Save(ctx, recall, 2, []int{5})
	if err == nil || !strings.Contains(err.Error(), "injected") {
		t.Fatalf("recall err = %v, want the injected fanout_tasks failure", err)
	}

	if n := count(`SELECT count(*) FROM messages WHERE conv_id = 1`); n != 1 {
		t.Fatalf("messages in conv 1 = %d, want 1 (no recall row)", n)
	}
	var body string
	var recalled bool
	if err := conn.QueryRow(ctx, `SELECT body, recalled_at IS NOT NULL FROM messages WHERE conv_id = 1 AND server_id = 1`).Scan(&body, &recalled); err != nil {
		t.Fatal(err)
	}
	if body != "hi" || recalled {
		t.Fatalf("original = body %q recalled %v, want it untouched", body, recalled)
	}
	if n := count(`SELECT count(*) FROM audit_log`); n != auditBefore {
		t.Fatalf("audit rows = %d, want %d (the recall's audit row must roll back)", n, auditBefore)
	}
	if n := count(`SELECT count(*) FROM fanout_tasks`); n != 0 {
		t.Fatalf("fanout_tasks rows = %d, want 0", n)
	}

	execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_tasks ON fanout_tasks`)
	if m, dup, err := msgs.Save(ctx, recall, 3, []int{5}); err != nil || dup || m.ServerID != 3 {
		t.Fatalf("recall after rollback: %+v dup=%v err=%v, want a fresh row 3", m, dup, err)
	}
}
