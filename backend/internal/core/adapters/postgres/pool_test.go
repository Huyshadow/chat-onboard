package postgres

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// TestPoolExhaustionIsVisible (ZL-M7 A4, handbook ch13 Little's Law): connections in use =
// arrival rate × time each request holds one. When a slow query holds every connection, the next
// request does not fail, it WAITS for one, and that wait is invisible unless the pool reports it.
// With max 1 connection held by an open transaction, a second request must time out waiting, and
// PoolStats must count it as an acquire that found the pool empty.
func TestPoolExhaustionIsVisible(t *testing.T) {
	st, err := Open(context.Background(), WithPoolMax(testenv.PGURL(t), 1))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if got := st.PoolStats()["max"]; got != int32(1) {
		t.Fatalf("pool max = %v, want 1", got)
	}
	tx, err := st.pgx.Begin(context.Background()) // the "slow query" holding the only connection
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := st.Ping(ctx); err == nil {
		t.Fatal("a second request got a connection although the only one is in use")
	}
	s := st.PoolStats()
	if s["acquired"] != int32(1) || s["empty_acquires"].(int64) < 1 {
		t.Fatalf("stats = %v, want acquired 1 and at least one empty acquire", s)
	}
}

// TestWithPoolMax: the flag value lands in the URL pgx reads, whatever query string is there.
func TestWithPoolMax(t *testing.T) {
	cases := map[string]string{
		"postgres://u:p@h:1/db":                 "postgres://u:p@h:1/db?pool_max_conns=8",
		"postgres://u:p@h:1/db?sslmode=disable": "postgres://u:p@h:1/db?pool_max_conns=8&sslmode=disable",
	}
	for in, want := range cases {
		if got := WithPoolMax(in, 8); got != want {
			t.Errorf("WithPoolMax(%q) = %q, want %q", in, got, want)
		}
	}
	if got := WithPoolMax("postgres://h/db", 0); got != "postgres://h/db" {
		t.Errorf("0 must leave the URL alone, got %q", got)
	}
}

// TestStoreRunsAtReadCommitted (ZL-M7 A6, handbook ch08): Append's correctness argument assumes
// Postgres' default isolation, READ COMMITTED, where a statement that waited for a row lock
// re-reads the row: the fencing `UPDATE partition_epoch … WHERE epoch <= $2` of a stale owner
// waits for the new owner's commit, re-evaluates, matches 0 rows and becomes ErrFenced. Under
// REPEATABLE READ the same wait would end in a serialization error instead. If someone changes
// the pool's default, this test says which argument just broke.
func TestStoreRunsAtReadCommitted(t *testing.T) {
	st := open(t)
	tx, err := st.pgx.Begin(context.Background())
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

// TestPartitionEpoch reads back the fencing value the Router uses to heal a drifted counter.
func TestPartitionEpoch(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 7, "e")); err != nil {
		t.Fatal(err)
	}
	if e, err := st.PartitionEpoch(ctx, 1); err != nil || e != 7 {
		t.Fatalf("PartitionEpoch = %d, %v; want 7", e, err)
	}
}

// TestPartitionCountMatches (ZL-M6, audit A6): the seed creates one fencing row per partition.
// The core refuses to start if this disagrees with the code's partition count.
func TestPartitionCountMatches(t *testing.T) {
	st := open(t)
	if n, err := st.PartitionCount(context.Background()); err != nil || n != 16 {
		t.Fatalf("PartitionCount = %d, %v; want 16", n, err)
	}
}

// TestOpenWithoutURLNamesTheVariable: CHAT_PG has no default in code, so an unset variable reaches
// Open as "". pgx would silently fall back to libpq defaults (localhost, the OS user); Open must
// instead fail at once and say which variable to set.
func TestOpenWithoutURLNamesTheVariable(t *testing.T) {
	_, err := Open(context.Background(), "")
	if err == nil || !strings.Contains(err.Error(), "CHAT_PG") {
		t.Fatalf("Open(\"\") = %v, want an error naming CHAT_PG", err)
	}
}
