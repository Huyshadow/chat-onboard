package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// TestOutboxKeepsFailedRows: if fan-out fails, the row must stay. It is deferred (backoff),
// so an immediate re-sweep skips it, but once next_try arrives it is claimed again.
func TestOutboxKeepsFailedRows(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.Append(ctx, msg(1, 1, "o-1"))
	age(t, 5*time.Second)
	st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return errors.New("redis down") })
	if n, _ := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return nil }); n != 0 {
		t.Fatalf("failed row retried immediately (claimed %d); want it deferred", n)
	}
	exec(t, `UPDATE outbox SET next_try = now() - interval '1 second'`)
	if n, _ := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return nil }); n != 1 {
		t.Fatalf("failed row was lost: claimed %d after its next_try", n)
	}
}

// TestOutboxSkipLocked (Review Focus #1): two cores sweep at the same moment. SKIP LOCKED
// makes each skip rows the other holds, so all 20 are delivered and none twice.
func TestOutboxSkipLocked(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i := range 20 {
		st.Append(ctx, msg(int64(i+1), 1, fmt.Sprintf("s-%d", i)))
	}
	age(t, 5*time.Second)
	var mu sync.Mutex
	seen := map[int64]int{}
	slow := func(m chat.Message) error {
		time.Sleep(10 * time.Millisecond)
		mu.Lock()
		seen[m.ServerID]++
		mu.Unlock()
		return nil
	}
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { st.ClaimStale(ctx, 2*time.Second, 10, slow) })
	}
	wg.Wait()
	if len(seen) != 20 {
		t.Fatalf("delivered %d distinct rows, want 20", len(seen))
	}
	for seq, n := range seen {
		if n != 1 {
			t.Fatalf("seq %d delivered %d times", seq, n)
		}
	}
}

// TestFailingOutboxRowBacksOff (finding #7): a row whose fan-out keeps failing must not be
// claimed first forever; newer rows must get their turn.
func TestFailingOutboxRowBacksOff(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.Append(ctx, msg(1, 1, "poison"))
	st.Append(ctx, msg(2, 1, "healthy"))
	age(t, 5*time.Second)
	st.ClaimStale(ctx, 2*time.Second, 1, func(chat.Message) error { return errors.New("boom") })
	var got []int64
	st.ClaimStale(ctx, 2*time.Second, 1, func(m chat.Message) error { got = append(got, m.ServerID); return nil })
	if len(got) != 1 || got[0] != 2 {
		t.Fatalf("second sweep claimed %v, want the healthy row (seq 2)", got)
	}
}

// TestListenGetsCommitNotification (ZL-M2b): a committed Append wakes listeners with
// "conv:seq", so a sweeper can react in milliseconds instead of waiting for its next poll.
func TestListenGetsCommitNotification(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := open(t)
	got := make(chan string, 1)
	ready := make(chan struct{})
	go st.Listen(ctx, OutboxChannel, func() { close(ready) }, func(p string) { got <- p })
	<-ready
	if _, _, err := st.Append(ctx, msg(1, 1, "n-1")); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-got:
		if p != "1:1" {
			t.Fatalf("payload = %q, want 1:1", p)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no notification after commit")
	}
}

// TestDoneOutboxDeletesOnlyThatRow: a successful fan-out removes its own outbox row and nothing
// else; a second call (the sweeper got there first) is a harmless no-op.
func TestDoneOutboxDeletesOnlyThatRow(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i, id := range []string{"d-1", "d-2"} {
		if _, _, err := st.Append(ctx, msg(int64(i+1), 1, id)); err != nil {
			t.Fatal(err)
		}
	}
	count := func() (n int) {
		pg, err := pgx.Connect(ctx, testenv.URL(t))
		must(t, err)
		defer pg.Close(ctx)
		must(t, pg.QueryRow(ctx, `SELECT count(*) FROM outbox WHERE conv_id = 1`).Scan(&n))
		return
	}
	if count() != 2 {
		t.Fatalf("outbox has %d rows after two appends, want 2", count())
	}
	must(t, st.DoneOutbox(ctx, 1, 1, "message", 0))
	must(t, st.DoneOutbox(ctx, 1, 1, "message", 0))
	if count() != 1 {
		t.Fatalf("outbox has %d rows after DoneOutbox(1,1), want 1", count())
	}
}

