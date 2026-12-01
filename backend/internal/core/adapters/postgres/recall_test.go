package postgres

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// TestRecallRefused (decision 4): someone else's message, an unknown seq, a message older than
// 24h, a recall row, and an already-recalled message are all ErrNotAllowed, and none of them
// writes a row.
func TestRecallRefused(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	bobs := msg(1, 1, "b-1")
	bobs.SenderUser, bobs.SenderDevice = "bob", "pc"
	for _, m := range []chat.NewMessage{bobs, msg(2, 1, "a-2"), msg(3, 1, "a-3")} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.pgx.Exec(ctx,
		`UPDATE messages SET created_at = now() - interval '25 hours' WHERE conv_id = 1 AND server_id = 2`); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(4, 3, "r-4")); err != nil {
		t.Fatalf("valid recall: %v", err)
	}

	for _, c := range []struct {
		name string
		ref  int64
	}{{"bob's message", 1}, {"unknown seq", 99}, {"older than 24h", 2}, {"a recall row", 4}, {"already recalled", 3}} {
		_, _, err := st.Append(ctx, recall(5, c.ref, "x-"+c.name))
		if !errors.Is(err, chat.ErrNotAllowed) {
			t.Errorf("%s: err = %v, want ErrNotAllowed", c.name, err)
		}
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 4 {
		t.Fatalf("max seq = %d, want 4 (no refused recall was written)", max)
	}
}

// TestRecallConcurrent (decision 7): alice's phone and laptop recall the same message at the
// same moment. The row lock makes one wait; it then sees recalled_at and is refused.
func TestRecallConcurrent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	phone, pc := recall(2, 1, "r-phone"), recall(2, 1, "r-pc")
	pc.SenderDevice = "pc"
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i, m := range []chat.NewMessage{phone, pc} {
		wg.Go(func() { _, _, errs[i] = st.Append(ctx, m) })
	}
	wg.Wait()
	ok, refused := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, chat.ErrNotAllowed):
			refused++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if ok != 1 || refused != 1 {
		t.Fatalf("ok=%d refused=%d, want exactly one of each", ok, refused)
	}
}

// TestRecallRaceIsDuplicate (decision 6): two Appends of the same recall overlap, both pass the
// dedupe SELECT before either commits, and queue on the original's row lock. The loser must
// then answer with the winner's row as a duplicate, not ErrNotAllowed, because not_allowed is
// final and the client would show an error for a recall that really happened. A blocker
// transaction holds the lock until both Appends are provably waiting, so the race is not left
// to timing.
func TestRecallRaceIsDuplicate(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	blocker, err := st.pgx.Begin(ctx)
	must(t, err)
	defer blocker.Rollback(ctx)
	if _, err := blocker.Exec(ctx, `SELECT 1 FROM messages WHERE conv_id = 1 AND server_id = 1 FOR UPDATE`); err != nil {
		t.Fatal(err)
	}

	type result struct {
		m   chat.Message
		dup bool
		err error
	}
	results := make(chan result, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			m, dup, err := st.Append(ctx, recall(2, 1, "r-1"))
			results <- result{m, dup, err}
		})
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		var waiting int
		must(t, st.pgx.QueryRow(ctx,
			`SELECT count(*) FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting))
		if waiting == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d backends waiting on the lock after 10s, want 2", waiting)
		}
		time.Sleep(5 * time.Millisecond)
	}
	must(t, blocker.Commit(ctx))
	wg.Wait()
	close(results)

	var fresh, dups int
	for r := range results {
		if r.err != nil {
			t.Fatalf("append: %v, want no error from either side", r.err)
		}
		if r.m.ServerID != 2 {
			t.Fatalf("append returned seq %d, want 2", r.m.ServerID)
		}
		if r.dup {
			dups++
		} else {
			fresh++
		}
	}
	if fresh != 1 || dups != 1 {
		t.Fatalf("fresh=%d dup=%d, want exactly one of each", fresh, dups)
	}
}
