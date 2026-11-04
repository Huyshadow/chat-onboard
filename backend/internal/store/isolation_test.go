package store

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// TestStoreRunsAtReadCommitted (ZL-M7 A6, handbook ch08): Append's correctness argument assumes
// Postgres' default isolation, READ COMMITTED, where a statement that waited for a row lock
// re-reads the row: the fencing `UPDATE partition_epoch … WHERE epoch <= $2` of a stale owner
// waits for the new owner's commit, re-evaluates, matches 0 rows and becomes ErrFenced. Under
// REPEATABLE READ the same wait would end in a serialization error instead. If someone changes
// the pool's default, this test says which argument just broke.
func TestStoreRunsAtReadCommitted(t *testing.T) {
	st := open(t)
	tx, err := st.pool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	var level string
	if err := tx.QueryRow(context.Background(), `SHOW transaction_isolation`).Scan(&level); err != nil {
		t.Fatal(err)
	}
	if level != "read committed" {
		t.Fatalf("isolation = %q, want read committed (see this test's comment)", level)
	}
}

// writeSkew runs the dev_seq check-then-insert from Append in two concurrent transactions at
// the given isolation level, on a table WITHOUT a unique index: both read MAX = 0, both insert
// 1. It returns how many rows with n = 1 exist afterwards and the second commit's error.
func writeSkew(t *testing.T, st *Store, iso pgx.TxIsoLevel) (int, error) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.pool.Exec(ctx, `DROP TABLE IF EXISTS skew_demo; CREATE TABLE skew_demo (device text, n int)`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.pool.Exec(context.Background(), `DROP TABLE IF EXISTS skew_demo`) })
	a, err := st.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Rollback(ctx)
	b, err := st.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Rollback(ctx)
	next := func(tx pgx.Tx) int {
		var last int
		if err := tx.QueryRow(ctx, `SELECT COALESCE(MAX(n), 0) FROM skew_demo WHERE device = 'phone'`).Scan(&last); err != nil {
			t.Fatal(err)
		}
		return last + 1
	}
	na, nb := next(a), next(b) // both checks pass before either writes: the race window
	if _, err := a.Exec(ctx, `INSERT INTO skew_demo VALUES ('phone', $1)`, na); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Exec(ctx, `INSERT INTO skew_demo VALUES ('phone', $1)`, nb); err != nil {
		t.Fatal(err)
	}
	if err := a.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	errB := b.Commit(ctx)
	var dup int
	if err := st.pool.QueryRow(ctx, `SELECT count(*) FROM skew_demo WHERE n = 1`).Scan(&dup); err != nil {
		t.Fatal(err)
	}
	return dup, errB
}

// TestWriteSkewNeedsAConstraintOrSerializable (handbook ch08 self-check 2, without the doctors):
// "next dev_seq = MAX + 1" is check-then-act. At READ COMMITTED two devices' worth of retries
// can both see MAX = 0 and both write 1, breaking "one message per dev_seq". Append is protected
// twice: the partition row lock serialises Appends of one conversation, and the UNIQUE index
// messages_dev_seq_u is the backstop. SERIALIZABLE would catch it too, by aborting one
// transaction with SQLSTATE 40001, which the caller must then retry.
func TestWriteSkewNeedsAConstraintOrSerializable(t *testing.T) {
	st := open(t)
	if dup, err := writeSkew(t, st, pgx.ReadCommitted); err != nil || dup != 2 {
		t.Fatalf("read committed: %d rows with n=1, err %v; want the anomaly (2 rows, no error)", dup, err)
	}
	dup, err := writeSkew(t, st, pgx.Serializable)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "40001" {
		t.Fatalf("serializable: second commit err = %v, want SQLSTATE 40001", err)
	}
	if dup != 1 {
		t.Fatalf("serializable: %d rows with n=1, want 1", dup)
	}
}

// explain returns the plan of query as text, with sequential scans disabled so the plan shows
// whether an index CAN serve the query's shape (on a tiny test table Postgres would rightly
// prefer a seq scan anyway, which says nothing about the production plan).
func explain(t *testing.T, st *Store, query string, args ...any) string {
	t.Helper()
	ctx := context.Background()
	tx, err := st.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SET LOCAL enable_seqscan = off`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, `EXPLAIN `+query, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		b.WriteString(line + "\n")
	}
	return b.String()
}

// TestHotQueriesUseTheirIndex (ZL-M7 A6, handbook ch08 "an index is a sorted structure you pay
// for on every write"): each index in 001_init.sql exists for one query in this package. If a
// query's WHERE/ORDER BY drifts from its index (column order, a missing predicate of a partial
// index), Postgres silently falls back to scanning the whole table and only production notices.
func TestHotQueriesUseTheirIndex(t *testing.T) {
	st := open(t)
	cases := []struct {
		name, index, query string
		args               []any
	}{
		{"SYNC page (Range): keyset, no OFFSET, no sort", "messages_pkey",
			`SELECT ` + msgColumns + ` FROM messages WHERE conv_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
			[]any{int64(1), int64(0), 50}},
		{"dedupe (findDuplicate)", "messages_dedupe",
			`SELECT ` + msgColumns + ` FROM messages WHERE sender_user = $1 AND sender_device = $2 AND client_msg_id = $3`,
			[]any{"alice", "phone", "x"}},
		{"dev_seq order check", "messages_dev_seq_u",
			`SELECT COALESCE(MAX(dev_seq), 0) FROM messages
			 WHERE sender_user = $1 AND sender_device = $2 AND inc = $3 AND conv_id = $4 AND dev_seq > 0`,
			[]any{"alice", "phone", "i", int64(1)}},
		{"sweeper claim (ClaimStale)", "outbox_next_try",
			`SELECT conv_id, seq FROM outbox WHERE next_try <= now() ORDER BY next_try LIMIT 10`, nil},
	}
	for _, c := range cases {
		plan := explain(t, st, c.query, c.args...)
		if !strings.Contains(plan, c.index) {
			t.Errorf("%s: plan does not use %s:\n%s", c.name, c.index, plan)
		}
		if c.index == "messages_pkey" && strings.Contains(plan, "Sort") {
			t.Errorf("%s: plan sorts; the (conv_id, seq) index should return rows in order:\n%s", c.name, plan)
		}
	}
}
