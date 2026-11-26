package postgres

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// leaseRows counts the outbox rows of conv 1, the table the lease tests watch.
func leaseRows(t *testing.T, st fixture) int {
	t.Helper()
	var n int
	if err := st.pgx.QueryRow(context.Background(), `SELECT count(*) FROM outbox WHERE conv_id = 1`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// claimBlocked starts a sweep whose fn parks on release, and returns once fn is running, i.e.
// once the claim transaction has committed and the sweep holds a lease. done receives the sweep's
// delivered count when it ends.
func claimBlocked(t *testing.T, st fixture, release <-chan struct{}) (started <-chan struct{}, done <-chan int) {
	t.Helper()
	s, d := make(chan struct{}, 1), make(chan int, 1)
	go func() {
		n, err := st.ClaimStale(context.Background(), 2*time.Second, 10, func(chat.Message) error {
			s <- struct{}{}
			<-release
			return nil
		})
		if err != nil {
			t.Errorf("blocked sweep: %v", err)
		}
		d <- n
	}()
	select {
	case <-s:
	case <-time.After(3 * time.Second):
		t.Fatal("the sweep never called fn")
	}
	return s, d
}

// TestClaimStaleLeaseBlocksSecondSweeper: sweeper A claims the row and is slow in fn. While A's
// lease is live, sweeper B finds nothing to claim, so the row is not published twice. When A
// finishes, its token-checked DELETE removes the row.
func TestClaimStaleLeaseBlocksSecondSweeper(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "lease-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)

	release := make(chan struct{})
	_, done := claimBlocked(t, st, release)

	called := 0
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { called++; return nil })
	if err != nil || n != 0 || called != 0 {
		t.Fatalf("second sweeper while A holds the lease: n=%d called=%d err=%v, want 0 rows", n, called, err)
	}
	if got := leaseRows(t, st); got != 1 {
		t.Fatalf("outbox rows while A is in fn = %d, want 1 (a lease holds no row lock and deletes nothing)", got)
	}

	close(release)
	if n := <-done; n != 1 {
		t.Fatalf("sweeper A delivered %d, want 1", n)
	}
	if got := leaseRows(t, st); got != 0 {
		t.Fatalf("outbox rows after A finished = %d, want 0 (deleted once)", got)
	}
}

// TestExpiredLeaseIsReclaimed: a sweeper that died after claiming leaves the row leased. Once
// locked_until passes, the next sweep claims and delivers it: at-least-once still holds.
func TestExpiredLeaseIsReclaimed(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "expired-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)

	// "Dies" after the claim: fn fails the test's sweeper by blocking until the test ends, so the
	// row stays leased and undeleted.
	release := make(chan struct{})
	var once sync.Once
	releaseA := func() { once.Do(func() { close(release) }) }
	_, doneA := claimBlocked(t, st, release)
	t.Cleanup(releaseA) // only matters if the test fails early; the normal path waits on doneA below

	if n, _ := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return nil }); n != 0 {
		t.Fatalf("row claimed while its lease was live (n=%d)", n)
	}
	exec(t, `UPDATE outbox SET locked_until = now() - interval '1 second'`)

	var got []chat.Message
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(m chat.Message) error { got = append(got, m); return nil })
	if err != nil || n != 1 || len(got) != 1 || got[0].ServerID != 1 {
		t.Fatalf("after the lease expired: n=%d err=%v got=%+v, want the row delivered", n, err, got)
	}

	// Let the "dead" sweeper finish before the store closes. Its token is stale now, so its
	// DELETE removes nothing and it reports 0.
	releaseA()
	if n := <-doneA; n != 0 {
		t.Fatalf("the sweeper whose lease expired reports %d deleted, want 0", n)
	}
}