// TestClaimStaleCarriesRecall (Review Focus #2): when the sweeper delivers a recall, the
// message it hands to fan-out must still say kind recall / ref_seq, and the original must
// arrive blank and marked, or receivers would show an empty normal message.
func TestClaimStaleCarriesRecall(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(2, 1, "r-1")); err != nil {
		t.Fatal(err)
	}
	got := map[int64]chat.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m chat.Message) error { got[m.ServerID] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if ev := got[2]; ev.Kind != proto.KindRecall || ev.RefSeq != 1 {
		t.Fatalf("swept event = %+v, want kind recall ref 1", ev)
	}
	if o := got[1]; !o.Recalled || o.Body != "" {
		t.Fatalf("swept original = %+v, want recalled and blank", o)
	}
}

// TestDeleteOutbox: deletes exactly the given rows; deleting again, or nothing, is a no-op.
func TestDeleteOutbox(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	put(t, st, 1, 1)
	put(t, st, 1, 2)
	put(t, st, 17, 1)
	del := []OutboxRow{{1, 1, "message", 0}, {17, 1, "message", 0}}
	if err := st.DeleteOutbox(ctx, del); err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteOutbox(ctx, del); err != nil {
		t.Fatalf("second delete: %v", err)
	}
	if err := st.DeleteOutbox(ctx, nil); err != nil {
		t.Fatalf("empty delete: %v", err)
	}
	got, _ := outboxPartition(st, 1, 10)
	if fmt.Sprint(got) != fmt.Sprint([]OutboxRow{{1, 2, "message", 0}}) {
		t.Fatalf("left = %v, want [{1 2}]", got)
	}
	if n, err := st.OutboxSize(ctx); err != nil || n != 1 {
		t.Fatalf("OutboxSize = %d, %v; want 1", n, err)
	}
}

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
	before := st.pgx.Stat().AcquireCount()
	b := NewOutboxBatcher(st.Pool)
	for i := int64(1); i <= 100; i++ {
		if err := b.Enqueue(context.Background(), 1, i, "message", 0); err != nil {
			t.Fatal(err)
		}
	}
	b.Close()
	if acquired := st.pgx.Stat().AcquireCount() - before; acquired >= 100 {
		t.Fatalf("cleanup used %d separate acquisitions for 100 messages", acquired)
	}
	rows, err := outboxPartition(st, 1, 200)
	if err != nil || len(rows) != 1 || rows[0].ServerID != 101 {
		t.Fatalf("uncompleted outbox row lost: %+v %v", rows, err)
	}
	otherRows, err := outboxPartition(st, 2, 10)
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
	b := NewOutboxBatcher(st.Pool)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := b.Enqueue(ctx, 1, 1, "message", 0); err == nil {
		t.Fatal("cancelled cleanup accepted")
	}
	b.Close()
	b.Close()
	if err := b.Enqueue(context.Background(), 1, 1, "message", 0); err == nil {
		t.Fatal("closed worker accepted cleanup")
	}
	rows, err := outboxPartition(st, 1, 10)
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
	b := NewOutboxBatcher(st.Pool)
	if err := b.Enqueue(context.Background(), 1, 1, "message", 0); err != nil {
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
	b := NewOutboxBatcher(st.Pool)
	var wg sync.WaitGroup
	var mu sync.Mutex
	accepted := map[int64]bool{}
	for i := 1; i <= total; i++ {
		wg.Go(func() {
			if b.Enqueue(context.Background(), 1, int64(i), "message", 0) == nil {
				mu.Lock()
				accepted[int64(i)] = true
				mu.Unlock()
			}
		})
	}
	b.Close()
	wg.Wait()
	rows, err := outboxPartition(st, 1, total+1)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != total-len(accepted) {
		t.Fatalf("remaining %d accepted %d", len(rows), len(accepted))
	}
	for _, row := range rows {
		if accepted[row.ServerID] {
			t.Fatalf("accepted hint %d was not drained", row.ServerID)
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
	b := &OutboxBatcher{p: st.Pool, queue: make(chan OutboxRow, 1)}
	if err := b.Enqueue(context.Background(), 1, 1, "message", 0); err != nil {
		t.Fatal(err)
	}
	if err := b.Enqueue(context.Background(), 1, 2, "message", 0); err != nil {
		t.Fatal(err)
	}
	rows, err := outboxPartition(st, 1, 10)
	if err != nil || len(rows) != 1 || rows[0].ServerID != 1 {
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
	b := NewOutboxBatcher(st.Pool)
	t.Cleanup(b.Close)
	if err := b.Enqueue(context.Background(), 1, 1, "message", 0); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 5*time.Second, "timer cleanup before Close", func() bool {
		rows, err := outboxPartition(st, 1, 10)
		if err != nil {
			t.Fatal(err)
		}
		return len(rows) == 1 && rows[0].ServerID == 2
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
	b := &OutboxBatcher{p: st.Pool, queue: make(chan OutboxRow, 1024), stop: make(chan struct{}), done: make(chan struct{})}
	go b.run(nil)
	t.Cleanup(b.Close)
	for i := int64(1); i <= 128; i++ {
		if err := b.Enqueue(context.Background(), 1, i, "message", 0); err != nil {
			t.Fatal(err)
		}
	}
	testenv.Eventually(t, 5*time.Second, "128-hint cleanup without timer or Close", func() bool {
		rows, err := outboxPartition(st, 1, 200)
		if err != nil {
			t.Fatal(err)
		}
		return len(rows) == 1 && rows[0].ServerID == 129
	})
}

// writeSkew runs a "next = MAX + 1" check-then-insert (the pre-v1 dev_seq check) in two concurrent transactions at
// the given isolation level, on a table WITHOUT a unique index: both read MAX = 0, both insert
// 1. It returns how many rows with n = 1 exist afterwards and the second commit's error.
func writeSkew(t *testing.T, st fixture, iso pgx.TxIsoLevel) (int, error) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.pgx.Exec(ctx, `DROP TABLE IF EXISTS skew_demo; CREATE TABLE skew_demo (device text, n int)`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.pgx.Exec(context.Background(), `DROP TABLE IF EXISTS skew_demo`) })
	a, err := st.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Rollback(ctx)
	b, err := st.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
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
	if err := st.pgx.QueryRow(ctx, `SELECT count(*) FROM skew_demo WHERE n = 1`).Scan(&dup); err != nil {
		t.Fatal(err)
	}
	return dup, errB
}

// TestWriteSkewNeedsAConstraintOrSerializable (handbook ch08 self-check 2, without the doctors):
// "next = MAX + 1" is check-then-act. At READ COMMITTED two devices' worth of retries can both
// see MAX = 0 and both write 1. Append's own counter (server_id) is protected twice: the
// partition row lock serialises Appends of one conversation, and the (conv_id, server_id) primary
// key is the backstop. SERIALIZABLE would catch it too, by aborting one transaction with
// SQLSTATE 40001, which the caller must then retry. (v1/2 dropped the per-device dev_seq that
// this test was first written for; the anomaly it demonstrates is unchanged.)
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
func explain(t *testing.T, st fixture, query string, args ...any) string {
	t.Helper()
	ctx := context.Background()
	tx, err := st.pgx.Begin(ctx)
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
			`SELECT ` + msgColumns + ` FROM messages WHERE conv_id = $1 AND server_id > $2 ORDER BY server_id LIMIT $3`,
			[]any{int64(1), int64(0), 50}},
		{"dedupe (findDuplicate)", "messages_dedupe",
			`SELECT ` + msgColumns + ` FROM messages WHERE sender_user = $1 AND sender_device = $2 AND client_msg_id = $3`,
			[]any{"alice", "phone", "x"}},
		{"sweeper claim (ClaimStale)", "outbox_next_try",
			`SELECT conv_id, server_id FROM outbox WHERE next_try <= now() ORDER BY next_try LIMIT 10`, nil},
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

// TestEnqueueClearsByKindAndRev: a completion names the outbox row by its whole key. The react
// row (1, 1, react, rev 2) is cleared by Enqueue(1, 1, "react", 2) only: the same message and kind
// at another rev, or the message's own row (kind message), clear nothing.
func TestEnqueueClearsByKindAndRev(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.SkipNotify = true
	if _, _, err := st.Append(ctx, msg(1, 1, "evkey-1")); err != nil {
		t.Fatal(err)
	}
	exec(t, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES (1, 1, 'react', 2)`)

	b := NewOutboxBatcher(st.Pool)
	if err := b.Enqueue(ctx, 1, 1, "react", 3); err != nil {
		t.Fatal(err)
	}
	b.Close()
	if n, err := st.OutboxSize(ctx); err != nil || n != 2 {
		t.Fatalf("OutboxSize after a completion for the wrong rev = %d (err %v), want 2", n, err)
	}

	b = NewOutboxBatcher(st.Pool)
	if err := b.Enqueue(ctx, 1, 1, "react", 2); err != nil {
		t.Fatal(err)
	}
	b.Close()
	left, err := outboxPartition(st, 1, 10)
	if err != nil || fmt.Sprint(left) != fmt.Sprint([]OutboxRow{{1, 1, "message", 0}}) {
		t.Fatalf("outbox after Enqueue(1, 1, react, 2) = %v (err %v), want only the message row", left, err)
	}
}

// TestClaimOutboxCarriesPts (v1, spec §10 G8): rows the sweeper claims come back with each
// member's ORIGINAL pts, read from user_updates for the whole batch in ONE query (a message and a
// recall in two conversations here), so a redelivery is dropped by pts where it was already seen.
func TestClaimOutboxCarriesPts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	want := map[int64]chat.Message{}
	for _, m := range []chat.NewMessage{msg(1, 1, "p-1"), recall(2, 1, "p-2")} {
		got, _, err := st.Append(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		want[got.ServerID] = got
	}
	other := msg(1, 1, "p-3")
	other.ConvID, other.Partition = 2, 2
	got3, _, err := st.Append(ctx, other)
	if err != nil {
		t.Fatal(err)
	}
	var queries atomic.Int64
	countUpdates = func() { queries.Add(1) }
	t.Cleanup(func() { countUpdates = nil })
	claimed := map[[2]int64]chat.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m chat.Message) error { claimed[[2]int64{m.ConvID, m.ServerID}] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if n := queries.Load(); n != 1 {
		t.Fatalf("user_updates reads for one claimed batch = %d, want 1", n)
	}
	for key, w := range map[[2]int64]chat.Message{{1, 1}: want[1], {1, 2}: want[2], {2, got3.ServerID}: got3} {
		c := claimed[key]
		if len(c.Pts) == 0 || len(c.Pts) != len(w.Pts) {
			t.Fatalf("claimed %v pts = %v, want %v", key, c.Pts, w.Pts)
		}
		for u, p := range w.Pts {
			if c.Pts[u] != p {
				t.Fatalf("claimed %v pts of %s = %+v, want the commit's %+v", key, u, c.Pts[u], p)
			}
		}
	}
}

// TestOutboxBacklogAge: the outbox_backlog_age_ms gauge is the age of the oldest row still waiting,
// 0 when the outbox is empty. Rows are counted the same way OutboxSize counts them.
func TestOutboxBacklogAge(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if n, ageMs, err := st.OutboxBacklog(ctx); err != nil || n != 0 || ageMs != 0 {
		t.Fatalf("empty outbox: n=%d age=%d err=%v; want 0, 0", n, ageMs, err)
	}
	st.Append(ctx, msg(1, 1, "b-1"))
	st.Append(ctx, msg(2, 1, "b-2"))
	exec(t, `UPDATE outbox SET created_at = now() - interval '3 seconds' WHERE server_id = 1`)
	n, ageMs, err := st.OutboxBacklog(ctx)
	if err != nil || n != 2 {
		t.Fatalf("backlog n=%d err=%v; want 2 rows", n, err)
	}
	if ageMs < 3000 || ageMs > 10_000 {
		t.Fatalf("backlog age %d ms; want the oldest row's ~3000 ms", ageMs)
	}
}
