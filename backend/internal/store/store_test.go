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

// TestAppendDedupes covers Review Focus #1: the ACK was lost on 4G, the client resends with
// the same client_msg_id. The store must answer with the ORIGINAL message, not write seq 2.
func TestAppendDedupes(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, dup, err := st.Append(ctx, msg(1, 1, "c-1"))
	if err != nil || dup {
		t.Fatalf("first append: dup=%v err=%v", dup, err)
	}
	again, dup, err := st.Append(ctx, msg(2, 1, "c-1"))
	if err != nil || !dup {
		t.Fatalf("retry: dup=%v err=%v, want dup", dup, err)
	}
	if again.Seq != 1 || again.ServerMsgID != first.ServerMsgID {
		t.Fatalf("retry returned %+v, want the original %+v", again, first)
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 1 {
		t.Fatalf("max seq = %d, want 1 (no second row)", max)
	}
}

// TestAppendFencesOldEpoch covers Review Focus #2: owner A (epoch 1) froze in a GC pause,
// its lease expired, owner B took the partition with epoch 2 and wrote. A wakes up and tries
// to write. Postgres must refuse A, or two owners hand out seq numbers for one conversation.
func TestAppendFencesOldEpoch(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 2, "from-new-owner")); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.Append(ctx, msg(2, 1, "from-old-owner"))
	if !errors.Is(err, ErrFenced) {
		t.Fatalf("err = %v, want ErrFenced", err)
	}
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

// TestDedupeIsPerUser (review finding #1): device names like "phone" are not unique across
// users. bob/phone reusing alice/phone's client id must create bob's own message, not
// return alice's row (which would lose bob's message AND leak a conversation he isn't in).
func TestDedupeIsPerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "1")); err != nil {
		t.Fatal(err)
	}
	bob := NewMessage{ConvID: 2, Seq: 1, Epoch: 1, Partition: 2,
		SenderUser: "bob", SenderDevice: "phone", ClientMsgID: "1", Body: "hey"}
	got, dup, err := st.Append(ctx, bob)
	if err != nil || dup || got.ConvID != 2 || got.Sender != "bob" {
		t.Fatalf("bob append = %+v dup=%v err=%v, want a new conv-2 row", got, dup, err)
	}
}