// TestStaleTokenCannotDelete: sweeper A's lease expires and sweeper B claims the row (a new
// token). A then finishes, but its DELETE carries the old token and removes nothing, so B's claim
// is not undone. B's own DELETE then removes the row.
func TestStaleTokenCannotDelete(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "stale-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)

	releaseA := make(chan struct{})
	_, doneA := claimBlocked(t, st, releaseA) // token T1
	exec(t, `UPDATE outbox SET locked_until = now() - interval '1 second'`)
	releaseB := make(chan struct{})
	_, doneB := claimBlocked(t, st, releaseB) // reclaimed: token T2

	close(releaseA)
	if n := <-doneA; n != 0 {
		t.Fatalf("sweeper A with a stale token reports %d deleted, want 0", n)
	}
	if got := leaseRows(t, st); got != 1 {
		t.Fatalf("outbox rows after A's stale delete = %d, want 1: A deleted a row B had claimed", got)
	}

	close(releaseB)
	if n := <-doneB; n != 1 {
		t.Fatalf("sweeper B delivered %d, want 1", n)
	}
	if got := leaseRows(t, st); got != 0 {
		t.Fatalf("outbox rows after B finished = %d, want 0", got)
	}
}

// TestFailedPublishRecordsError: fn failing records why (attempts, last_error), drops the lease so
// the row is not stuck behind it, and defers the retry by the backoff.
func TestFailedPublishRecordsError(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "boom-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)

	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return errors.New("boom") })
	if err != nil || n != 0 {
		t.Fatalf("failing sweep: n=%d err=%v, want 0 delivered and no error", n, err)
	}
	var attempts int
	var lastErr string
	var unlocked, later bool
	if err := st.pgx.QueryRow(ctx,
		`SELECT attempts, last_error, locked_until IS NULL AND lock_token IS NULL, next_try > now()
		   FROM outbox WHERE conv_id = 1`).Scan(&attempts, &lastErr, &unlocked, &later); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || lastErr != "boom" || !unlocked || !later {
		t.Fatalf("after a failed publish: attempts=%d last_error=%q unlocked=%v next_try_later=%v; want 1, boom, true, true",
			attempts, lastErr, unlocked, later)
	}
}

// A byte limit must not split a Unicode error character: PostgreSQL rejects invalid UTF-8,
// which would leave the failed row leased instead of recording its retry.
func TestFailedPublishRecordsUnicodeError(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "unicode-error-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)
	prefix := strings.Repeat("a", maxLastError-1)
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error {
		return errors.New(prefix + "é")
	})
	if err != nil || n != 0 {
		t.Fatalf("failed Unicode publish: n=%d err=%v, want 0 delivered and no settlement error", n, err)
	}
	var attempts int
	var lastErr string
	var unlocked, later bool
	if err := st.pgx.QueryRow(ctx,
		`SELECT attempts, last_error, locked_until IS NULL AND lock_token IS NULL, next_try > now()
		   FROM outbox WHERE conv_id = 1`).Scan(&attempts, &lastErr, &unlocked, &later); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || lastErr != prefix || !unlocked || !later {
		t.Fatalf("Unicode retry: attempts=%d last_error=%q unlocked=%v later=%v", attempts, lastErr, unlocked, later)
	}
}

// TestClaimStaleSetsEventSeq: the messages ClaimStale builds carry the outbox row's event_seq, so
// fan-out can clear the row by it. Here the row is re-keyed to event_seq 9 to prove the value
// comes from the outbox, not from the message's seq.
func TestClaimStaleSetsEventSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "evseq-1")); err != nil {
		t.Fatal(err)
	}
	age(t, 5*time.Second)
	exec(t, `UPDATE outbox SET event_seq = 9`)

	var got []chat.Message
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(m chat.Message) error { got = append(got, m); return nil })
	if err != nil || n != 1 || got[0].ServerID != 1 || got[0].EventSeq != 9 {
		t.Fatalf("claim: n=%d err=%v got=%+v, want Seq 1 and EventSeq 9", n, err, got)
	}
}
