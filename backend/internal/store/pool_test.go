package store

import (
	"context"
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
	tx, err := st.pool.Begin(context.Background()) // the "slow query" holding the only connection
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
