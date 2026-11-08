package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// open gives each test a Store on a freshly reset database.
func open(t *testing.T) *Store {
	t.Helper()
	st, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return st
}

// msg builds a NewMessage for conv 1 / partition 1 from alice's phone.
func msg(seq, epoch int64, clientID string) NewMessage {
	return NewMessage{ConvID: 1, Seq: seq, Epoch: epoch, Partition: 1,
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// TestRangeAndMembers checks the two read paths: SYNC pages in seq order, and membership.
func TestRangeAndMembers(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i, id := range []string{"a", "b", "c"} {
		if _, _, err := st.Append(ctx, msg(int64(i+1), 1, id)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := st.Range(ctx, 1, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Seq != 2 || got[1].Seq != 3 {
		t.Fatalf("range from 1 = %+v, want seq 2,3", got)
	}
	ok, _ := st.IsMember(ctx, 1, "bob")
	notOK, _ := st.IsMember(ctx, 1, "carol")
	if !ok || notOK {
		t.Fatalf("IsMember bob=%v carol=%v, want true false", ok, notOK)
	}
	members, _ := st.Members(ctx, 2)
	if len(members) != 3 {
		t.Fatalf("members of conv 2 = %v, want 3", members)
	}
}

// age moves every outbox row back in time, as if its core died that long ago. It uses
// testenv.URL, not PGURL: PGURL would reset the database and erase the rows to age.
func age(t *testing.T, d time.Duration) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `UPDATE outbox SET created_at = created_at - $1::interval`, d.String()); err != nil {
		t.Fatal(err)
	}
}

// TestOutboxKeepsFailedRows: if fan-out fails, the row must stay. It is deferred (backoff),
// so an immediate re-sweep skips it, but once next_try arrives it is claimed again.
func TestOutboxKeepsFailedRows(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.Append(ctx, msg(1, 1, "o-1"))
	age(t, 5*time.Second)
	st.ClaimStale(ctx, 2*time.Second, 10, func(proto.Message) error { return errors.New("redis down") })
	if n, _ := st.ClaimStale(ctx, 2*time.Second, 10, func(proto.Message) error { return nil }); n != 0 {
		t.Fatalf("failed row retried immediately (claimed %d); want it deferred", n)
	}
	exec(t, `UPDATE outbox SET next_try = now() - interval '1 second'`)
	if n, _ := st.ClaimStale(ctx, 2*time.Second, 10, func(proto.Message) error { return nil }); n != 1 {
		t.Fatalf("failed row was lost: claimed %d after its next_try", n)
	}
}

// exec runs one SQL statement on the test database without resetting it.
func exec(t *testing.T, sql string) {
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
	slow := func(m proto.Message) error {
		time.Sleep(10 * time.Millisecond)
		mu.Lock()
		seen[m.Seq]++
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
	st.ClaimStale(ctx, 2*time.Second, 1, func(proto.Message) error { return errors.New("boom") })
	var got []int64
	st.ClaimStale(ctx, 2*time.Second, 1, func(m proto.Message) error { got = append(got, m.Seq); return nil })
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
