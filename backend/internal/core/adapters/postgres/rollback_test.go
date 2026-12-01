package postgres_test

import (
	"context"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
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

// TestAppendRollbackLeavesNoPartialRows covers Review Focus #3: if the outbox insert fails inside
// Append (here during a recall, the widest transaction), the whole transaction rolls back. There
// is no recall row, the original is not blanked, no audit row is left, no outbox row appears,
// and the next message still gets the next seq with no gap.
func TestAppendRollbackLeavesNoPartialRows(t *testing.T) {
	ctx := context.Background()
	pool, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	seq := appchat.NewSequencer(postgres.NewMessages(pool))

	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)

	m1, _, err := seq.Append(ctx, 1, chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "m-1", Body: "hi"})
	if err != nil || m1.ServerID != 1 {
		t.Fatalf("first append: seq=%d err=%v, want seq 1", m1.ServerID, err)
	}
	// Fan-out of M1 succeeded: the same statement the legacy DoneOutbox runs.
	if _, err := conn.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND server_id = $2`, 1, 1); err != nil {
		t.Fatal(err)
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
	outboxBefore := count(`SELECT count(*) FROM outbox WHERE conv_id = 1`)

	execSQL(t, `CREATE OR REPLACE FUNCTION chat_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected'; END$$`)
	execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_outbox ON outbox`)
	execSQL(t, `CREATE TRIGGER chat_test_fail_outbox BEFORE INSERT ON outbox FOR EACH ROW WHEN (NEW.conv_id = 1) EXECUTE FUNCTION chat_test_fail_outbox()`)
	t.Cleanup(func() {
		execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_outbox ON outbox`)
		execSQL(t, `DROP FUNCTION IF EXISTS chat_test_fail_outbox()`)
	})

	_, _, err = seq.Append(ctx, 1, chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "r-1", Kind: proto.KindRecall, RefSeq: 1})
	if err == nil || !strings.Contains(err.Error(), "injected") {
		t.Fatalf("recall err = %v, want the injected outbox failure", err)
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
	if n := count(`SELECT count(*) FROM outbox WHERE conv_id = 1`); n != outboxBefore {
		t.Fatalf("outbox rows = %d, want %d", n, outboxBefore)
	}

	execSQL(t, `DROP TRIGGER IF EXISTS chat_test_fail_outbox ON outbox`)
	m2, _, err := seq.Append(ctx, 1, chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "m-2", Body: "again"})
	if err != nil || m2.ServerID != 2 {
		t.Fatalf("append after rollback: seq=%d err=%v, want seq 2 (no gap)", m2.ServerID, err)
	}
}