// TestDedupeRejectsIDReuseAcrossConvs: the same device reusing one client id for a different
// conversation is a client bug. Answering with the other conversation's ACK would corrupt
// the client's cursor for that conversation, so refuse instead.
func TestDedupeRejectsIDReuseAcrossConvs(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "x")); err != nil {
		t.Fatal(err)
	}
	other := msg(1, 1, "x")
	other.ConvID, other.Partition = 2, 2
	if _, _, err := st.Append(ctx, other); !errors.Is(err, ErrIDReused) {
		t.Fatalf("err = %v, want ErrIDReused", err)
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

// TestOutboxWrittenWithMessage: the outbox row is part of the message's transaction. Fresh
// rows are not "stale", so the sweeper leaves them to the fast path; old ones it claims,
// hands to fn, and deletes.
func TestOutboxWrittenWithMessage(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(proto.Message) error { return nil })
	if err != nil || n != 0 {
		t.Fatalf("fresh row claimed: n=%d err=%v", n, err)
	}
	age(t, 5*time.Second)
	var got []proto.Message
	n, err = st.ClaimStale(ctx, 2*time.Second, 10, func(m proto.Message) error { got = append(got, m); return nil })
	if err != nil || n != 1 || got[0].Seq != 1 || got[0].Body != "hi" {
		t.Fatalf("claim: n=%d err=%v got=%+v", n, err, got)
	}
	n, _ = st.ClaimStale(ctx, 2*time.Second, 10, func(proto.Message) error { return nil })
	if n != 0 {
		t.Fatalf("row not deleted after a successful fan-out (claimed again: %d)", n)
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

// dmsg is msg with a per-device sequence number.
func dmsg(seq, devSeq int64, clientID string) NewMessage {
	m := msg(seq, 1, clientID)
	m.DevSeq = devSeq
	return m
}

// TestDevSeqOrder: dev_seq must be exactly last+1 for (user, device, conv). A gap means an
// earlier message is still on its way (or got "retry"), so this one must NOT commit yet.
func TestDevSeqOrder(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, dmsg(1, 1, "d-1")); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.Append(ctx, dmsg(2, 3, "d-3"))
	var ooo *OutOfOrderError
	if !errors.As(err, &ooo) || ooo.Expect != 2 {
		t.Fatalf("err = %v, want OutOfOrderError{Expect: 2}", err)
	}
	if _, _, err := st.Append(ctx, dmsg(2, 2, "d-2")); err != nil {
		t.Fatalf("dev_seq 2 after 1: %v", err)
	}
}

// TestDevSeqRetryIsDup (Review Focus #2): a retry of an already committed message carries an
// OLD dev_seq. Dedupe runs first, so it is answered as a duplicate, not "out of order".
func TestDevSeqRetryIsDup(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.Append(ctx, dmsg(1, 1, "d-1"))
	st.Append(ctx, dmsg(2, 2, "d-2"))
	_, dup, err := st.Append(ctx, dmsg(3, 1, "d-1"))
	if err != nil || !dup {
		t.Fatalf("retry of d-1: dup=%v err=%v, want dup", dup, err)
	}
}

// TestDevSeqZeroIsUnchecked: dev_seq 0 is the legacy "no pipelining" client; never refused.
func TestDevSeqZeroIsUnchecked(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, dmsg(1, 1, "d-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, dmsg(2, 0, "legacy")); err != nil {
		t.Fatalf("legacy send refused: %v", err)
	}
}

// TestDevSeqScopedByIncarnation (review 2, finding #1): a device that lost its state starts a
// NEW incarnation and numbers from 1 again. That must be accepted, and must not interleave with
// the old incarnation's numbering (the old bug let new-4 commit before new-1..3).
func TestDevSeqScopedByIncarnation(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i := int64(1); i <= 3; i++ {
		m := dmsg(i, i, fmt.Sprintf("old-%d", i))
		m.Inc = "A"
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	m := dmsg(4, 4, "new-4")
	m.Inc = "B"
	var ooo *OutOfOrderError
	if _, _, err := st.Append(ctx, m); !errors.As(err, &ooo) || ooo.Expect != 1 {
		t.Fatalf("new incarnation dev 4 first: err = %v, want out_of_order expect 1", err)
	}
	m = dmsg(4, 1, "new-1")
	m.Inc = "B"
	if _, _, err := st.Append(ctx, m); err != nil {
		t.Fatalf("new incarnation dev 1: %v", err)
	}
}

// TestDevSeqUniqueBackstop (finding #6): two different messages with the same
// (user, device, inc, conv, dev_seq) must be impossible even if two owners both passed the
// check during a handover. The unique index is the database-level guarantee.
func TestDevSeqUniqueBackstop(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m := dmsg(1, 1, "x-1")
	m.Inc = "A"
	if _, _, err := st.Append(ctx, m); err != nil {
		t.Fatal(err)
	}
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	// A raw INSERT skips Append's registration, and messages now has a foreign key to devices.
	if _, err := conn.Exec(ctx, `INSERT INTO users (user_id, display_name) VALUES ('alice', 'alice') ON CONFLICT DO NOTHING;
		INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	_, err = conn.Exec(ctx, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, dev_seq, inc) VALUES (1, 2, gen_random_uuid(), 'alice', 'phone', 'x-2', 'b', 1, 1, 'A')`)
	if err == nil {
		t.Fatal("a second message with the same dev_seq was accepted")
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

// TestNoNotificationWithoutCommit: a refused append (fenced) rolls back, and Postgres drops
// notifications of rolled-back transactions, so nobody is woken for a message that doesn't exist.
func TestNoNotificationWithoutCommit(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := open(t)
	st.Append(ctx, msg(1, 5, "ok"))
	got := make(chan string, 4)
	ready := make(chan struct{})
	go st.Listen(ctx, OutboxChannel, func() { close(ready) }, func(p string) { got <- p })
	<-ready
	if _, _, err := st.Append(ctx, msg(2, 1, "fenced")); !errors.Is(err, ErrFenced) {
		t.Fatalf("err = %v, want ErrFenced", err)
	}
	select {
	case p := <-got:
		t.Fatalf("notified %q for a rolled-back message", p)
	case <-time.After(500 * time.Millisecond):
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

// TestSkipNotify (ZL-M6, audit A3): cores poll the outbox and nobody LISTENs for outbox rows, and every
// notifying commit queues on Postgres' global notification lock. With SkipNotify a commit sends
// no notification; without it, it does.
func TestSkipNotify(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := open(t)
	got := make(chan string, 4)
	ready := make(chan struct{})
	go st.Listen(ctx, OutboxChannel, func() { close(ready) }, func(p string) { got <- p })
	<-ready
	msg := func(seq int64) NewMessage {
		return NewMessage{ConvID: 1, Seq: seq, Epoch: 1, Partition: 1, SenderUser: "alice", SenderDevice: "phone",
			ClientMsgID: fmt.Sprint("n-", seq), Body: "x"}
	}
	st.SkipNotify = true
	if _, _, err := st.Append(ctx, msg(1)); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-got:
		t.Fatalf("notification %q with SkipNotify set", p)
	case <-time.After(300 * time.Millisecond):
	}
	st.SkipNotify = false
	if _, _, err := st.Append(ctx, msg(2)); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-got:
		if p != "1:2" {
			t.Fatalf("notification %q, want 1:2", p)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no notification without SkipNotify")
	}
}
