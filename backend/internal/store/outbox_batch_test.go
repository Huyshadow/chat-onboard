package store

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestOutboxCompletionBatchesWrites keeps 100 successful deliveries from causing 100 extra
// pool round trips and commits. Uncompleted messages must remain available to the sweeper.
func TestOutboxCompletionBatchesWrites(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	for i := int64(1); i <= 101; i++ {
		if _, _, err := st.Append(context.Background(), msg(i, 1, fmt.Sprint("batch-", i))); err != nil {
			t.Fatal(err)
		}
	}
	other := msg(1, 1, "other-conversation")
	other.ConvID, other.Partition = 2, 2
	if _, _, err := st.Append(context.Background(), other); err != nil {
		t.Fatal(err)
	}
	before := st.pool.Stat().AcquireCount()
	b := NewOutboxBatcher(st)
	for i := int64(1); i <= 100; i++ {
		if err := b.Enqueue(context.Background(), 1, i); err != nil {
			t.Fatal(err)
		}
	}
	b.Close()
	if acquired := st.pool.Stat().AcquireCount() - before; acquired >= 100 {
		t.Fatalf("cleanup used %d separate acquisitions for 100 messages", acquired)
	}
	rows, err := st.OutboxPartition(context.Background(), 1, 200)
	if err != nil || len(rows) != 1 || rows[0].Seq != 101 {
		t.Fatalf("uncompleted outbox row lost: %+v %v", rows, err)
	}
	otherRows, err := st.OutboxPartition(context.Background(), 2, 10)
	if err != nil || len(otherRows) != 1 {
		t.Fatalf("another conversation's outbox was erased: %+v %v", otherRows, err)
	}

}

// TestOutboxCompletionCancellationAndClose leaves unaccepted work durable and rejects late
// callers, including repeated shutdown after the worker has finished.
func TestOutboxCompletionCancellationAndClose(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	if _, _, err := st.Append(context.Background(), msg(1, 1, "cancelled")); err != nil {
		t.Fatal(err)
	}
	b := NewOutboxBatcher(st)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := b.Enqueue(ctx, 1, 1); err == nil {
		t.Fatal("cancelled cleanup accepted")
	}
	b.Close()
	b.Close()
	if err := b.Enqueue(context.Background(), 1, 1); err == nil {
		t.Fatal("closed worker accepted cleanup")
	}
	rows, err := st.OutboxPartition(context.Background(), 1, 10)
	if err != nil || len(rows) != 1 {
		t.Fatalf("unaccepted completion erased durable work: %+v %v", rows, err)
	}
}

// TestOutboxCompletionFailureKeepsDurableRows loses the cleanup pool after acceptance. A
// separate real connection confirms that failure removed no recovery record.
func TestOutboxCompletionFailureKeepsDurableRows(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	if _, _, err := st.Append(context.Background(), msg(1, 1, "pool-lost")); err != nil {
		t.Fatal(err)
	}
	pg, err := pgx.Connect(context.Background(), testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(context.Background())
	st.Close()
	b := NewOutboxBatcher(st)
	if err := b.Enqueue(context.Background(), 1, 1); err != nil {
		t.Fatal(err)
	}
	b.Close()
	var rows int
	if err := pg.QueryRow(context.Background(), `SELECT count(*) FROM outbox`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("failed cleanup lost durable row: %d %v", rows, err)
	}
}

// TestOutboxCompletionConcurrentClose proves that accepted hints drain while callers racing
// shutdown are refused; a refused hint must leave its outbox row for the sweeper.
func TestOutboxCompletionConcurrentClose(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	const total = 100
	for i := 1; i <= total; i++ {
		if _, _, err := st.Append(context.Background(), msg(int64(i), 1, fmt.Sprint("close-", i))); err != nil {
			t.Fatal(err)
		}
	}
	b := NewOutboxBatcher(st)
	var wg sync.WaitGroup
	var mu sync.Mutex
	accepted := map[int64]bool{}
	for i := 1; i <= total; i++ {
		wg.Go(func() {
			if b.Enqueue(context.Background(), 1, int64(i)) == nil {
				mu.Lock()
				accepted[int64(i)] = true
				mu.Unlock()
			}
		})
	}
	b.Close()
	wg.Wait()
	rows, err := st.OutboxPartition(context.Background(), 1, total+1)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != total-len(accepted) {
		t.Fatalf("remaining %d accepted %d", len(rows), len(accepted))
	}
	for _, row := range rows {
		if accepted[row.Seq] {
			t.Fatalf("accepted hint %d was not drained", row.Seq)
		}
	}
}

// TestOutboxCompletionOverflowFallsBack stalls the consumer with a one-slot queue; overflow
// uses the original synchronous cleanup and does not discard or expand the queued work.
func TestOutboxCompletionOverflowFallsBack(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	for i := int64(1); i <= 2; i++ {
		if _, _, err := st.Append(context.Background(), msg(i, 1, fmt.Sprint("overflow-", i))); err != nil {
			t.Fatal(err)
		}
	}
	b := &OutboxBatcher{st: st, queue: make(chan OutboxKey, 1)}
	if err := b.Enqueue(context.Background(), 1, 1); err != nil {
		t.Fatal(err)
	}
	if err := b.Enqueue(context.Background(), 1, 2); err != nil {
		t.Fatal(err)
	}
	rows, err := st.OutboxPartition(context.Background(), 1, 10)
	if err != nil || len(rows) != 1 || rows[0].Seq != 1 {
		t.Fatalf("overflow fallback lost queued work: %+v %v", rows, err)
	}
}

// TestOutboxCompletionTimerFlushesWhileOpen keeps a low-volume completion from waiting
// for shutdown or the 128-hint threshold; the real ticker must clear it while admission stays open.
func TestOutboxCompletionTimerFlushesWhileOpen(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	for i := int64(1); i <= 2; i++ {
		if _, _, err := st.Append(context.Background(), msg(i, 1, fmt.Sprint("timer-", i))); err != nil {
			t.Fatal(err)
		}
	}
	b := NewOutboxBatcher(st)
	t.Cleanup(b.Close)
	if err := b.Enqueue(context.Background(), 1, 1); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 5*time.Second, "timer cleanup before Close", func() bool {
		rows, err := st.OutboxPartition(context.Background(), 1, 10)
		if err != nil {
			t.Fatal(err)
		}
		return len(rows) == 1 && rows[0].Seq == 2
	})
}

// TestOutboxCompletionThresholdFlushesWithoutTick disables timer ticks to prove that 128
// accepted hints flush on size alone, before Close; an uncompleted row stays recoverable.
func TestOutboxCompletionThresholdFlushesWithoutTick(t *testing.T) {
	st := open(t)
	st.SkipNotify = true
	for i := int64(1); i <= 129; i++ {
		if _, _, err := st.Append(context.Background(), msg(i, 1, fmt.Sprint("threshold-", i))); err != nil {
			t.Fatal(err)
		}
	}
	b := &OutboxBatcher{st: st, queue: make(chan OutboxKey, 1024), stop: make(chan struct{}), done: make(chan struct{})}
	go b.run(nil)
	t.Cleanup(b.Close)
	for i := int64(1); i <= 128; i++ {
		if err := b.Enqueue(context.Background(), 1, i); err != nil {
			t.Fatal(err)
		}
	}
	testenv.Eventually(t, 5*time.Second, "128-hint cleanup without timer or Close", func() bool {
		rows, err := st.OutboxPartition(context.Background(), 1, 200)
		if err != nil {
			t.Fatal(err)
		}
		return len(rows) == 1 && rows[0].Seq == 129
	})
}

// TestEnqueueClearsByEventSeq: a completion names the outbox row by its event_seq. Row (1, seq 1)
// is re-keyed to event_seq 9, so Enqueue(1, 9) clears it while Enqueue(1, 1), which names the
// message's seq, clears nothing.
func TestEnqueueClearsByEventSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.SkipNotify = true
	if _, _, err := st.Append(ctx, msg(1, 1, "evkey-1")); err != nil {
		t.Fatal(err)
	}
	exec(t, `UPDATE outbox SET event_seq = 9`)

	b := NewOutboxBatcher(st)
	if err := b.Enqueue(ctx, 1, 1); err != nil {
		t.Fatal(err)
	}
	b.Close()
	if n, err := st.OutboxSize(ctx); err != nil || n != 1 {
		t.Fatalf("OutboxSize after a completion for the wrong event_seq = %d (err %v), want 1", n, err)
	}

	b = NewOutboxBatcher(st)
	if err := b.Enqueue(ctx, 1, 9); err != nil {
		t.Fatal(err)
	}
	b.Close()
	if n, err := st.OutboxSize(ctx); err != nil || n != 0 {
		t.Fatalf("OutboxSize after Enqueue(1, 9) = %d (err %v), want 0", n, err)
	}
}
